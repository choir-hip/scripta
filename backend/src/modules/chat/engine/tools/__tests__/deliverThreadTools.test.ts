import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentThreadGrantRow } from "../../../../agent-threads/agentThreads.service";

const mocks = vi.hoisted(() => ({
  listAgentThreadGrants: vi.fn(),
  deliverEmbed: vi.fn(),
  listPublications: vi.fn(),
  describeOwnPublication: vi.fn(),
  resolveOwnLivePublicationByUrl: vi.fn(),
  publishingConfig: vi.fn(),
}));

vi.mock("../../../../agent-threads/agentThreads.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../agent-threads/agentThreads.service")>();
  return {
    ...actual,
    listAgentThreadGrants: (...args: unknown[]) => mocks.listAgentThreadGrants(...args),
    deliverEmbed: (...args: unknown[]) => mocks.deliverEmbed(...args),
  };
});

vi.mock("../../../../publications/publications.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../publications/publications.service")>();
  return {
    ...actual,
    listPublications: (...args: unknown[]) => mocks.listPublications(...args),
    describeOwnPublication: (...args: unknown[]) => mocks.describeOwnPublication(...args),
    resolveOwnLivePublicationByUrl: (...args: unknown[]) =>
      mocks.resolveOwnLivePublicationByUrl(...args),
    publishingConfig: (...args: unknown[]) => mocks.publishingConfig(...args),
  };
});

import { DELIVER_TO_THREAD_TOOL_NAME, runDeliverToThreadTool } from "../deliverThreadTools";
import {
  appendAskInputsResponseToAssistantMessage,
  enrichWithPriorEvents,
  parseAskInputsResponsePayload,
} from "../../contextBuilders";
import type { DeliverToThreadRequestItem } from "@mike/contracts";

const GRANT_ID = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL_ID = "22222222-2222-4222-8222-222222222222";
const OWNER_ID = "33333333-3333-4333-8333-333333333333";
const DOC_ID = "44444444-4444-4444-8444-444444444444";
const PUB_ID = "55555555-5555-4555-8555-555555555555";
const SECRET_ROOM_ID = "!secretroom123:home-a.test";

const NOW = new Date("2026-12-13T12:00:00Z");

const enabledEnv: NodeJS.ProcessEnv = {
  CHAT_AGENTS_ENABLED: "true",
  MATRIX_IDENTITY_ENABLED: "true",
  FRONTEND_URL: "https://app.example.test",
  PUBLICATION_ORIGIN: "https://pub.example.test",
  PUBLICATION_URL_STYLE: "subdomain",
};

function makeGrant(overrides: Partial<AgentThreadGrantRow> = {}): AgentThreadGrantRow {
  return {
    id: GRANT_ID,
    principal_id: PRINCIPAL_ID,
    owner_user_id: OWNER_ID,
    room_id: SECRET_ROOM_ID,
    label: "Deal Room",
    kinds: ["document", "image", "video", "audio", "interactive_code", "external"],
    max_per_hour: 10,
    max_per_day: 40,
    standing: false,
    expires_at: "2027-03-13T12:00:00Z",
    state: "active",
    revoke_reason: null,
    created_at: "2026-12-01T12:00:00Z",
    activated_at: "2026-12-01T12:05:00Z",
    revoked_at: null,
    ...overrides,
  };
}

function runTool(overrides: Partial<Parameters<typeof runDeliverToThreadTool>[0]> = {}) {
  return runDeliverToThreadTool({
    db: {} as never,
    args: {
      grant_id: GRANT_ID,
      kind: "external",
      url: "https://example.org/brief.pdf",
      title: "Client Brief",
      purpose: "  Share the signed brief with the team.  ",
    },
    userId: OWNER_ID,
    document: null,
    canAsk: true,
    env: enabledEnv,
    now: () => NOW,
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.publishingConfig.mockReturnValue({
    enabled: true,
    style: "subdomain",
    baseUrl: new URL("https://pub.example.test"),
    audiences: ["public", "password"],
  });
  mocks.listAgentThreadGrants.mockResolvedValue({ ok: true, data: [makeGrant()] });
});

describe("deliver_to_thread tool", () => {
  it("exports the canonical tool name", () => {
    expect(DELIVER_TO_THREAD_TOOL_NAME).toBe("deliver_to_thread");
  });

  it("refuses with a fixed sentence when agent threads are disabled", async () => {
    const out = await runTool({
      env: { ...enabledEnv, CHAT_AGENTS_ENABLED: "false" },
    });
    expect(out.item).toBeUndefined();
    expect(JSON.parse(out.content)).toEqual({
      ok: false,
      error: "Agent thread delivery is not turned on for this deployment.",
    });
    expect(mocks.listAgentThreadGrants).not.toHaveBeenCalled();
  });

  it("validates grant_id, kind, and doc_id vs url presence", async () => {
    expect(
      JSON.parse((await runTool({ args: { grant_id: "not-a-uuid", kind: "external", url: "https://example.org" } })).content).error,
    ).toMatch(/grant_id/);
    expect(
      JSON.parse((await runTool({ args: { grant_id: GRANT_ID, kind: "prose", url: "https://example.org" } })).content).error,
    ).toMatch(/kind/);
    expect(
      JSON.parse((await runTool({ args: { grant_id: GRANT_ID, kind: "external" } })).content).error,
    ).toMatch(/doc_id.*or url/);
    expect(
      JSON.parse(
        (
          await runTool({
            args: { grant_id: GRANT_ID, kind: "document", doc_id: "doc-0", url: "https://example.org" },
            document: { document_id: DOC_ID },
          })
        ).content,
      ).error,
    ).toMatch(/not both/);
    expect(
      JSON.parse(
        (
          await runTool({
            args: { grant_id: GRANT_ID, kind: "document", doc_id: "doc-missing" },
            document: null,
          })
        ).content,
      ).error,
    ).toMatch(/doc_id must name a document/);
    expect(
      JSON.parse(
        (
          await runTool({
            args: { grant_id: GRANT_ID, kind: "external", doc_id: "doc-0" },
            document: { document_id: DOC_ID },
          })
        ).content,
      ).error,
    ).toMatch(/document.*image.*video/);
  });

  it("refuses unknown, non-owned, pending, expired, and kind-disallowed grants without leaking Matrix ids", async () => {
    mocks.listAgentThreadGrants.mockResolvedValueOnce({ ok: true, data: [] });
    const missing = await runTool();
    expect(JSON.parse(missing.content).error).toMatch(/No active thread grant/);
    expect(missing.content).not.toContain(SECRET_ROOM_ID);

    mocks.listAgentThreadGrants.mockResolvedValueOnce({
      ok: true,
      data: [makeGrant({ state: "pending" })],
    });
    expect(JSON.parse((await runTool()).content).error).toMatch(/not active/);

    mocks.listAgentThreadGrants.mockResolvedValueOnce({
      ok: true,
      data: [makeGrant({ expires_at: "2026-12-01T00:00:00Z" })],
    });
    expect(JSON.parse((await runTool()).content).error).toMatch(/expired/);

    mocks.listAgentThreadGrants.mockResolvedValueOnce({
      ok: true,
      data: [makeGrant({ kinds: ["document"] })],
    });
    expect(JSON.parse((await runTool()).content).error).toMatch(/does not allow/);
  });

  it("refuses cleanly when doc_id has no live publication and never creates one", async () => {
    mocks.listPublications.mockResolvedValueOnce({
      ok: true,
      data: [
        {
          id: PUB_ID,
          document_id: DOC_ID,
          version_id: "v1",
          follow_document: true,
          title: "Revoked",
          kind: "file",
          audience: "public",
          require_sign_in: false,
          url: "https://token1.pub.example.test/",
          created_at: "2026-12-01T00:00:00Z",
          expires_at: null,
          revoked_at: "2026-12-02T00:00:00Z",
          file_count: 1,
        },
      ],
    });
    const out = await runTool({
      args: { grant_id: GRANT_ID, kind: "document", doc_id: "doc-0" },
      document: { document_id: DOC_ID, version_id: "v1" },
    });
    expect(out.item).toBeUndefined();
    expect(JSON.parse(out.content).error).toMatch(/Ask the person to publish it first/);
    expect(mocks.describeOwnPublication).not.toHaveBeenCalled();
  });

  it("resolves doc_id via describeOwnPublication and resolveOwnLivePublicationByUrl, ignoring model title", async () => {
    const pubUrl = "https://alpha-bravo.pub.example.test/";
    mocks.listPublications.mockResolvedValueOnce({
      ok: true,
      data: [
        {
          id: PUB_ID,
          document_id: DOC_ID,
          version_id: "v4",
          follow_document: true,
          title: "Board Memo",
          kind: "file",
          audience: "public",
          require_sign_in: false,
          url: pubUrl,
          created_at: "2026-12-10T00:00:00Z",
          expires_at: null,
          revoked_at: null,
          file_count: 0,
        },
      ],
    });
    mocks.describeOwnPublication.mockResolvedValueOnce({
      id: PUB_ID,
      document_id: DOC_ID,
      version_id: "v4",
      follow_document: true,
      title: "Board Memo",
      kind: "file",
      audience: "public",
      require_sign_in: false,
      url: pubUrl,
      created_at: "2026-12-10T00:00:00Z",
      expires_at: null,
      revoked_at: null,
      file_count: 0,
    });
    mocks.resolveOwnLivePublicationByUrl.mockResolvedValueOnce({
      publicationId: PUB_ID,
      title: "Authoritative Title\u202e",
      mimeType: "application/pdf",
      version: { n: 4, living: true },
      access: "open",
      urlStyle: "subdomain",
    });

    const out = await runTool({
      args: {
        grant_id: GRANT_ID,
        kind: "document",
        doc_id: "doc-0",
        title: "Model Override Title",
        purpose: "  Share the live board memo.  ",
      },
      document: { document_id: DOC_ID, version_id: "v4" },
    });

    expect(mocks.describeOwnPublication).toHaveBeenCalledWith(
      {},
      OWNER_ID,
      PUB_ID,
      DOC_ID,
      enabledEnv,
    );
    expect(mocks.resolveOwnLivePublicationByUrl).toHaveBeenCalledWith(
      {},
      { userId: OWNER_ID, url: pubUrl },
      enabledEnv,
      NOW.getTime(),
    );
    expect(out.item).toEqual({
      id: expect.any(String),
      kind: "deliver_to_thread",
      grant_id: GRANT_ID,
      grant_label: "Deal Room",
      embed_kind: "document",
      url: pubUrl,
      host: "alpha-bravo.pub.example.test",
      title: "Authoritative Title",
      is_own_publication: true,
      version_n: 4,
      living: true,
      access: "open",
      purpose: "Share the live board memo.",
    });
    expect(JSON.stringify(out)).not.toContain("Model Override Title");
    expect(JSON.stringify(out)).not.toContain(SECRET_ROOM_ID);
    expect(JSON.stringify(out)).not.toContain("@a");
    expect(JSON.stringify(out)).not.toContain("@p");
    expect(JSON.parse(out.content)).toMatchObject({ ok: false, status: "awaiting_user" });
  });

  it("resolves an own live publication URL passed via url and ignores model-supplied title", async () => {
    const pubUrl = "https://charlie-delta.pub.example.test/";
    mocks.resolveOwnLivePublicationByUrl.mockResolvedValueOnce({
      publicationId: PUB_ID,
      title: "Fixed Brief",
      mimeType: "text/html",
      version: { n: 2, living: false },
      access: "gated",
      urlStyle: "subdomain",
    });

    const out = await runTool({
      args: {
        grant_id: GRANT_ID,
        kind: "interactive_code",
        url: pubUrl,
        title: "Spoofed Title",
      },
    });
    expect(out.item).toMatchObject({
      kind: "deliver_to_thread",
      embed_kind: "interactive_code",
      url: pubUrl,
      title: "Fixed Brief",
      is_own_publication: true,
      version_n: 2,
      living: false,
      access: "gated",
    });
    expect(JSON.stringify(out)).not.toContain("Spoofed Title");
  });

  it("refuses own-origin URLs, unowned/revoked content-origin URLs, invalid external URLs, and invalid external titles", async () => {
    expect(
      JSON.parse((await runTool({ args: { grant_id: GRANT_ID, kind: "external", url: "https://app.example.test/chat/1" } })).content).error,
    ).toMatch(/App URLs cannot be delivered/);

    mocks.resolveOwnLivePublicationByUrl.mockResolvedValueOnce(null);
    expect(
      JSON.parse((await runTool({ args: { grant_id: GRANT_ID, kind: "document", url: "https://missing.pub.example.test/" } })).content).error,
    ).toMatch(/not found, has expired or been revoked/);

    expect(
      JSON.parse((await runTool({ args: { grant_id: GRANT_ID, kind: "external", url: "http://example.org/doc.pdf" } })).content).error,
    ).toMatch(/absolute HTTPS URL/);

    expect(
      JSON.parse((await runTool({ args: { grant_id: GRANT_ID, kind: "external", url: "https://127.0.0.1/doc.pdf" } })).content).error,
    ).toMatch(/absolute HTTPS URL/);

    expect(
      JSON.parse((await runTool({ args: { grant_id: GRANT_ID, kind: "external", url: "https://example.org/doc.pdf", title: "Bad\u202eTitle" } })).content).error,
    ).toMatch(/title must be/);

    expect(
      JSON.parse((await runTool({ args: { grant_id: GRANT_ID, kind: "external", url: "https://example.org/doc.pdf", title: "x".repeat(81) } })).content).error,
    ).toMatch(/title must be/);
  });

  it("delivers immediately for a standing grant without returning Matrix IDs or event_id", async () => {
    mocks.listAgentThreadGrants.mockResolvedValueOnce({
      ok: true,
      data: [makeGrant({ standing: true })],
    });
    mocks.deliverEmbed.mockResolvedValueOnce({
      ok: true,
      data: {
        deliveryId: "del-1",
        state: "queued",
        eventId: "$secret-event-id",
        refusalCode: null,
        duplicate: false,
      },
    });

    const out = await runTool();
    expect(out.item).toBeUndefined();
    expect(mocks.deliverEmbed).toHaveBeenCalledWith(
      {},
      {
        grantId: GRANT_ID,
        txnId: expect.any(String),
        kind: "external",
        url: "https://example.org/brief.pdf",
        title: "Client Brief",
        callerOwnerUserId: OWNER_ID,
      },
      { env: enabledEnv, now: expect.any(Function) },
    );
    expect(JSON.parse(out.content)).toEqual({
      ok: true,
      status: "sent",
      message: "Delivered to the thread.",
    });
    expect(out.content).not.toContain("$secret-event-id");
    expect(out.content).not.toContain(SECRET_ROOM_ID);
    expect(out.content).not.toContain("del-1");
  });

  it("maps standing-grant delivery failures to fixed refusal sentences", async () => {
    mocks.listAgentThreadGrants.mockResolvedValueOnce({
      ok: true,
      data: [makeGrant({ standing: true })],
    });
    mocks.deliverEmbed.mockResolvedValueOnce({
      ok: false,
      kind: "conflict",
      code: "rate_limit_grant_hourly",
      detail: "internal detail",
    });

    const out = await runTool();
    expect(out.item).toBeUndefined();
    expect(JSON.parse(out.content)).toEqual({
      ok: false,
      error: "Delivery rate limit reached for this thread. Try again later.",
    });
  });

  it("does not auto-deliver when standingDisabled is true and enforces canAsk", async () => {
    mocks.listAgentThreadGrants.mockResolvedValue({
      ok: true,
      data: [makeGrant({ standing: true })],
    });

    const card = await runTool({ standingDisabled: true, canAsk: true });
    expect(mocks.deliverEmbed).not.toHaveBeenCalled();
    expect(card.item).toMatchObject({ kind: "deliver_to_thread", grant_id: GRANT_ID });

    const refused = await runTool({ standingDisabled: true, canAsk: false });
    expect(mocks.deliverEmbed).not.toHaveBeenCalled();
    expect(refused.item).toBeUndefined();
    expect(JSON.parse(refused.content).error).toMatch(/cannot pause/);
  });

  it("round-trips deliver_to_thread ask_inputs answers without leaking Matrix IDs", async () => {
    const parsed = parseAskInputsResponsePayload({
      assistant_message_id: "assistant-1",
      ask_event_id: "ask-1",
      responses: [
        { id: "d1", kind: "deliver_to_thread", decision: "allow", delivery_id: "delivery-1" },
        { id: "d2", kind: "deliver_to_thread", decision: "decline" },
      ],
    });
    expect(parsed?.responses).toEqual([
      { id: "d1", kind: "deliver_to_thread", decision: "allow", delivery_id: "delivery-1" },
      { id: "d2", kind: "deliver_to_thread", decision: "decline", skipped: true },
    ]);

    const item: DeliverToThreadRequestItem = {
      id: "d1",
      kind: "deliver_to_thread",
      grant_id: GRANT_ID,
      grant_label: "Deal Room",
      embed_kind: "document",
      url: "https://alpha.pub.example.test/",
      host: "alpha.pub.example.test",
      title: "Board Memo",
      is_own_publication: true,
      version_n: 4,
      living: true,
      access: "open",
      purpose: "Share memo",
    };
    const row = {
      id: "assistant-1",
      chat_id: "chat-1",
      role: "assistant",
      content: [{ type: "ask_inputs", event_id: "ask-1", items: [item] }] as Record<string, unknown>[],
      citations: null,
      author_user_id: OWNER_ID,
      created_at: "2026-12-13T00:00:00Z",
    };
    const db = {
      from: () => {
        const builder = {
          select: () => builder,
          eq: () => builder,
          not: () => builder,
          order: () => builder,
          limit: () => builder,
          maybeSingle: () => Promise.resolve({ data: row, error: null }),
          then: (resolve: (value: unknown) => unknown) =>
            Promise.resolve({ data: [row], error: null }).then(resolve),
        };
        return builder;
      },
      rpc: async (name: string, rpcArgs: Record<string, unknown>) => {
        if (name === "append_chat_ask_inputs_response") {
          row.content = [...row.content, rpcArgs.p_response as Record<string, unknown>];
        }
        return { data: "appended", error: null };
      },
    };
    const status = await appendAskInputsResponseToAssistantMessage(
      db as never,
      "chat-1",
      {
        assistant_message_id: "assistant-1",
        ask_event_id: "ask-1",
        responses: [
          { id: "d1", kind: "deliver_to_thread", decision: "allow", delivery_id: "delivery-1" },
        ],
      },
      OWNER_ID,
    );
    expect(status).toBe("appended");

    const [enriched] = await enrichWithPriorEvents(
      [
        { role: "assistant", content: "Waiting for approval." },
        { role: "user", content: "Sent to thread" },
      ],
      "chat-1",
      db as never,
      {},
      "nonce1234",
    );
    expect(enriched?.content).toContain("asked user to deliver");
    expect(enriched?.content).toContain("Deal Room");
    expect(enriched?.content).toContain("user allowed delivery to the thread");
    expect(enriched?.content).not.toContain(SECRET_ROOM_ID);
  });
});

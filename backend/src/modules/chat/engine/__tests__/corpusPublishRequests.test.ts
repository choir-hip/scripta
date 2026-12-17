import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CorpusPublishRequestItem } from "@mike/contracts";

const choir = vi.hoisted(() => ({
  prepareScriptaDocumentForCorpus: vi.fn(),
}));
vi.mock("../../../choir/choir.service", async (original) => ({
  ...(await original<typeof import("../../../choir/choir.service")>()),
  prepareScriptaDocumentForCorpus: choir.prepareScriptaDocumentForCorpus,
}));

import {
  appendAskInputsResponseToAssistantMessage,
  enrichWithPriorEvents,
  parseAskInputsResponsePayload,
} from "../contextBuilders";
import { runPublishToCorpusTool } from "../tools/corpusPublishTools";

const sha = "a".repeat(64);
const item: CorpusPublishRequestItem = {
  id: "corpus-1",
  kind: "corpus_publish",
  document_id: "doc-1",
  version_id: "v1",
  filename: "Retention Field Note.md",
  title: "Retention field note",
  content_sha256: sha,
  purpose: "Add the retention note to the shared corpus.",
};

function messageDb(
  content: Record<string, unknown>[],
  receipt: Record<string, unknown> | null,
) {
  const row = {
    id: "assistant-1",
    chat_id: "chat-1",
    role: "assistant",
    content,
    citations: null,
    author_user_id: "user-1",
    created_at: "2026-01-01T00:00:00Z",
  };
  const builder = (result: () => Promise<{ data: unknown; error: null }>) => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      not: () => chain,
      order: () => chain,
      limit: () => chain,
      maybeSingle: () => result(),
      single: () => result(),
      then: (resolve: (value: unknown) => unknown) =>
        result().then((value) =>
          resolve({
            ...value,
            data: value.data == null ? null : Array.isArray(value.data) ? value.data : [value.data],
          }),
        ),
    };
    return chain;
  };
  const db = {
    from: (table: string) =>
      table === "choir_corpus_publications"
        ? builder(async () => ({ data: receipt, error: null }))
        : builder(async () => ({ data: row, error: null })),
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === "append_chat_ask_inputs_response") {
        row.content = [...row.content, args.p_response as never];
      }
      return { data: "appended", error: null };
    },
  };
  return { db: db as never, row };
}

const receiptView = {
  scripta_user_id: "user-1",
  document_id: "doc-1",
  version_id: "v1",
  content_sha256: sha,
  publication_id: "pub-1",
  publication_version_id: "pub-1-v1",
  route_path: "/pub/texture/retention-field-note-abc",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("corpus publish consent responses", () => {
  it("carries only the publication id from the client", () => {
    expect(
      parseAskInputsResponsePayload({
        assistant_message_id: "assistant-1",
        ask_event_id: "ask-1",
        responses: [
          {
            id: "corpus-1",
            kind: "corpus_publish",
            publication_id: "pub-1",
            route_path: "https://evil.example/",
            content_sha256: "b".repeat(64),
          },
          { id: "corpus-2", kind: "corpus_publish" },
        ],
      })?.responses,
    ).toEqual([
      { id: "corpus-1", kind: "corpus_publish", publication_id: "pub-1" },
      { id: "corpus-2", kind: "corpus_publish", skipped: true },
    ]);
  });

  it("stores the receipt read from the owner's stored handoff record", async () => {
    const { db, row } = messageDb(
      [{ type: "ask_inputs", event_id: "ask-1", items: [item] }],
      receiptView,
    );
    const result = await appendAskInputsResponseToAssistantMessage(
      db,
      "chat-1",
      {
        assistant_message_id: "assistant-1",
        ask_event_id: "ask-1",
        responses: [{ id: "corpus-1", kind: "corpus_publish", publication_id: "pub-1" }],
      },
      "user-1",
    );
    expect(result).toBe("appended");
    expect((row.content[1] as { responses: unknown[] }).responses).toEqual([
      {
        id: "corpus-1",
        kind: "corpus_publish",
        publication_id: "pub-1",
        publication_version_id: "pub-1-v1",
        route_path: "/pub/texture/retention-field-note-abc",
        content_sha256: sha,
      },
    ]);
  });

  it("records a missing, foreign, or mismatched receipt as not published", async () => {
    for (const bad of [
      null,
      { ...receiptView, scripta_user_id: "someone-else" },
      { ...receiptView, document_id: "other-doc" },
      { ...receiptView, version_id: "v0" },
      { ...receiptView, content_sha256: "c".repeat(64) },
    ]) {
      const { db, row } = messageDb(
        [{ type: "ask_inputs", event_id: "ask-1", items: [item] }],
        bad,
      );
      await appendAskInputsResponseToAssistantMessage(
        db,
        "chat-1",
        {
          assistant_message_id: "assistant-1",
          ask_event_id: "ask-1",
          responses: [{ id: "corpus-1", kind: "corpus_publish", publication_id: "pub-1" }],
        },
        "user-1",
      );
      expect((row.content[1] as { responses: unknown[] }).responses).toEqual([
        { id: "corpus-1", kind: "corpus_publish", skipped: true },
      ]);
    }
  });

  it("tells the model what was asked and, only after verified consent, the publication route", async () => {
    const replay = async (response: Record<string, unknown>) => {
      const { db } = messageDb(
        [
          { type: "ask_inputs", event_id: "ask-1", items: [item] },
          { type: "ask_inputs_response", ask_event_id: "ask-1", responses: [response] },
        ],
        null,
      );
      const [assistant] = await enrichWithPriorEvents(
        [
          { role: "assistant", content: "Here is the consent form." },
          { role: "user", content: "Done." },
        ],
        "chat-1",
        db,
        {},
        "nonce1234",
      );
      return assistant.content ?? "";
    };
    const published = await replay({
      ...receiptView,
      id: "corpus-1",
      kind: "corpus_publish",
      publication_id: "pub-1",
    });
    expect(published).toContain("asked user to publish");
    expect(published).toMatch(/Retention Field Note\.md.*public Choir corpus/s);
    expect(published).toMatch(/user explicitly consented and published the document to the public Choir corpus/s);
    expect(published).toContain("/pub/texture/retention-field-note-abc");
    expect(published).toContain("pub-1-v1");
    expect(published).not.toContain("asked user for");

    expect(await replay({ id: "corpus-1", kind: "corpus_publish", skipped: true })).toContain(
      "user did not publish the document to the Choir corpus",
    );
  });
});

describe("publish_to_corpus", () => {
  const run = (overrides: Partial<Parameters<typeof runPublishToCorpusTool>[0]> = {}) =>
    runPublishToCorpusTool({
      db: {} as never,
      args: { doc_id: "doc-a", title: "  Suggested title  ", purpose: "  Add it to the corpus.  " },
      userId: "user-1",
      userEmail: "u@example.test",
      document: { document_id: "doc-1", version_id: null },
      canAsk: true,
      ...overrides,
    });

  it("pauses the turn on a consent request bound to the prepared content hash", async () => {
    choir.prepareScriptaDocumentForCorpus.mockResolvedValue({
      ok: true,
      data: {
        document_id: "doc-1",
        version_id: "v3",
        revision_number: 3,
        title: "Suggested title",
        filename: "Field notes.md",
        project_id: "project-1",
        content: "Retention schedule field note.",
        content_sha256: sha,
      },
    });
    const outcome = await run();
    expect(choir.prepareScriptaDocumentForCorpus).toHaveBeenCalledWith({}, {
      userId: "user-1",
      userEmail: "u@example.test",
      documentId: "doc-1",
      versionId: null,
      title: "Suggested title",
    });
    expect(outcome.item).toMatchObject({
      kind: "corpus_publish",
      document_id: "doc-1",
      version_id: "v3",
      filename: "Field notes.md",
      title: "Suggested title",
      content_sha256: sha,
      purpose: "Add it to the corpus.",
    });
    expect(JSON.parse(outcome.content)).toMatchObject({ ok: false, status: "awaiting_user" });
  });

  it("refuses without asking when it cannot pause, the document is unknown, or preparation fails", async () => {
    expect(JSON.parse((await run({ canAsk: false })).content).error).toMatch(/cannot pause/);
    expect(JSON.parse((await run({ document: null })).content).error).toMatch(/doc_id/);
    choir.prepareScriptaDocumentForCorpus.mockResolvedValue({
      ok: false,
      kind: "forbidden",
      code: "corpus_not_owner",
      detail: "Only the document's owner can publish it to the corpus.",
    });
    const refused = await run();
    expect(refused.item).toBeUndefined();
    expect(JSON.parse(refused.content).error).toMatch(/Only the document's owner/);
  });
});

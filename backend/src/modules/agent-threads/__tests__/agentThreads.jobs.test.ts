import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DB_JOB_FAILURE_HOOKS, DB_JOB_HANDLERS } from "../../../jobs/registry";
import type { AuditEventInput } from "../../../lib/audit";
import type { Db } from "../../../lib/db";
import { processClaimedJob } from "../../../lib/dbq/runner";
import type { DbJob } from "../../../lib/dbq/types";
import {
  AGENT_EMBED_DELIVERY_JOB,
  AgentDeliveryRetryableError,
  createDeliverEncryptedEmbedRunner,
  createAgentRoomStateStore,
  handleAgentEmbedDelivery,
  markAgentEmbedDeliveryFailed,
  type AgentCryptoPort,
  type AgentDeliveryRow,
  type AgentMatrixClient,
  type AgentPrincipalRow,
  type AgentThreadGrantRow,
  type LeaseConnection,
  type LeasePool,
} from "../agentThreads.service";

type Row = Record<string, unknown>;

const OWNER_USER_ID = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL_ID = "22222222-2222-4222-8222-222222222222";
const MATRIX_ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";
const GRANT_ID = "44444444-4444-4444-8444-444444444444";
const DELIVERY_ID = "55555555-5555-4555-8555-555555555555";
const ROOM_ID = "!thread1:home.test";
const AGENT_USER_ID = "@aaaaaaaaaaaaaaaaaaaaa:home.test";
const OWNER_MATRIX_ID = "@ppppppppppppppppppppp:home.test";
const HUMAN_BOB_ID = "@pbbbbbbbbbbbbbbbbbbbb:home.test";

const VALID_ENV: NodeJS.ProcessEnv = {
  CHAT_AGENTS_ENABLED: "true",
  MATRIX_IDENTITY_ENABLED: "true",
  AGENT_DEVICE_SEAL_SECRET: "a".repeat(32),
  FRONTEND_URL: "https://app.example.com",
};

const VALID_EMBED = {
  v: 1 as const,
  kind: "external" as const,
  url: "https://example.org/secret-path?token=abc",
  title: "Confidential Brief",
  mime_type: "application/pdf",
  version: { n: null, living: false },
  access: null,
  size_bytes: 2048,
  agent_attribution: {
    principal: AGENT_USER_ID,
    on_behalf_of: OWNER_MATRIX_ID,
    runtime: "private-agent" as const,
  },
};

function makeDeliveryRow(overrides: Partial<AgentDeliveryRow> = {}): AgentDeliveryRow {
  return {
    id: DELIVERY_ID,
    grant_id: GRANT_ID,
    principal_id: PRINCIPAL_ID,
    txn_id: "txn-job-1",
    kind: "external",
    url_host: "example.org",
    url_sha256: crypto.createHash("sha256").update(VALID_EMBED.url).digest("hex"),
    event_id: null,
    state: "queued",
    refusal_code: null,
    created_at: "2026-12-13T12:00:00.000Z",
    completed_at: null,
    ...overrides,
  };
}

function makeDbJob(overrides: Partial<DbJob> = {}): DbJob {
  return {
    id: "66666666-6666-4666-8666-666666666666",
    kind: AGENT_EMBED_DELIVERY_JOB,
    payload: {
      deliveryId: DELIVERY_ID,
      grantId: GRANT_ID,
      principalId: PRINCIPAL_ID,
      roomId: ROOM_ID,
      txnId: "txn-job-1",
      embed: VALID_EMBED,
    },
    status: "running",
    attempts: 1,
    max_attempts: 5,
    run_at: "2026-12-13T12:00:00.000Z",
    claimed_at: "2026-12-13T12:00:01.000Z",
    finished_at: null,
    last_error: null,
    dedupe_key: `${AGENT_EMBED_DELIVERY_JOB}:${DELIVERY_ID}`,
    result: null,
    created_at: "2026-12-13T12:00:00.000Z",
    ...overrides,
  };
}

function makeFakeDb(initial: {
  deliveries?: AgentDeliveryRow[];
  grants?: AgentThreadGrantRow[];
  principals?: AgentPrincipalRow[];
  matrixAccounts?: Row[];
  jobs?: DbJob[];
  selectErrors?: Partial<Record<"agent_principals" | "matrix_accounts", unknown>>;
  selectThrows?: Partial<Record<"agent_principals" | "matrix_accounts", Error>>;
}) {
  const tables: Record<string, Row[]> = {
    agent_deliveries: (initial.deliveries ?? [makeDeliveryRow()]).map((d) => ({ ...d })),
    agent_thread_grants: (
      initial.grants ?? [
        {
          id: GRANT_ID,
          principal_id: PRINCIPAL_ID,
          owner_user_id: OWNER_USER_ID,
          room_id: ROOM_ID,
          label: "Team room",
          kinds: ["document", "image", "video", "audio", "interactive_code", "external"],
          max_per_hour: 10,
          max_per_day: 40,
          standing: true,
          expires_at: "2027-01-15T00:00:00.000Z",
          state: "active",
          revoke_reason: null,
          created_at: "2026-12-13T00:00:00.000Z",
          activated_at: "2026-12-13T00:01:00.000Z",
          revoked_at: null,
        },
      ]
    ).map((g) => ({ ...g })),
    agent_principals: (
      initial.principals ?? [
        {
          id: PRINCIPAL_ID,
          matrix_account_id: MATRIX_ACCOUNT_ID,
          owner_user_id: OWNER_USER_ID,
          runtime: "private-agent",
          device_id: "DEV1",
          state: "active",
          created_at: "2026-12-13T00:00:00.000Z",
          revoked_at: null,
          revoked_reason: null,
        },
      ]
    ).map((p) => ({ ...p })),
    matrix_accounts: (
      initial.matrixAccounts ?? [
        {
          id: MATRIX_ACCOUNT_ID,
          kind: "agent",
          owner_user_id: OWNER_USER_ID,
          server_name: "home.test",
          localpart: "aaaaaaaaaaaaaaaaaaaaa",
          state: "active",
        },
      ]
    ).map((a) => ({ ...a })),
    db_jobs: (initial.jobs ?? []).map((j) => ({ ...j })),
    audit_events: [],
  };

  class Query {
    private op: "select" | "insert" | "update" = "select";
    private insertRows: Row[] = [];
    private patch: Row = {};
    private predicates: Array<(r: Row) => boolean> = [];
    private mode: "many" | "single" | "maybeSingle" = "many";

    constructor(private readonly table: string) {}

    select(_cols?: string) {
      return this;
    }

    insert(rows: Row | Row[]) {
      this.op = "insert";
      this.insertRows = Array.isArray(rows) ? rows : [rows];
      return this;
    }

    update(patch: Row) {
      this.op = "update";
      this.patch = patch;
      return this;
    }

    eq(col: string, val: unknown) {
      this.predicates.push((r) => r[col] === val);
      return this;
    }

    in(col: string, vals: unknown[]) {
      const set = new Set(vals);
      this.predicates.push((r) => set.has(r[col]));
      return this;
    }

    is(col: string, val: unknown) {
      this.predicates.push((r) => r[col] === val);
      return this;
    }

    single() {
      this.mode = "single";
      return this.exec();
    }

    maybeSingle() {
      this.mode = "maybeSingle";
      return this.exec();
    }

    then<T1 = unknown, T2 = never>(
      onfulfilled?: ((value: unknown) => T1 | PromiseLike<T1>) | null,
      onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
    ) {
      return this.exec().then(onfulfilled, onrejected);
    }

    private async exec() {
      if (this.op === "select") {
        const thrown = initial.selectThrows?.[this.table as "agent_principals" | "matrix_accounts"];
        if (thrown) throw thrown;
        const err = initial.selectErrors?.[this.table as "agent_principals" | "matrix_accounts"];
        if (err) return { data: null, error: err };
      }

      const list = (tables[this.table] ??= []);
      const matches = (r: Row) => this.predicates.every((fn) => fn(r));
      let rows: Row[] = [];

      if (this.op === "select") {
        rows = list.filter(matches).map((r) => ({ ...r }));
      } else if (this.op === "insert") {
        for (const r of this.insertRows) {
          const copy = { ...r };
          list.push(copy);
          rows.push({ ...copy });
        }
      } else if (this.op === "update") {
        for (let i = 0; i < list.length; i += 1) {
          if (matches(list[i]!)) {
            list[i] = { ...list[i]!, ...this.patch };
            rows.push({ ...list[i]! });
          }
        }
      }

      if (this.mode === "single") return { data: rows[0], error: null };
      if (this.mode === "maybeSingle") return { data: rows[0] ?? null, error: null };
      return { data: rows, error: null };
    }
  }

  return {
    tables,
    db: {
      from(table: string) {
        return new Query(table);
      },
    } as unknown as Db,
  };
}

function makeFakePool(): LeasePool {
  const conn: LeaseConnection = {
    query: async (sql) => {
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ released: true }] };
      return { rows: [] };
    },
    release: () => {},
  };
  return { connect: async () => conn };
}

describe("agentThreads.jobs (S6 G2)", () => {
  it("registers handler and failure hook in backend/src/jobs/registry.ts", () => {
    expect(DB_JOB_HANDLERS[AGENT_EMBED_DELIVERY_JOB]).toBeTypeOf("function");
    expect(DB_JOB_FAILURE_HOOKS[AGENT_EMBED_DELIVERY_JOB]).toBeTypeOf("function");
  });

  it("delivers queued embed via G1 deliverEncryptedEmbed and marks agent_deliveries sent with event_id", async () => {
    const fake = makeFakeDb({});
    const audits: AuditEventInput[] = [];
    const roomStates = createAgentRoomStateStore();
    roomStates.applyStateEvents(ROOM_ID, [
      {
        type: "m.room.encryption",
        state_key: "",
        sender: OWNER_MATRIX_ID,
        content: { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" },
      },
      { type: "m.room.member", state_key: OWNER_MATRIX_ID, sender: OWNER_MATRIX_ID, content: { membership: "join" } },
      { type: "m.room.member", state_key: HUMAN_BOB_ID, sender: HUMAN_BOB_ID, content: { membership: "join" } },
      { type: "m.room.member", state_key: AGENT_USER_ID, sender: AGENT_USER_ID, content: { membership: "join" } },
    ]);

    const fakeClient: AgentMatrixClient = {
      userId: AGENT_USER_ID,
      deviceId: "DEV1",
      login: vi.fn(),
      keysUpload: vi.fn(),
      keysQuery: vi.fn(),
      keysClaim: vi.fn(),
      sendToDevice: vi.fn(),
      signaturesUpload: vi.fn(),
      deviceSigningUpload: vi.fn(),
      restrictedSync: vi.fn(),
      joinRoom: vi.fn(),
      leaveRoom: vi.fn(),
      sendAgentPrincipalState: vi.fn(),
      sendEncryptedEmbed: vi.fn().mockResolvedValue({ ok: true, value: { eventId: "$sent-ev-1" } }),
      createCryptoTransport: vi.fn(),
    };

    const fakePort = {
      roomSupport: vi.fn().mockResolvedValue({ ok: true, value: { status: "hybrid", settings: {} } }),
      prepareRoom: vi.fn().mockResolvedValue({ ok: true, value: { claimRounds: 1, sharedWith: 2 } }),
      encryptRoomEvent: vi.fn().mockResolvedValue({
        ok: true,
        value: { type: "m.room.encrypted" as const, content: { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768", ciphertext: "abc" } },
      }),
    } as unknown as AgentCryptoPort;

    const runner = createDeliverEncryptedEmbedRunner(async () => ({
      client: fakeClient,
      port: fakePort,
      roomStates,
      ownerMatrixUserId: OWNER_MATRIX_ID,
      pool: makeFakePool(),
      env: VALID_ENV,
      ownOrigin: VALID_ENV.FRONTEND_URL,
      audit: async (e) => {
        audits.push(e);
      },
    }));

    const result = await handleAgentEmbedDelivery(fake.db, makeDbJob(), {
      env: VALID_ENV,
      audit: async (e) => {
        audits.push(e);
      },
      deliver: runner,
      expectedPrincipal: AGENT_USER_ID,
    });

    expect(result).toEqual({
      outcome: "sent",
      deliveryId: DELIVERY_ID,
      eventId: "$sent-ev-1",
    });
    expect(fake.tables.agent_deliveries[0]).toMatchObject({
      id: DELIVERY_ID,
      state: "sent",
      event_id: "$sent-ev-1",
      refusal_code: null,
    });
    expect(JSON.stringify(audits)).not.toContain("Confidential Brief");
    expect(JSON.stringify(audits)).not.toContain("token=abc");
  });

  it("is idempotent on replay when delivery is already sent, refused, or failed", async () => {
    for (const state of ["sent", "refused", "failed"] as const) {
      const fake = makeFakeDb({
        deliveries: [
          makeDeliveryRow({
            state,
            event_id: state === "sent" ? "$already-sent" : null,
            refusal_code: state === "sent" ? null : "some_code",
          }),
        ],
      });
      const deliver = vi.fn();
      const res = await handleAgentEmbedDelivery(fake.db, makeDbJob(), {
        env: VALID_ENV,
        deliver,
      });
      expect(deliver).not.toHaveBeenCalled();
      expect(res).toMatchObject({ outcome: "already_settled", state });
    }
  });

  it("fails closed when agentGatewayEnabled is false or no crypto runtime is wired", async () => {
    // 1. Secret missing / feature flag off -> gateway_disabled
    {
      const fake = makeFakeDb({});
      const deliver = vi.fn();
      const res = await handleAgentEmbedDelivery(fake.db, makeDbJob(), {
        env: { CHAT_AGENTS_ENABLED: "true", MATRIX_IDENTITY_ENABLED: "true" },
        deliver,
      });
      expect(deliver).not.toHaveBeenCalled();
      expect(res).toEqual({ outcome: "failed", deliveryId: DELIVERY_ID, refusalCode: "gateway_disabled" });
      expect(fake.tables.agent_deliveries[0]).toMatchObject({
        state: "failed",
        refusal_code: "gateway_disabled",
      });
    }

    // 2. Default runner (N1 not wired) -> gateway_not_configured
    {
      const fake = makeFakeDb({});
      const res = await handleAgentEmbedDelivery(fake.db, makeDbJob(), { env: VALID_ENV });
      expect(res).toEqual({
        outcome: "failed",
        deliveryId: DELIVERY_ID,
        refusalCode: "gateway_not_configured",
      });
      expect(fake.tables.agent_deliveries[0]).toMatchObject({
        state: "failed",
        refusal_code: "gateway_not_configured",
      });
    }
  });

  it("re-validates embed before delivery and refuses invalid job payloads without calling deliver", async () => {
    const fake = makeFakeDb({});
    const deliver = vi.fn();
    const badJob = makeDbJob({
      payload: {
        deliveryId: DELIVERY_ID,
        grantId: GRANT_ID,
        principalId: PRINCIPAL_ID,
        roomId: ROOM_ID,
        txnId: "txn-job-1",
        embed: {
          ...VALID_EMBED,
          url: "https://app.example.com/chat/123",
        },
      },
    });

    const res = await handleAgentEmbedDelivery(fake.db, badJob, {
      env: VALID_ENV,
      deliver,
    });
    expect(deliver).not.toHaveBeenCalled();
    expect(res).toEqual({ outcome: "failed", deliveryId: DELIVERY_ID, refusalCode: "invalid_embed" });
    expect(fake.tables.agent_deliveries[0]).toMatchObject({
      state: "failed",
      refusal_code: "invalid_embed",
    });
  });

  it("resolves expectedPrincipal from DB when deps.expectedPrincipal is omitted and rejects mismatched attribution before calling deliver", async () => {
    const matrixAccounts = [
      {
        id: MATRIX_ACCOUNT_ID,
        kind: "agent",
        owner_user_id: OWNER_USER_ID,
        server_name: "home.test",
        localpart: "aaaaaaaaaaaaaaaaaaaaa",
        state: "active",
      },
    ];

    // Mismatched agent_attribution.principal -> rejected before invoking deliver.
    {
      const fake = makeFakeDb({ matrixAccounts });
      const deliver = vi.fn();
      const spoofedJob = makeDbJob({
        payload: {
          deliveryId: DELIVERY_ID,
          grantId: GRANT_ID,
          principalId: PRINCIPAL_ID,
          roomId: ROOM_ID,
          txnId: "txn-job-1",
          embed: {
            ...VALID_EMBED,
            agent_attribution: {
              ...VALID_EMBED.agent_attribution,
              principal: "@abbbbbbbbbbbbbbbbbbbb:home.test",
            },
          },
        },
      });

      const res = await handleAgentEmbedDelivery(fake.db, spoofedJob, {
        env: VALID_ENV,
        deliver,
      });
      expect(deliver).not.toHaveBeenCalled();
      expect(res).toEqual({ outcome: "failed", deliveryId: DELIVERY_ID, refusalCode: "invalid_embed" });
      expect(fake.tables.agent_deliveries[0]).toMatchObject({
        state: "failed",
        refusal_code: "invalid_embed",
      });
    }

    // Matching agent_attribution.principal -> invokes deliver and marks sent.
    {
      const fake = makeFakeDb({ matrixAccounts });
      const deliver = vi.fn().mockResolvedValue({ ok: true, eventId: "$db-resolved-1" });
      const res = await handleAgentEmbedDelivery(fake.db, makeDbJob(), {
        env: VALID_ENV,
        deliver,
      });
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(res).toEqual({
        outcome: "sent",
        deliveryId: DELIVERY_ID,
        eventId: "$db-resolved-1",
      });
    }
  });

  it("fails closed with retryable db_read_failed when principal or matrix_accounts lookup errors or throws", async () => {
    const cases: Array<Parameters<typeof makeFakeDb>[0]> = [
      { selectErrors: { agent_principals: { message: "db error" } } },
      { selectErrors: { matrix_accounts: { message: "db error" } } },
      { selectThrows: { agent_principals: new Error("connection reset") } },
      { selectThrows: { matrix_accounts: new Error("connection reset") } },
    ];

    for (const cfg of cases) {
      const fake = makeFakeDb(cfg);
      const deliver = vi.fn();
      await expect(
        handleAgentEmbedDelivery(fake.db, makeDbJob(), {
          env: VALID_ENV,
          deliver,
        }),
      ).rejects.toThrowError(new AgentDeliveryRetryableError("db_read_failed"));
      expect(deliver).not.toHaveBeenCalled();
      expect(fake.tables.agent_deliveries[0]!.state).toBe("queued");
    }
  });

  it("fails closed with principal_not_found when agent_principals or agent matrix_accounts row is missing or non-agent", async () => {
    const now = new Date("2026-12-13T12:05:00.000Z");
    const cases: Array<Parameters<typeof makeFakeDb>[0]> = [
      { principals: [] },
      { matrixAccounts: [] },
      {
        matrixAccounts: [
          {
            id: MATRIX_ACCOUNT_ID,
            kind: "person",
            owner_user_id: OWNER_USER_ID,
            server_name: "home.test",
            localpart: "ppppppppppppppppppppp",
            state: "active",
          },
        ],
      },
      {
        matrixAccounts: [
          {
            id: MATRIX_ACCOUNT_ID,
            kind: "agent",
            owner_user_id: OWNER_USER_ID,
            server_name: "home.test",
            localpart: "not-a-valid-agent-localpart",
            state: "active",
          },
        ],
      },
    ];

    for (const cfg of cases) {
      const fake = makeFakeDb(cfg);
      const deliver = vi.fn();
      const audits: AuditEventInput[] = [];
      const res = await handleAgentEmbedDelivery(fake.db, makeDbJob(), {
        env: VALID_ENV,
        now: () => now,
        audit: async (e) => {
          audits.push(e);
        },
        deliver,
      });

      expect(deliver).not.toHaveBeenCalled();
      expect(res).toEqual({
        outcome: "failed",
        deliveryId: DELIVERY_ID,
        refusalCode: "principal_not_found",
      });
      expect(fake.tables.agent_deliveries[0]).toMatchObject({
        state: "failed",
        refusal_code: "principal_not_found",
        completed_at: now.toISOString(),
      });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: "agent.delivery.failed",
        detail: expect.objectContaining({ refusalCode: "principal_not_found" }),
      });
    }
  });

  it("fails closed with principal_revoked when agent_principals row is not active", async () => {
    const now = new Date("2026-12-13T12:06:00.000Z");
    const fake = makeFakeDb({
      principals: [
        {
          id: PRINCIPAL_ID,
          matrix_account_id: MATRIX_ACCOUNT_ID,
          owner_user_id: OWNER_USER_ID,
          runtime: "private-agent",
          device_id: "DEV1",
          state: "revoked",
          created_at: "2026-12-13T00:00:00.000Z",
          revoked_at: "2026-12-13T12:01:00.000Z",
          revoked_reason: "owner",
        },
      ],
    });
    const deliver = vi.fn();
    const audits: AuditEventInput[] = [];

    const res = await handleAgentEmbedDelivery(fake.db, makeDbJob(), {
      env: VALID_ENV,
      now: () => now,
      audit: async (e) => {
        audits.push(e);
      },
      deliver,
    });

    expect(deliver).not.toHaveBeenCalled();
    expect(res).toEqual({
      outcome: "failed",
      deliveryId: DELIVERY_ID,
      refusalCode: "principal_revoked",
    });
    expect(fake.tables.agent_deliveries[0]).toMatchObject({
      state: "failed",
      refusal_code: "principal_revoked",
      completed_at: now.toISOString(),
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "agent.delivery.failed",
      detail: expect.objectContaining({ refusalCode: "principal_revoked" }),
    });
  });

  it("handles terminal failures without throwing for retry and NEVER auto-acknowledges identity-needs-acknowledgement (O6)", async () => {
    const terminalCases: Array<{
      result: Awaited<ReturnType<NonNullable<Parameters<typeof handleAgentEmbedDelivery>[2]>["deliver"] & {}>>;
      expectedCode: string;
    }> = [
      {
        result: { ok: false, reason: "identity-needs-acknowledgement", users: [HUMAN_BOB_ID] },
        expectedCode: "identity_needs_acknowledgement",
      },
      { result: { ok: false, reason: "grant-expired" }, expectedCode: "grant_expired" },
      { result: { ok: false, reason: "grant-revoked", revokeReason: "owner" }, expectedCode: "grant_revoked" },
      { result: { ok: false, reason: "grant-not-active" }, expectedCode: "grant_inactive" },
      { result: { ok: false, reason: "principal-inactive" }, expectedCode: "principal_revoked" },
      { result: { ok: false, reason: "owner-left" }, expectedCode: "owner_left" },
      { result: { ok: false, reason: "room-unsupported" }, expectedCode: "room_unsupported" },
      { result: { ok: false, reason: "crypto-error", code: "recipient-refused" }, expectedCode: "recipient_refused" },
      {
        result: {
          ok: false,
          reason: "homeserver-send-failed",
          failure: { ok: false, code: "forbidden", status: 403, errcode: "M_FORBIDDEN", retryable: false, retryAfterMs: null },
        },
        expectedCode: "homeserver_send_failed",
      },
    ];

    for (const tc of terminalCases) {
      const fake = makeFakeDb({});
      const res = await handleAgentEmbedDelivery(fake.db, makeDbJob(), {
        env: VALID_ENV,
        deliver: async () => tc.result,
      });
      expect(res).toEqual({
        outcome: "failed",
        deliveryId: DELIVERY_ID,
        refusalCode: tc.expectedCode,
      });
      expect(fake.tables.agent_deliveries[0]).toMatchObject({
        state: "failed",
        refusal_code: tc.expectedCode,
      });
    }
  });

  it("throws scrubbed AgentDeliveryRetryableError on transient faults and marks delivery_exhausted via failure hook", async () => {
    const transientResults = [
      { ok: false as const, reason: "lease-busy" as const },
      { ok: false as const, reason: "lease-error" as const },
      {
        ok: false as const,
        reason: "homeserver-send-failed" as const,
        failure: { ok: false as const, code: "network" as const, status: null, errcode: null, retryable: true, retryAfterMs: null },
      },
      {
        ok: false as const,
        reason: "homeserver-send-failed" as const,
        failure: { ok: false as const, code: "rate-limited" as const, status: 429, errcode: "M_LIMIT_EXCEEDED", retryable: true, retryAfterMs: 1000 },
      },
      {
        ok: false as const,
        reason: "homeserver-send-failed" as const,
        failure: { ok: false as const, code: "server-error" as const, status: 502, errcode: null, retryable: true, retryAfterMs: null },
      },
    ];

    for (const tr of transientResults) {
      const fake = makeFakeDb({});
      await expect(
        handleAgentEmbedDelivery(fake.db, makeDbJob(), {
          env: VALID_ENV,
          deliver: async () => tr,
        }),
      ).rejects.toThrow(AgentDeliveryRetryableError);
      // Delivery stays queued while dbq retries.
      expect(fake.tables.agent_deliveries[0]!.state).toBe("queued");
    }

    // Thrown error from deliver never leaks URL or title.
    {
      const fake = makeFakeDb({});
      let caught: unknown;
      try {
        await handleAgentEmbedDelivery(fake.db, makeDbJob(), {
          env: VALID_ENV,
          deliver: async () => {
            throw new Error(`Failed sending ${VALID_EMBED.url} (${VALID_EMBED.title})`);
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AgentDeliveryRetryableError);
      expect((caught as Error).message).not.toContain(VALID_EMBED.url);
      expect((caught as Error).message).not.toContain(VALID_EMBED.title);
    }

    // Exhausted retries invoke markAgentEmbedDeliveryFailed through dbq's processClaimedJob.
    {
      const exhaustedJob = makeDbJob({ attempts: 5, max_attempts: 5 });
      const fake = makeFakeDb({ jobs: [exhaustedJob] });
      const audits: AuditEventInput[] = [];

      await processClaimedJob(
        fake.db,
        {
          [AGENT_EMBED_DELIVERY_JOB]: (db, job) =>
            handleAgentEmbedDelivery(db, job, {
              env: VALID_ENV,
              deliver: async () => ({ ok: false, reason: "lease-busy" }),
              audit: async (e) => {
                audits.push(e);
              },
            }),
        },
        exhaustedJob,
        {
          [AGENT_EMBED_DELIVERY_JOB]: (db, job) =>
            markAgentEmbedDeliveryFailed(db, job, {
              audit: async (e) => {
                audits.push(e);
              },
            }),
        },
      );

      expect(fake.tables.db_jobs[0]!.status).toBe("failed");
      expect(fake.tables.agent_deliveries[0]).toMatchObject({
        id: DELIVERY_ID,
        state: "failed",
        refusal_code: "delivery_exhausted",
      });
      expect(audits.some((a) => a.action === "agent.delivery.failed")).toBe(true);
    }
  });
});

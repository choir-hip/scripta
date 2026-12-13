import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AuditEventInput } from "../../../lib/audit";
import type { Db } from "../../../lib/db";
import {
  AGENT_EMBED_DELIVERY_JOB,
  DEFAULT_PRINCIPAL_MAX_PER_DAY,
  deliverEmbed,
  listAgentGrantDeliveries,
} from "../agentThreads.service";
import type {
  AgentDeliveryRow,
  AgentPrincipalRow,
  AgentThreadGrantRow,
} from "../agentThreads.types";

type Row = Record<string, unknown>;

const OWNER_USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";
const PRINCIPAL_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const OTHER_PRINCIPAL_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const AGENT_ACCT_ID = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const OWNER_ACCT_ID = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
const GRANT_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
const GRANT_ID_2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
const ROOM_ID = "!thread1:home.test";
const ROOM_ID_2 = "!thread2:home.test";

const AGENT_LOCALPART = "aaaaaaaaaaaaaaaaaaaaa";
const OWNER_LOCALPART = "ppppppppppppppppppppp";
const SERVER_NAME = "home.test";
const AGENT_MATRIX_ID = `@${AGENT_LOCALPART}:${SERVER_NAME}`;
const OWNER_MATRIX_ID = `@${OWNER_LOCALPART}:${SERVER_NAME}`;

const SUBDOMAIN_ENV: NodeJS.ProcessEnv = {
  FRONTEND_URL: "https://app.example.com",
  PUBLISHING: "open",
  PUBLICATION_BASE_URL: "https://pub.example.com",
  PUBLICATION_URL_STYLE: "subdomain",
  PUBLICATION_SECRET: "publication-test-secret-0123456789abcdef",
};

const PATH_ENV: NodeJS.ProcessEnv = {
  FRONTEND_URL: "https://app.example.com",
  PUBLISHING: "open",
  PUBLICATION_BASE_URL: "https://pub.example.com/p",
  PUBLICATION_URL_STYLE: "path",
  PUBLICATION_SECRET: "publication-test-secret-0123456789abcdef",
};

interface FakeStore {
  agent_principals: AgentPrincipalRow[];
  agent_thread_grants: AgentThreadGrantRow[];
  agent_deliveries: AgentDeliveryRow[];
  matrix_accounts: Row[];
  audit_events: Row[];
  raceOnceOnDeliveryInsert?: AgentDeliveryRow | null;
}

function makeFakeDb(store: FakeStore): Db {
  class Query {
    private op: "select" | "insert" | "update" = "select";
    private insertRows: Row[] = [];
    private patch: Row = {};
    private predicates: Array<(r: Row) => boolean> = [];
    private orderBy: { col: string; ascending: boolean } | null = null;
    private limitCount: number | null = null;
    private mode: "many" | "single" | "maybeSingle" = "many";

    constructor(private readonly table: keyof FakeStore & string) {}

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

    gte(col: string, val: string) {
      const valMs = Date.parse(val);
      this.predicates.push((r) => {
        if (typeof r[col] !== "string") return false;
        const rowVal = r[col] as string;
        const rowMs = Date.parse(rowVal);
        if (Number.isFinite(valMs) && Number.isFinite(rowMs)) {
          return rowMs >= valMs;
        }
        return rowVal >= val;
      });
      return this;
    }

    lte(col: string, val: string) {
      const valMs = Date.parse(val);
      this.predicates.push((r) => {
        if (typeof r[col] !== "string") return false;
        const rowVal = r[col] as string;
        const rowMs = Date.parse(rowVal);
        if (Number.isFinite(valMs) && Number.isFinite(rowMs)) {
          return rowMs <= valMs;
        }
        return rowVal <= val;
      });
      return this;
    }

    is(col: string, val: unknown) {
      this.predicates.push((r) => r[col] === val);
      return this;
    }

    order(col: string, opts?: { ascending?: boolean }) {
      this.orderBy = { col, ascending: opts?.ascending ?? true };
      return this;
    }

    limit(n: number) {
      this.limitCount = n;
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
      const list = store[this.table] as unknown as Row[];
      const matches = (r: Row) => this.predicates.every((fn) => fn(r));
      let rows: Row[] = [];

      if (this.op === "select") {
        rows = list.filter(matches).map((r) => ({ ...r }));
        if (this.orderBy) {
          const { col, ascending } = this.orderBy;
          rows.sort((a, b) => {
            const av = String(a[col] ?? "");
            const bv = String(b[col] ?? "");
            return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
        if (this.limitCount !== null) {
          rows = rows.slice(0, this.limitCount);
        }
      } else if (this.op === "insert") {
        for (const r of this.insertRows) {
          if (this.table === "agent_deliveries") {
            if (store.raceOnceOnDeliveryInsert) {
              const raced = store.raceOnceOnDeliveryInsert;
              store.raceOnceOnDeliveryInsert = null;
              store.agent_deliveries.push({ ...raced });
              return {
                data: null,
                error: { code: "23505", message: "duplicate key", details: null, hint: null },
                count: null,
                status: 409,
                statusText: "Conflict",
              };
            }
            const dup = store.agent_deliveries.some(
              (d) => d.grant_id === r.grant_id && d.txn_id === r.txn_id,
            );
            if (dup) {
              return {
                data: null,
                error: { code: "23505", message: "duplicate key", details: null, hint: null },
                count: null,
                status: 409,
                statusText: "Conflict",
              };
            }
          }
          const created: Row = {
            id: crypto.randomUUID(),
            created_at: "2026-12-13T12:00:00.000Z",
            ...r,
          };
          list.push(created);
          rows.push({ ...created });
        }
      } else if (this.op === "update") {
        for (let i = 0; i < list.length; i += 1) {
          if (matches(list[i]!)) {
            list[i] = { ...list[i]!, ...this.patch };
            rows.push({ ...list[i]! });
          }
        }
      }

      if (this.mode === "single") {
        return { data: rows[0], error: null, count: 1, status: 200, statusText: "OK" };
      }
      if (this.mode === "maybeSingle") {
        return { data: rows[0] ?? null, error: null, count: rows.length, status: 200, statusText: "OK" };
      }
      return { data: rows, error: null, count: rows.length, status: 200, statusText: "OK" };
    }
  }

  return {
    from(table: string) {
      return new Query(table as keyof FakeStore & string);
    },
  } as unknown as Db;
}

function makeBaseStore(overrides: Partial<FakeStore> = {}): FakeStore {
  return {
    agent_principals: [
      {
        id: PRINCIPAL_ID,
        matrix_account_id: AGENT_ACCT_ID,
        owner_user_id: OWNER_USER_ID,
        runtime: "private-agent",
        device_id: "DEV1",
        state: "active",
        created_at: "2026-12-13T00:00:00.000Z",
        revoked_at: null,
        revoked_reason: null,
      },
    ],
    agent_thread_grants: [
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
    ],
    agent_deliveries: [],
    matrix_accounts: [
      {
        id: AGENT_ACCT_ID,
        kind: "agent",
        owner_user_id: OWNER_USER_ID,
        server_name: SERVER_NAME,
        localpart: AGENT_LOCALPART,
        state: "active",
      },
      {
        id: OWNER_ACCT_ID,
        kind: "person",
        owner_user_id: OWNER_USER_ID,
        server_name: SERVER_NAME,
        localpart: OWNER_LOCALPART,
        state: "active",
      },
    ],
    audit_events: [],
    ...overrides,
  };
}

describe("agentThreads.deliveries (S6 G2)", () => {
  it("accepts a valid external embed, enqueues durable job, persists host+sha256 only, and never fetches URL", async () => {
    const store = makeBaseStore();
    const db = makeFakeDb(store);
    const enqueued: Array<{ kind: string; payload: Record<string, unknown>; dedupeKey?: string }> = [];
    const audits: AuditEventInput[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const res = await deliverEmbed(
      db,
      {
        grantId: GRANT_ID,
        txnId: "txn-ext-1",
        kind: "external",
        url: "https://Docs.Example.org/reports/q4?token=secret",
        title: "Q4 Report",
        mimeType: "application/pdf",
        sizeBytes: 12345,
        callerPrincipalId: PRINCIPAL_ID,
      },
      {
        env: SUBDOMAIN_ENV,
        now: () => new Date("2026-12-13T12:00:00.000Z"),
        audit: async (e) => {
          audits.push(e);
        },
        enqueueJob: async (_db, input) => {
          enqueued.push(input);
          return { id: "job-1", deduped: false };
        },
      },
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    expect(res).toEqual({
      ok: true,
      data: {
        deliveryId: expect.any(String),
        state: "queued",
        eventId: null,
        refusalCode: null,
        duplicate: false,
      },
    });

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toEqual({
      kind: AGENT_EMBED_DELIVERY_JOB,
      dedupeKey: `${AGENT_EMBED_DELIVERY_JOB}:${(res as { ok: true; data: { deliveryId: string } }).data.deliveryId}`,
      maxAttempts: 5,
      payload: {
        deliveryId: (res as { ok: true; data: { deliveryId: string } }).data.deliveryId,
        grantId: GRANT_ID,
        principalId: PRINCIPAL_ID,
        roomId: ROOM_ID,
        txnId: "txn-ext-1",
        embed: {
          v: 1,
          kind: "external",
          url: "https://Docs.Example.org/reports/q4?token=secret",
          title: "Q4 Report",
          mime_type: "application/pdf",
          version: { n: null, living: false },
          access: null,
          size_bytes: 12345,
          agent_attribution: {
            principal: AGENT_MATRIX_ID,
            on_behalf_of: OWNER_MATRIX_ID,
            runtime: "private-agent",
          },
        },
      },
    });

    // Content-free persistence invariant: NO URL, NO title, NO embed content in agent_deliveries or audit.
    expect(store.agent_deliveries).toHaveLength(1);
    const row = store.agent_deliveries[0]!;
    expect(row.url_host).toBe("docs.example.org");
    expect(row.url_sha256).toBe(
      crypto.createHash("sha256").update("https://Docs.Example.org/reports/q4?token=secret").digest("hex"),
    );
    expect(row.state).toBe("queued");
    expect(JSON.stringify(row)).not.toContain("Q4 Report");
    expect(JSON.stringify(row)).not.toContain("token=secret");
    expect(JSON.stringify(audits)).not.toContain("Q4 Report");
    expect(JSON.stringify(audits)).not.toContain("token=secret");
  });

  it("fills title, mime_type, version, and access from own live publication and ignores agent overrides", async () => {
    const store = makeBaseStore();
    const db = makeFakeDb(store);
    const enqueued: Array<{ payload: Record<string, unknown> }> = [];
    const pubUrl = "https://34-chapeau-1207-shiso.pub.example.com/";

    const res = await deliverEmbed(
      db,
      {
        grantId: GRANT_ID,
        txnId: "txn-pub-1",
        kind: "interactive_code",
        url: pubUrl,
        title: "Spoofed Agent Title",
        mimeType: "text/html",
        callerPrincipalId: PRINCIPAL_ID,
      },
      {
        env: SUBDOMAIN_ENV,
        now: () => new Date("2026-12-13T12:00:00.000Z"),
        resolvePublication: async (_db, params) => {
          expect(params).toEqual({ userId: OWNER_USER_ID, url: pubUrl });
          return {
            publicationId: "pub-1",
            title: "Author's Canonical Brief\nLine 2",
            mimeType: "text/html",
            version: { n: 7, living: true },
            access: "gated",
            urlStyle: "subdomain",
          };
        },
        enqueueJob: async (_db, input) => {
          enqueued.push(input);
          return { id: "job-pub-1", deduped: false };
        },
      },
    );

    expect(res.ok).toBe(true);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.payload.embed).toEqual({
      v: 1,
      kind: "interactive_code",
      url: pubUrl,
      title: "Author's Canonical Brief Line 2",
      mime_type: "text/html",
      version: { n: 7, living: true },
      access: "gated",
      size_bytes: null,
      agent_attribution: {
        principal: AGENT_MATRIX_ID,
        on_behalf_of: OWNER_MATRIX_ID,
        runtime: "private-agent",
      },
    });
  });

  it("normalizes own publication titles (truncation >80 code points, trimming, bidi/zero-width stripping, non-BMP surrogate pairs)", async () => {
    const pubUrl = "https://34-chapeau-1207-shiso.pub.example.com/";
    const cases: Array<{ label: string; rawTitle: string; expectedTitle: string | null }> = [
      {
        label: "truncates >80 ASCII code points",
        rawTitle: "a".repeat(95),
        expectedTitle: "a".repeat(80),
      },
      {
        label: "trims leading/trailing spaces and whitespace controls",
        rawTitle: "  \t Hello\nPublication \r  ",
        expectedTitle: "Hello Publication",
      },
      {
        label: "strips bidi override and zero-width characters",
        rawTitle: "\u200b\u202eSafe\u2066 Report\u200f\ufeff",
        expectedTitle: "Safe Report",
      },
      {
        label: "preserves non-BMP surrogate pairs and counts by code points not UTF-16 code units",
        rawTitle: "🚀".repeat(81),
        expectedTitle: "🚀".repeat(80),
      },
      {
        label: "normalizes NFD combining marks to NFC and strips lone surrogates",
        rawTitle: `  Cafe\u0301 \uD800 🚀\u200b  `,
        expectedTitle: "Café  🚀",
      },
      {
        label: "returns null when title becomes empty after stripping invisible/control characters",
        rawTitle: "\u200b \u202e\t\n\ufeff",
        expectedTitle: null,
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const store = makeBaseStore();
      const db = makeFakeDb(store);
      const enqueued: Array<{ payload: Record<string, unknown> }> = [];

      const res = await deliverEmbed(
        db,
        {
          grantId: GRANT_ID,
          txnId: `txn-pub-norm-${i}`,
          kind: "document",
          url: pubUrl,
          callerPrincipalId: PRINCIPAL_ID,
        },
        {
          env: SUBDOMAIN_ENV,
          now: () => new Date("2026-12-13T12:00:00.000Z"),
          resolvePublication: async () => ({
            publicationId: "pub-norm",
            title: c.rawTitle,
            mimeType: "application/pdf",
            version: { n: 1, living: false },
            access: "open",
            urlStyle: "subdomain",
          }),
          enqueueJob: async (_db, input) => {
            enqueued.push(input);
            return { id: `job-norm-${i}`, deduped: false };
          },
        },
      );

      expect(res.ok, c.label).toBe(true);
      expect(enqueued, c.label).toHaveLength(1);
      const embed = enqueued[0]!.payload.embed as { title: string | null };
      expect(embed.title, c.label).toBe(c.expectedTitle);
      if (embed.title !== null) {
        expect([...embed.title].length, c.label).toBeLessThanOrEqual(80);
      }
    }
  });

  it("refuses unowned, revoked, expired, or malformed content-origin links (subdomain and path styles) without falling back to external", async () => {
    for (const [env, url] of [
      [SUBDOMAIN_ENV, "https://other-user-token.pub.example.com/"],
      [SUBDOMAIN_ENV, "https://pub.example.com/not-a-token"],
      [PATH_ENV, "https://pub.example.com/p/foreign-token/"],
    ] as const) {
      const store = makeBaseStore();
      const db = makeFakeDb(store);
      const enqueueJob = vi.fn();

      const res = await deliverEmbed(
        db,
        {
          grantId: GRANT_ID,
          txnId: "txn-unowned-pub",
          kind: "document",
          url,
          title: "Agent Spoofed Title",
          callerPrincipalId: PRINCIPAL_ID,
        },
        {
          env,
          resolvePublication: async () => null,
          enqueueJob,
        },
      );

      expect(res).toMatchObject({ ok: false, kind: "not_found", code: "publication_not_found" });
      expect(enqueueJob).not.toHaveBeenCalled();
      expect(store.agent_deliveries).toHaveLength(1);
      expect(store.agent_deliveries[0]).toMatchObject({
        state: "refused",
        refusal_code: "publication_not_found",
      });
    }
  });

  it("refuses own-origin URLs (FRONTEND_URL) including explicit :443 port and records refusal", async () => {
    for (const url of [
      "https://app.example.com/chat/secret-thread-123",
      "https://APP.example.com:443/projects/456",
    ]) {
      const store = makeBaseStore();
      const db = makeFakeDb(store);
      const enqueueJob = vi.fn();

      const res = await deliverEmbed(
        db,
        {
          grantId: GRANT_ID,
          txnId: "txn-own-origin",
          kind: "external",
          url,
          title: "My Chat",
          callerPrincipalId: PRINCIPAL_ID,
        },
        { env: SUBDOMAIN_ENV, enqueueJob },
      );

      expect(res).toMatchObject({ ok: false, kind: "forbidden", code: "own_origin_not_allowed" });
      expect(enqueueJob).not.toHaveBeenCalled();
      expect(store.agent_deliveries[0]).toMatchObject({
        state: "refused",
        refusal_code: "own_origin_not_allowed",
        url_host: "app.example.com",
      });
    }
  });

  it("refuses D.1/D.3 invalid URLs, invalid titles (rejected not repaired), invalid mime types, and invalid sizeBytes", async () => {
    const cases: Array<{
      label: string;
      input: Partial<Parameters<typeof deliverEmbed>[1]>;
      expectedCode: string;
    }> = [
      { label: "http scheme", input: { url: "http://example.org/doc.pdf" }, expectedCode: "invalid_url" },
      { label: "localhost", input: { url: "https://localhost/doc.pdf" }, expectedCode: "invalid_url" },
      { label: "IP literal", input: { url: "https://127.0.0.1/doc.pdf" }, expectedCode: "invalid_url" },
      { label: "userinfo", input: { url: "https://user:pass@example.org/doc.pdf" }, expectedCode: "invalid_url" },
      { label: "fragment", input: { url: "https://example.org/doc.pdf#page=2" }, expectedCode: "invalid_url" },
      { label: "non-443 port", input: { url: "https://example.org:8443/doc.pdf" }, expectedCode: "invalid_url" },
      { label: "empty title", input: { title: "" }, expectedCode: "invalid_title" },
      { label: "leading space title", input: { title: " Leading" }, expectedCode: "invalid_title" },
      { label: "newline title", input: { title: "Line 1\nLine 2" }, expectedCode: "invalid_title" },
      { label: "bidi title", input: { title: "Safe\u202eEvil" }, expectedCode: "invalid_title" },
      { label: "zero-width title", input: { title: "Safe\u200bTitle" }, expectedCode: "invalid_title" },
      { label: "NFD title", input: { title: "Cafe\u0301" }, expectedCode: "invalid_title" },
      { label: "over 80 code points", input: { title: "a".repeat(81) }, expectedCode: "invalid_title" },
      { label: "SVG mime", input: { kind: "image", mimeType: "image/svg+xml" }, expectedCode: "invalid_mime_type" },
      { label: "negative size", input: { sizeBytes: -1 }, expectedCode: "invalid_size" },
    ];

    for (const c of cases) {
      const store = makeBaseStore();
      const db = makeFakeDb(store);
      const enqueueJob = vi.fn();

      const res = await deliverEmbed(
        db,
        {
          grantId: GRANT_ID,
          txnId: "txn-invalid",
          kind: "external",
          url: "https://example.org/resource",
          title: "Valid Title",
          callerPrincipalId: PRINCIPAL_ID,
          ...c.input,
        },
        { env: SUBDOMAIN_ENV, enqueueJob },
      );

      expect(res, c.label).toMatchObject({ ok: false, code: c.expectedCode });
      expect(enqueueJob).not.toHaveBeenCalled();
      expect(store.agent_deliveries[0], c.label).toMatchObject({
        state: "refused",
        refusal_code: c.expectedCode,
      });
    }
  });

  it("refuses cross-principal credentials, inactive/expired/revoked grants, disallowed kinds, and revoked principals", async () => {
    // 1. Cross-principal attempt MUST fail 404 without writing to victim's agent_deliveries.
    {
      const store = makeBaseStore();
      const db = makeFakeDb(store);
      const res = await deliverEmbed(db, {
        grantId: GRANT_ID,
        txnId: "txn-cross",
        kind: "external",
        url: "https://example.org/a",
        callerPrincipalId: OTHER_PRINCIPAL_ID,
      });
      expect(res).toMatchObject({ ok: false, kind: "not_found", code: "grant_not_found" });
      expect(store.agent_deliveries).toHaveLength(0);
    }

    // 2. Kind not allowed by grant.
    {
      const store = makeBaseStore();
      store.agent_thread_grants[0]!.kinds = ["document"];
      const db = makeFakeDb(store);
      const res = await deliverEmbed(db, {
        grantId: GRANT_ID,
        txnId: "txn-kind",
        kind: "external",
        url: "https://example.org/a",
        callerPrincipalId: PRINCIPAL_ID,
      });
      expect(res).toMatchObject({ ok: false, kind: "forbidden", code: "kind_not_allowed" });
      expect(store.agent_deliveries[0]?.refusal_code).toBe("kind_not_allowed");
    }

    // 3. Pending grant.
    {
      const store = makeBaseStore();
      store.agent_thread_grants[0]!.state = "pending";
      const db = makeFakeDb(store);
      const res = await deliverEmbed(db, {
        grantId: GRANT_ID,
        txnId: "txn-pending",
        kind: "external",
        url: "https://example.org/a",
        callerPrincipalId: PRINCIPAL_ID,
      });
      expect(res).toMatchObject({ ok: false, kind: "forbidden", code: "grant_not_active" });
    }

    // 4. Revoked grant.
    {
      const store = makeBaseStore();
      store.agent_thread_grants[0]!.state = "revoked";
      const db = makeFakeDb(store);
      const res = await deliverEmbed(db, {
        grantId: GRANT_ID,
        txnId: "txn-revoked",
        kind: "external",
        url: "https://example.org/a",
        callerPrincipalId: PRINCIPAL_ID,
      });
      expect(res).toMatchObject({ ok: false, kind: "forbidden", code: "grant_revoked" });
    }

    // 5. Expired grant (fail-closed) lazily revokes grant + refuses.
    {
      const store = makeBaseStore();
      store.agent_thread_grants[0]!.expires_at = "2026-12-13T11:59:59.000Z";
      const db = makeFakeDb(store);
      const res = await deliverEmbed(
        db,
        {
          grantId: GRANT_ID,
          txnId: "txn-expired",
          kind: "external",
          url: "https://example.org/a",
          callerPrincipalId: PRINCIPAL_ID,
        },
        { now: () => new Date("2026-12-13T12:00:00.000Z") },
      );
      expect(res).toMatchObject({ ok: false, kind: "forbidden", code: "grant_expired" });
      expect(store.agent_thread_grants[0]!.state).toBe("revoked");
      expect(store.agent_thread_grants[0]!.revoke_reason).toBe("expired");
    }

    // 6. Revoked principal.
    {
      const store = makeBaseStore();
      store.agent_principals[0]!.state = "revoked";
      const db = makeFakeDb(store);
      const res = await deliverEmbed(db, {
        grantId: GRANT_ID,
        txnId: "txn-rev-principal",
        kind: "external",
        url: "https://example.org/a",
        callerPrincipalId: PRINCIPAL_ID,
      });
      expect(res).toMatchObject({ ok: false, kind: "forbidden", code: "principal_inactive" });
    }
  });

  it("enforces per-grant hourly, per-grant daily, and per-principal 200/day limits while ignoring refused/failed deliveries", async () => {
    const now = new Date("2026-12-13T12:00:00.000Z");

    // 1. Grant hourly limit (max_per_hour = 2).
    {
      const deliveries: AgentDeliveryRow[] = [
        {
          id: "d1",
          grant_id: GRANT_ID,
          principal_id: PRINCIPAL_ID,
          txn_id: "t1",
          kind: "external",
          url_host: "example.org",
          url_sha256: "a".repeat(64),
          event_id: "$e1",
          state: "sent",
          refusal_code: null,
          created_at: "2026-12-13T11:30:00.000Z",
          completed_at: "2026-12-13T11:30:01.000Z",
        },
        {
          id: "d2",
          grant_id: GRANT_ID,
          principal_id: PRINCIPAL_ID,
          txn_id: "t2",
          kind: "external",
          url_host: "example.org",
          url_sha256: "b".repeat(64),
          event_id: null,
          state: "queued",
          refusal_code: null,
          created_at: "2026-12-13T11:45:00.000Z",
          completed_at: null,
        },
        // Refused row should NOT count against quota.
        {
          id: "d3",
          grant_id: GRANT_ID,
          principal_id: PRINCIPAL_ID,
          txn_id: "t3",
          kind: "external",
          url_host: "example.org",
          url_sha256: "c".repeat(64),
          event_id: null,
          state: "refused",
          refusal_code: "invalid_title",
          created_at: "2026-12-13T11:50:00.000Z",
          completed_at: "2026-12-13T11:50:00.000Z",
        },
      ];
      const store = makeBaseStore({ agent_deliveries: deliveries });
      store.agent_thread_grants[0]!.max_per_hour = 2;
      store.agent_thread_grants[0]!.max_per_day = 10;
      const db = makeFakeDb(store);
      const enqueueJob = vi.fn();

      const res = await deliverEmbed(
        db,
        {
          grantId: GRANT_ID,
          txnId: "t4",
          kind: "external",
          url: "https://example.org/new",
          callerPrincipalId: PRINCIPAL_ID,
        },
        { now: () => now, enqueueJob },
      );
      expect(res).toMatchObject({ ok: false, code: "rate_limit_grant_hourly" });
      expect(enqueueJob).not.toHaveBeenCalled();
    }

    // 2. Grant daily limit (max_per_day = 3, with deliveries spread across >1h ago).
    {
      const deliveries: AgentDeliveryRow[] = [0, 1, 2].map((i) => ({
        id: `dd-${i}`,
        grant_id: GRANT_ID,
        principal_id: PRINCIPAL_ID,
        txn_id: `td-${i}`,
        kind: "external",
        url_host: "example.org",
        url_sha256: String(i).repeat(64).slice(0, 64),
        event_id: `$ed-${i}`,
        state: "sent",
        refusal_code: null,
        created_at: `2026-12-13T0${i + 1}:00:00.000Z`,
        completed_at: `2026-12-13T0${i + 1}:00:01.000Z`,
      }));
      const store = makeBaseStore({ agent_deliveries: deliveries });
      store.agent_thread_grants[0]!.max_per_hour = 2;
      store.agent_thread_grants[0]!.max_per_day = 3;
      const db = makeFakeDb(store);
      const res = await deliverEmbed(
        db,
        {
          grantId: GRANT_ID,
          txnId: "td-new",
          kind: "external",
          url: "https://example.org/new",
          callerPrincipalId: PRINCIPAL_ID,
        },
        { now: () => now },
      );
      expect(res).toMatchObject({ ok: false, code: "rate_limit_grant_daily" });
    }

    // 3. Principal daily limit (200/day across multiple grants).
    {
      const deliveries: AgentDeliveryRow[] = Array.from(
        { length: DEFAULT_PRINCIPAL_MAX_PER_DAY },
        (_, i) => ({
          id: `pd-${i}`,
          grant_id: GRANT_ID_2,
          principal_id: PRINCIPAL_ID,
          txn_id: `tp-${i}`,
          kind: "external",
          url_host: "example.org",
          url_sha256: "d".repeat(64),
          event_id: `$ep-${i}`,
          state: "sent",
          refusal_code: null,
          created_at: "2026-12-13T06:00:00.000Z",
          completed_at: "2026-12-13T06:00:01.000Z",
        }),
      );
      const store = makeBaseStore({ agent_deliveries: deliveries });
      store.agent_thread_grants.push({
        ...store.agent_thread_grants[0]!,
        id: GRANT_ID_2,
        room_id: ROOM_ID_2,
      });
      const db = makeFakeDb(store);
      const res = await deliverEmbed(
        db,
        {
          grantId: GRANT_ID,
          txnId: "tp-new",
          kind: "external",
          url: "https://example.org/new",
          callerPrincipalId: PRINCIPAL_ID,
        },
        { now: () => now },
      );
      expect(res).toMatchObject({ ok: false, code: "rate_limit_principal_daily" });
    }

    // 4. Regression: Postgres +00:00 (without .000Z) and non-UTC -05:00 timestamps near the 1-hour boundary.
    {
      // now = 2026-12-13T12:00:00.000Z -> 1 hour boundary is 11:00:00.000Z.
      // "+00:00" without milliseconds sorts lexicographically BEFORE ".000Z", and
      // "06:30:00-05:00" (= 11:30:00Z) sorts lexicographically BEFORE "11:00:00.000Z".
      // Numeric timestamp comparison must count both inside the 1-hour window.
      const deliveries: AgentDeliveryRow[] = [
        {
          id: "tz-1",
          grant_id: GRANT_ID,
          principal_id: PRINCIPAL_ID,
          txn_id: "t-tz-1",
          kind: "external",
          url_host: "example.org",
          url_sha256: "e".repeat(64),
          event_id: "$etz1",
          state: "sent",
          refusal_code: null,
          created_at: "2026-12-13T11:00:00+00:00",
          completed_at: "2026-12-13T11:00:01+00:00",
        },
        {
          id: "tz-2",
          grant_id: GRANT_ID,
          principal_id: PRINCIPAL_ID,
          txn_id: "t-tz-2",
          kind: "external",
          url_host: "example.org",
          url_sha256: "f".repeat(64),
          event_id: null,
          state: "queued",
          refusal_code: null,
          created_at: "2026-12-13T06:30:00-05:00",
          completed_at: null,
        },
        // Outside 1-hour window (10:59:59Z = 05:59:59-05:00) must NOT count toward hourly limit.
        {
          id: "tz-old",
          grant_id: GRANT_ID,
          principal_id: PRINCIPAL_ID,
          txn_id: "t-tz-old",
          kind: "external",
          url_host: "example.org",
          url_sha256: "1".repeat(64),
          event_id: "$etzold",
          state: "sent",
          refusal_code: null,
          created_at: "2026-12-13T05:59:59-05:00",
          completed_at: "2026-12-13T05:59:59-05:00",
        },
      ];
      const store = makeBaseStore({ agent_deliveries: deliveries });
      store.agent_thread_grants[0]!.max_per_hour = 2;
      store.agent_thread_grants[0]!.max_per_day = 10;
      const db = makeFakeDb(store);
      const enqueueJob = vi.fn();

      const blocked = await deliverEmbed(
        db,
        {
          grantId: GRANT_ID,
          txnId: "t-tz-new-blocked",
          kind: "external",
          url: "https://example.org/new",
          callerPrincipalId: PRINCIPAL_ID,
        },
        { now: () => now, enqueueJob },
      );
      expect(blocked).toMatchObject({ ok: false, code: "rate_limit_grant_hourly" });
      expect(enqueueJob).not.toHaveBeenCalled();

      // With max_per_hour = 3, only the 2 in-window deliveries count (tz-old is outside), so delivery succeeds.
      const storeAllowed = makeBaseStore({ agent_deliveries: deliveries });
      storeAllowed.agent_thread_grants[0]!.max_per_hour = 3;
      storeAllowed.agent_thread_grants[0]!.max_per_day = 10;
      const dbAllowed = makeFakeDb(storeAllowed);
      const enqueueAllowed = vi.fn().mockResolvedValue({ id: "job-tz-ok", deduped: false });

      const allowed = await deliverEmbed(
        dbAllowed,
        {
          grantId: GRANT_ID,
          txnId: "t-tz-new-allowed",
          kind: "external",
          url: "https://example.org/new-ok",
          callerPrincipalId: PRINCIPAL_ID,
        },
        { now: () => now, enqueueJob: enqueueAllowed },
      );
      expect(allowed).toMatchObject({ ok: true, data: { state: "queued" } });
      expect(enqueueAllowed).toHaveBeenCalledTimes(1);
    }
  });

  it("is idempotent on matching (grant_id, txn_id), rejects conflicting payload with 409, and handles concurrent 23505 races", async () => {
    const store = makeBaseStore();
    const db = makeFakeDb(store);
    const enqueueJob = vi.fn().mockResolvedValue({ id: "job-1", deduped: false });

    const first = await deliverEmbed(
      db,
      {
        grantId: GRANT_ID,
        txnId: "txn-idem",
        kind: "external",
        url: "https://example.org/doc",
        title: "Doc",
        callerPrincipalId: PRINCIPAL_ID,
      },
      { env: SUBDOMAIN_ENV, enqueueJob },
    );
    expect(first.ok).toBe(true);
    const firstId = (first as { ok: true; data: { deliveryId: string } }).data.deliveryId;

    // Duplicate retry even if hourly limit is now 0 (idempotency runs BEFORE rate limit!).
    store.agent_thread_grants[0]!.max_per_hour = 0;
    const retry = await deliverEmbed(
      db,
      {
        grantId: GRANT_ID,
        txnId: "txn-idem",
        kind: "external",
        url: "https://example.org/doc",
        title: "Doc",
        callerPrincipalId: PRINCIPAL_ID,
      },
      { env: SUBDOMAIN_ENV, enqueueJob },
    );
    expect(retry).toEqual({
      ok: true,
      data: {
        deliveryId: firstId,
        state: "queued",
        eventId: null,
        refusalCode: null,
        duplicate: true,
      },
    });
    expect(enqueueJob).toHaveBeenCalledTimes(1);

    // Different URL with same txnId -> 409 txn_id_conflict.
    const conflictUrl = await deliverEmbed(
      db,
      {
        grantId: GRANT_ID,
        txnId: "txn-idem",
        kind: "external",
        url: "https://example.org/other",
        callerPrincipalId: PRINCIPAL_ID,
      },
      { env: SUBDOMAIN_ENV, enqueueJob },
    );
    expect(conflictUrl).toMatchObject({ ok: false, kind: "conflict", code: "txn_id_conflict" });

    // Different kind with same txnId -> 409 txn_id_conflict.
    const conflictKind = await deliverEmbed(
      db,
      {
        grantId: GRANT_ID,
        txnId: "txn-idem",
        kind: "document",
        url: "https://example.org/doc",
        callerPrincipalId: PRINCIPAL_ID,
      },
      { env: SUBDOMAIN_ENV, enqueueJob },
    );
    expect(conflictKind).toMatchObject({ ok: false, kind: "conflict", code: "txn_id_conflict" });

    // Concurrent insert race on unique (grant_id, txn_id).
    const racedRow: AgentDeliveryRow = {
      id: "99999999-9999-4999-8999-999999999999",
      grant_id: GRANT_ID,
      principal_id: PRINCIPAL_ID,
      txn_id: "txn-race",
      kind: "external",
      url_host: "example.org",
      url_sha256: crypto.createHash("sha256").update("https://example.org/race").digest("hex"),
      event_id: "$event-race",
      state: "sent",
      refusal_code: null,
      created_at: "2026-12-13T12:00:00.000Z",
      completed_at: "2026-12-13T12:00:01.000Z",
    };
    const raceStore = makeBaseStore({ raceOnceOnDeliveryInsert: racedRow });
    const raceDb = makeFakeDb(raceStore);
    const raceEnqueue = vi.fn();

    const racedRes = await deliverEmbed(
      raceDb,
      {
        grantId: GRANT_ID,
        txnId: "txn-race",
        kind: "external",
        url: "https://example.org/race",
        callerPrincipalId: PRINCIPAL_ID,
      },
      { env: SUBDOMAIN_ENV, enqueueJob: raceEnqueue },
    );
    expect(racedRes).toEqual({
      ok: true,
      data: {
        deliveryId: racedRow.id,
        state: "sent",
        eventId: "$event-race",
        refusalCode: null,
        duplicate: true,
      },
    });
    expect(raceEnqueue).not.toHaveBeenCalled();
  });

  it("marks delivery failed (enqueue_failed) if enqueueDbJob throws", async () => {
    const store = makeBaseStore();
    const db = makeFakeDb(store);

    const res = await deliverEmbed(
      db,
      {
        grantId: GRANT_ID,
        txnId: "txn-enq-fail",
        kind: "external",
        url: "https://example.org/doc",
        callerPrincipalId: PRINCIPAL_ID,
      },
      {
        env: SUBDOMAIN_ENV,
        enqueueJob: async () => {
          throw new Error("dbq connection refused");
        },
      },
    );

    expect(res).toMatchObject({ ok: false, kind: "error" });
    expect(store.agent_deliveries).toHaveLength(1);
    expect(store.agent_deliveries[0]).toMatchObject({
      state: "failed",
      refusal_code: "enqueue_failed",
    });
  });

  it("lists recent content-free deliveries for the grant owner and hides foreign grants", async () => {
    const store = makeBaseStore({
      agent_deliveries: [
        {
          id: "d-1",
          grant_id: GRANT_ID,
          principal_id: PRINCIPAL_ID,
          txn_id: "t-1",
          kind: "external",
          url_host: "example.org",
          url_sha256: "a".repeat(64),
          event_id: "$e1",
          state: "sent",
          refusal_code: null,
          created_at: "2026-12-13T10:00:00.000Z",
          completed_at: "2026-12-13T10:00:02.000Z",
        },
      ],
    });
    const db = makeFakeDb(store);

    const own = await listAgentGrantDeliveries(db, {
      ownerUserId: OWNER_USER_ID,
      grantId: GRANT_ID,
    });
    expect(own).toEqual({
      ok: true,
      data: [
        {
          id: "d-1",
          grantId: GRANT_ID,
          principalId: PRINCIPAL_ID,
          txnId: "t-1",
          kind: "external",
          urlHost: "example.org",
          state: "sent",
          refusalCode: null,
          eventId: "$e1",
          createdAt: "2026-12-13T10:00:00.000Z",
          completedAt: "2026-12-13T10:00:02.000Z",
        },
      ],
    });

    const foreign = await listAgentGrantDeliveries(db, {
      ownerUserId: OTHER_USER_ID,
      grantId: GRANT_ID,
    });
    expect(foreign).toMatchObject({ ok: false, kind: "not_found", code: "grant_not_found" });
  });
});

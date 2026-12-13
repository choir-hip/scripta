import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AuditEventInput } from "../../../lib/audit";
import type { Db } from "../../../lib/db";
import {
  DELIVERY_CREDENTIAL_PREFIX,
  authenticateDeliveryCredential,
  createAgentDeliveryCredential,
  listAgentDeliveryCredentials,
  revokeAgentDeliveryCredential,
} from "../agentThreads.service";
import type { AgentDeliveryCredentialRow, AgentPrincipalRow } from "../agentThreads.types";

type Row = Record<string, unknown>;

const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";
const PRINCIPAL_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const PRINCIPAL_REVOKED = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";

interface FakeStore {
  agent_principals: AgentPrincipalRow[];
  agent_delivery_credentials: AgentDeliveryCredentialRow[];
  audit_events: Row[];
  failUpdateOnce?: boolean;
}

function makeFakeDb(store: FakeStore): Db {
  class Query {
    private op: "select" | "insert" | "update" = "select";
    private insertRows: Row[] = [];
    private patch: Row = {};
    private predicates: Array<(r: Row) => boolean> = [];
    private orderBy: { col: string; ascending: boolean } | null = null;
    private mode: "many" | "single" | "maybeSingle" = "many";
    private selectedCols = "*";

    constructor(private readonly table: keyof FakeStore & string) {}

    select(cols = "*") {
      this.selectedCols = cols;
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

    is(col: string, val: unknown) {
      this.predicates.push((r) => r[col] === val);
      return this;
    }

    order(col: string, opts?: { ascending?: boolean }) {
      this.orderBy = { col, ascending: opts?.ascending ?? true };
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

    private project(row: Row): Row {
      if (this.selectedCols.trim() === "*") return { ...row };
      const cols = this.selectedCols
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      const out: Row = {};
      for (const c of cols) {
        out[c] = row[c];
      }
      return out;
    }

    private async exec() {
      const list = store[this.table] as unknown as Row[];
      const matches = (r: Row) => this.predicates.every((fn) => fn(r));
      let rows: Row[] = [];

      if (this.op === "select") {
        rows = list.filter(matches).map((r) => this.project(r));
        if (this.orderBy) {
          const { col, ascending } = this.orderBy;
          rows.sort((a, b) => {
            const av = String(a[col] ?? "");
            const bv = String(b[col] ?? "");
            return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
      } else if (this.op === "insert") {
        for (const r of this.insertRows) {
          const created: Row = {
            id: crypto.randomUUID(),
            created_at: "2026-12-13T12:00:00.000Z",
            last_used_at: null,
            revoked_at: null,
            ...r,
          };
          list.push(created);
          rows.push(this.project(created));
        }
      } else if (this.op === "update") {
        if (store.failUpdateOnce) {
          store.failUpdateOnce = false;
          throw new Error("transient last_used_at write error");
        }
        for (let i = 0; i < list.length; i += 1) {
          if (matches(list[i]!)) {
            list[i] = { ...list[i]!, ...this.patch };
            rows.push(this.project(list[i]!));
          }
        }
      }

      if (this.mode === "single") return { data: rows[0], error: null };
      if (this.mode === "maybeSingle") return { data: rows[0] ?? null, error: null };
      return { data: rows, error: null };
    }
  }

  return {
    from(table: string) {
      return new Query(table as keyof FakeStore & string);
    },
  } as unknown as Db;
}

function makeStore(): FakeStore {
  return {
    agent_principals: [
      {
        id: PRINCIPAL_A,
        matrix_account_id: "33333333-3333-4333-8333-333333333331",
        owner_user_id: OWNER_A,
        runtime: "computer",
        device_id: "DEV1",
        state: "active",
        created_at: "2026-12-13T00:00:00.000Z",
        revoked_at: null,
        revoked_reason: null,
      },
      {
        id: PRINCIPAL_REVOKED,
        matrix_account_id: "33333333-3333-4333-8333-333333333332",
        owner_user_id: OWNER_A,
        runtime: "computer",
        device_id: "DEV2",
        state: "revoked",
        created_at: "2026-12-13T00:00:00.000Z",
        revoked_at: "2026-12-13T01:00:00.000Z",
        revoked_reason: "offboarding",
      },
    ],
    agent_delivery_credentials: [],
    audit_events: [],
  };
}

describe("agentThreads.credentials (S6 G2)", () => {
  it("mints a bearer credential once, stores only SHA-256, never exposes hash on list, and authenticates until revoked", async () => {
    const store = makeStore();
    const db = makeFakeDb(store);
    const audits: AuditEventInput[] = [];

    const created = await createAgentDeliveryCredential(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A, label: "Workstation VM" },
      {
        audit: async (e) => {
          audits.push(e);
        },
      },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { credential, token } = created.data;
    expect(token.startsWith(DELIVERY_CREDENTIAL_PREFIX)).toBe(true);
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(credential).toEqual({
      id: expect.any(String),
      principalId: PRINCIPAL_A,
      label: "Workstation VM",
      createdAt: expect.any(String),
      lastUsedAt: null,
      revokedAt: null,
    });
    expect("secret_sha256" in credential).toBe(false);

    // Stored row holds SHA-256 only, never the raw token.
    expect(store.agent_delivery_credentials).toHaveLength(1);
    const stored = store.agent_delivery_credentials[0]!;
    expect(stored.secret_sha256).toBe(crypto.createHash("sha256").update(token).digest("hex"));
    expect(stored.secret_sha256).not.toBe(token);
    expect(JSON.stringify(audits)).not.toContain(token);
    expect(JSON.stringify(audits)).not.toContain(stored.secret_sha256);

    // List omits secret_sha256 and raw token.
    const listed = await listAgentDeliveryCredentials(db, {
      ownerUserId: OWNER_A,
      principalId: PRINCIPAL_A,
    });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.data).toEqual([credential]);
    expect(JSON.stringify(listed.data)).not.toContain(stored.secret_sha256);

    // Authenticate succeeds and updates last_used_at.
    const authOk = await authenticateDeliveryCredential(db, token, {
      now: () => new Date("2026-12-13T13:00:00.000Z"),
    });
    expect(authOk).toEqual({
      ok: true,
      data: {
        credentialId: credential.id,
        principalId: PRINCIPAL_A,
        ownerUserId: OWNER_A,
      },
    });
    expect(store.agent_delivery_credentials[0]!.last_used_at).toBe("2026-12-13T13:00:00.000Z");

    // Best-effort last_used_at failure does not block auth.
    store.failUpdateOnce = true;
    const authStillOk = await authenticateDeliveryCredential(db, token);
    expect(authStillOk).toEqual({
      ok: true,
      data: {
        credentialId: credential.id,
        principalId: PRINCIPAL_A,
        ownerUserId: OWNER_A,
      },
    });

    // Wrong / malformed tokens return null.
    expect(await authenticateDeliveryCredential(db, "wrong-prefix-token-0123456789")).toEqual({
      ok: true,
      data: null,
    });
    expect(await authenticateDeliveryCredential(db, `${DELIVERY_CREDENTIAL_PREFIX}nonexistent_token_012345`)).toEqual({
      ok: true,
      data: null,
    });

    // Revoke idempotently and verify token is rejected afterward.
    const revoked = await revokeAgentDeliveryCredential(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A, credentialId: credential.id },
      { now: () => new Date("2026-12-13T14:00:00.000Z") },
    );
    expect(revoked).toMatchObject({
      ok: true,
      data: { id: credential.id, revokedAt: "2026-12-13T14:00:00.000Z" },
    });

    const repeatRevoke = await revokeAgentDeliveryCredential(db, {
      ownerUserId: OWNER_A,
      principalId: PRINCIPAL_A,
      credentialId: credential.id,
    });
    expect(repeatRevoke).toEqual(revoked);

    expect(await authenticateDeliveryCredential(db, token)).toEqual({ ok: true, data: null });
  });

  it("enforces ownership, rejects revoked principals, and rejects auth when principal is revoked", async () => {
    const store = makeStore();
    const db = makeFakeDb(store);

    // Foreign owner cannot mint, list, or revoke.
    expect(
      await createAgentDeliveryCredential(db, { ownerUserId: OWNER_B, principalId: PRINCIPAL_A }),
    ).toMatchObject({ ok: false, kind: "not_found", code: "agent_principal_not_found" });
    expect(
      await listAgentDeliveryCredentials(db, { ownerUserId: OWNER_B, principalId: PRINCIPAL_A }),
    ).toMatchObject({ ok: false, kind: "not_found", code: "agent_principal_not_found" });

    // Revoked principal cannot receive new credentials.
    expect(
      await createAgentDeliveryCredential(db, {
        ownerUserId: OWNER_A,
        principalId: PRINCIPAL_REVOKED,
      }),
    ).toMatchObject({ ok: false, kind: "conflict", code: "agent_principal_inactive" });

    // Mint on active principal, then revoke the principal -> token stops authenticating.
    const created = await createAgentDeliveryCredential(db, {
      ownerUserId: OWNER_A,
      principalId: PRINCIPAL_A,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    store.agent_principals[0]!.state = "revoked";
    expect(await authenticateDeliveryCredential(db, created.data.token)).toEqual({
      ok: true,
      data: null,
    });
  });
});

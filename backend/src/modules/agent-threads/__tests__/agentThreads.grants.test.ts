import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditEventInput } from "../../../lib/audit";
import type { Db } from "../../../lib/db";
import {
  agentThreadsEnabled,
  createAgentThreadGrant,
  listAgentThreadGrants,
  revokeAgentThreadGrant,
  revokeGrantsForOwner,
  revokeGrantsForRoom,
} from "../agentThreads.service";
import {
  AGENT_GRANT_REVOKE_REASONS,
  type AgentDeliveryCredentialRow,
  type AgentPrincipalRow,
  type AgentThreadGrantRow,
} from "../agentThreads.types";

type Row = Record<string, unknown>;

interface FakeTables {
  agent_principals: AgentPrincipalRow[];
  agent_thread_grants: AgentThreadGrantRow[];
  agent_delivery_credentials: AgentDeliveryCredentialRow[];
  failNextOnTable?: { table: string; error: { code: string; message: string; details: null; hint: null } } | null;
}

function makeFakeDb(tables: FakeTables): Db {
  class FakeQuery {
    private op: "select" | "insert" | "update" = "select";
    private insertRows: Row[] = [];
    private updatePatch: Row = {};
    private predicates: Array<(row: Row) => boolean> = [];
    private orderBy: { col: string; ascending: boolean } | null = null;
    private mode: "many" | "single" | "maybeSingle" = "many";

    constructor(private readonly table: keyof FakeTables & string) {}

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
      this.updatePatch = patch;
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

    lte(col: string, val: string) {
      this.predicates.push((r) => typeof r[col] === "string" && (r[col] as string) <= val);
      return this;
    }

    is(col: string, val: null | boolean) {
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

    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) {
      return this.exec().then(onfulfilled, onrejected);
    }

    private async exec() {
      if (tables.failNextOnTable && tables.failNextOnTable.table === this.table) {
        const err = tables.failNextOnTable.error;
        tables.failNextOnTable = null;
        return { data: null, error: err, count: null, status: 500, statusText: "Error" };
      }

      const list = tables[this.table] as unknown as Row[];
      const matches = (row: Row) => this.predicates.every((fn) => fn(row));

      let resultRows: Row[] = [];
      if (this.op === "select") {
        resultRows = list.filter(matches).map((r) => ({ ...r }));
        if (this.orderBy) {
          const { col, ascending } = this.orderBy;
          resultRows.sort((a, b) => {
            const av = String(a[col] ?? "");
            const bv = String(b[col] ?? "");
            return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
      } else if (this.op === "insert") {
        for (const row of this.insertRows) {
          if (this.table === "agent_thread_grants") {
            const dup = (tables.agent_thread_grants as AgentThreadGrantRow[]).some(
              (existing) =>
                existing.principal_id === row.principal_id &&
                existing.room_id === row.room_id &&
                (existing.state === "pending" || existing.state === "active"),
            );
            if (dup) {
              return {
                data: null,
                error: { code: "23505", message: "duplicate key value violates unique constraint", details: null, hint: null },
                count: null,
                status: 409,
                statusText: "Conflict",
              };
            }
          }
          const created: Row = {
            id: crypto.randomUUID(),
            created_at: new Date().toISOString(),
            activated_at: null,
            revoked_at: null,
            revoke_reason: null,
            ...row,
          };
          list.push(created);
          resultRows.push({ ...created });
        }
      } else if (this.op === "update") {
        for (let i = 0; i < list.length; i++) {
          if (matches(list[i])) {
            list[i] = { ...list[i], ...this.updatePatch };
            resultRows.push({ ...list[i] });
          }
        }
      }

      if (this.mode === "single") {
        if (resultRows.length !== 1) {
          return { data: null, error: { code: "PGRST116", message: "Expected 1 row", details: null, hint: null }, count: null, status: 406, statusText: "Not Acceptable" };
        }
        return { data: resultRows[0], error: null, count: 1, status: 200, statusText: "OK" };
      }
      if (this.mode === "maybeSingle") {
        if (resultRows.length > 1) {
          return { data: null, error: { code: "PGRST116", message: "Multiple rows", details: null, hint: null }, count: null, status: 406, statusText: "Not Acceptable" };
        }
        return { data: resultRows[0] ?? null, error: null, count: resultRows.length, status: 200, statusText: "OK" };
      }
      return { data: resultRows, error: null, count: resultRows.length, status: 200, statusText: "OK" };
    }
  }

  return {
    from(table: string) {
      return new FakeQuery(table as keyof FakeTables & string);
    },
  } as unknown as Db;
}

const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";
const PRINCIPAL_A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const PRINCIPAL_A2_REVOKED = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const PRINCIPAL_B1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const ROOM_1 = "!room1:home-a.test";
const ROOM_2 = "!room2:home-a.test";
const MATRIX_A = "@pabcdefghijklmnopqrst:home-a.test";

const activeAccountA = async () => ({
  ok: true as const,
  data: { enabled: true as const, state: "active" as const, user_id: MATRIX_A },
});

function seedTables(): FakeTables {
  return {
    agent_principals: [
      {
        id: PRINCIPAL_A1,
        matrix_account_id: "33333333-3333-4333-8333-333333333331",
        owner_user_id: OWNER_A,
        runtime: "private-agent",
        device_id: "AGENTDEV1",
        state: "active",
        created_at: "2026-12-13T00:00:00.000Z",
        revoked_at: null,
        revoked_reason: null,
      },
      {
        id: PRINCIPAL_A2_REVOKED,
        matrix_account_id: "33333333-3333-4333-8333-333333333332",
        owner_user_id: OWNER_A,
        runtime: "computer",
        device_id: null,
        state: "revoked",
        created_at: "2026-12-12T00:00:00.000Z",
        revoked_at: "2026-12-12T12:00:00.000Z",
        revoked_reason: "owner",
      },
      {
        id: PRINCIPAL_B1,
        matrix_account_id: "33333333-3333-4333-8333-333333333333",
        owner_user_id: OWNER_B,
        runtime: "private-agent",
        device_id: "AGENTDEV2",
        state: "active",
        created_at: "2026-12-13T00:00:00.000Z",
        revoked_at: null,
        revoked_reason: null,
      },
    ],
    agent_thread_grants: [],
    agent_delivery_credentials: [
      {
        id: "44444444-4444-4444-8444-444444444441",
        principal_id: PRINCIPAL_A1,
        secret_sha256: "a".repeat(64),
        label: "Laptop",
        created_at: "2026-12-13T00:00:00.000Z",
        last_used_at: null,
        revoked_at: null,
      },
      {
        id: "44444444-4444-4444-8444-444444444442",
        principal_id: PRINCIPAL_B1,
        secret_sha256: "b".repeat(64),
        label: "Other Laptop",
        created_at: "2026-12-13T00:00:00.000Z",
        last_used_at: null,
        revoked_at: null,
      },
    ],
  };
}

describe("agentThreadsEnabled", () => {
  it("requires both CHAT_AGENTS_ENABLED=true and MATRIX_IDENTITY_ENABLED=true", () => {
    expect(agentThreadsEnabled({})).toBe(false);
    expect(agentThreadsEnabled({ CHAT_AGENTS_ENABLED: "true" })).toBe(false);
    expect(agentThreadsEnabled({ MATRIX_IDENTITY_ENABLED: "true" })).toBe(false);
    expect(agentThreadsEnabled({ CHAT_AGENTS_ENABLED: "false", MATRIX_IDENTITY_ENABLED: "true" })).toBe(false);
    expect(agentThreadsEnabled({ CHAT_AGENTS_ENABLED: "true", MATRIX_IDENTITY_ENABLED: "false" })).toBe(false);
    expect(agentThreadsEnabled({ CHAT_AGENTS_ENABLED: "true", MATRIX_IDENTITY_ENABLED: "true" })).toBe(true);
  });
});

describe("createAgentThreadGrant", () => {
  let tables: FakeTables;
  let db: Db;
  let audits: AuditEventInput[];
  const now = new Date("2026-12-13T10:00:00.000Z");

  beforeEach(() => {
    tables = seedTables();
    db = makeFakeDb(tables);
    audits = [];
  });

  it("mints a pending grant with defaults and writes an audit row when owner is a joined room member", async () => {
    const result = await createAgentThreadGrant(
      db,
      {
        ownerUserId: OWNER_A,
        principalId: PRINCIPAL_A1,
        roomId: ROOM_1,
        label: "  Team room  ",
      },
      {
        now: () => now,
        getOwnerAccount: activeAccountA,
        checkRoomMembership: async ({ roomId, matrixUserId }) => {
          expect(roomId).toBe(ROOM_1);
          expect(matrixUserId).toBe(MATRIX_A);
          return { ok: true, joined: true };
        },
        audit: async (event) => {
          audits.push(event);
        },
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({
      principal_id: PRINCIPAL_A1,
      owner_user_id: OWNER_A,
      room_id: ROOM_1,
      label: "Team room",
      kinds: ["document", "image", "video", "audio", "interactive_code", "external"],
      max_per_hour: 10,
      max_per_day: 40,
      standing: false,
      state: "pending",
      revoke_reason: null,
      expires_at: "2027-03-13T10:00:00.000Z",
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      userId: OWNER_A,
      action: "agent.grant.created",
      surface: "agent-threads",
      detail: {
        grantId: result.data.id,
        principalId: PRINCIPAL_A1,
        roomId: ROOM_1,
        maxPerHour: 10,
        maxPerDay: 40,
        standing: false,
      },
    });
    // Privacy: label is not copied into audit detail.
    expect(JSON.stringify(audits[0])).not.toContain("Team room");
  });

  it("refuses minting when the owner is not a joined member of the room", async () => {
    const result = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Team room" },
      {
        getOwnerAccount: activeAccountA,
        checkRoomMembership: async () => ({ ok: true, joined: false }),
        audit: async (event) => {
          audits.push(event);
        },
      },
    );

    expect(result).toMatchObject({ ok: false, kind: "forbidden", code: "room_membership_required" });
    expect(tables.agent_thread_grants).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it("refuses minting for another person's agent principal without leaking existence", async () => {
    let checkedMembership = false;
    const result = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_B1, roomId: ROOM_1, label: "Foreign" },
      {
        getOwnerAccount: activeAccountA,
        checkRoomMembership: async () => {
          checkedMembership = true;
          return { ok: true, joined: true };
        },
      },
    );

    expect(result).toMatchObject({ ok: false, kind: "not_found", code: "agent_principal_not_found" });
    expect(checkedMembership).toBe(false);
    expect(tables.agent_thread_grants).toHaveLength(0);
  });

  it("refuses minting for a revoked/inactive principal", async () => {
    const result = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A2_REVOKED, roomId: ROOM_1, label: "Revoked" },
      {
        getOwnerAccount: activeAccountA,
        checkRoomMembership: async () => ({ ok: true, joined: true }),
      },
    );

    expect(result).toMatchObject({ ok: false, kind: "conflict", code: "agent_principal_inactive" });
    expect(tables.agent_thread_grants).toHaveLength(0);
  });

  it("refuses minting when the owner has no active person Matrix account", async () => {
    const result = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Team room" },
      {
        getOwnerAccount: async () => ({
          ok: true,
          data: { enabled: true, state: "none", user_id: null },
        }),
        checkRoomMembership: async () => ({ ok: true, joined: true }),
      },
    );

    expect(result).toMatchObject({ ok: false, kind: "forbidden", code: "chat_account_not_active" });
  });

  it("validates roomId, label, kinds, limits, standing, and expiresInDays", async () => {
    const deps = {
      getOwnerAccount: activeAccountA,
      checkRoomMembership: async () => ({ ok: true as const, joined: true }),
    };

    const v12RoomId = `!${"A0_b-1".repeat(7)}x`;
    const v12Res = await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: v12RoomId, label: "Room v12" }, deps);
    expect(v12Res).toMatchObject({ ok: true, data: { room_id: v12RoomId } });

    const badRoomIds = ["", "room1:home-a.test", "!room1", "!:home-a.test", "!room 1:home-a.test", "@user:home-a.test"];
    for (const roomId of badRoomIds) {
      const res = await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId, label: "Room" }, deps);
      expect(res, `roomId=${roomId}`).toMatchObject({ ok: false, kind: "validation", code: "invalid_room_id" });
    }

    const badLabels = ["", "   ", "a".repeat(121), "line1\nline2", "tab\there", "null\0byte", 42];
    for (const label of badLabels) {
      const res = await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label }, deps);
      expect(res).toMatchObject({ ok: false, kind: "validation", code: "invalid_label" });
    }

    const badKinds = [[], ["unknown"], "document", [123]];
    for (const kinds of badKinds) {
      const res = await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Room", kinds }, deps);
      expect(res).toMatchObject({ ok: false, kind: "validation", code: "invalid_kinds" });
    }

    expect(await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Room", maxPerHour: 0 }, deps))
      .toMatchObject({ ok: false, kind: "validation", code: "invalid_max_per_hour" });
    expect(await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Room", maxPerHour: 101 }, deps))
      .toMatchObject({ ok: false, kind: "validation", code: "invalid_max_per_hour" });
    expect(await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Room", maxPerHour: 1.5 }, deps))
      .toMatchObject({ ok: false, kind: "validation", code: "invalid_max_per_hour" });

    expect(await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Room", maxPerDay: 0 }, deps))
      .toMatchObject({ ok: false, kind: "validation", code: "invalid_max_per_day" });
    expect(await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Room", maxPerDay: 501 }, deps))
      .toMatchObject({ ok: false, kind: "validation", code: "invalid_max_per_day" });
    expect(await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Room", maxPerHour: 20, maxPerDay: 10 }, deps))
      .toMatchObject({ ok: false, kind: "validation", code: "invalid_rate_limits" });

    expect(await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Room", standing: "true" }, deps))
      .toMatchObject({ ok: false, kind: "validation", code: "invalid_standing" });
    expect(await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Room", expiresInDays: 0 }, deps))
      .toMatchObject({ ok: false, kind: "validation", code: "invalid_expires_in_days" });
    expect(await createAgentThreadGrant(db, { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Room", expiresInDays: 366 }, deps))
      .toMatchObject({ ok: false, kind: "validation", code: "invalid_expires_in_days" });

    // Deduped valid subset and custom bounds succeed.
    const valid = await createAgentThreadGrant(
      db,
      {
        ownerUserId: OWNER_A,
        principalId: PRINCIPAL_A1,
        roomId: ROOM_1,
        label: "Briefings",
        kinds: ["document", "external", "document"],
        maxPerHour: 25,
        maxPerDay: 100,
        standing: true,
        expiresInDays: 30,
      },
      { ...deps, now: () => now, audit: async () => undefined },
    );
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    expect(valid.data.kinds).toEqual(["document", "external"]);
    expect(valid.data.max_per_hour).toBe(25);
    expect(valid.data.max_per_day).toBe(100);
    expect(valid.data.standing).toBe(true);
    expect(valid.data.expires_at).toBe("2027-01-12T10:00:00.000Z");
  });

  it("rejects duplicate live grants and allows re-granting after expiration", async () => {
    const deps = {
      now: () => now,
      getOwnerAccount: activeAccountA,
      checkRoomMembership: async () => ({ ok: true as const, joined: true }),
      audit: async (event: AuditEventInput) => {
        audits.push(event);
      },
    };
    const first = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Team", expiresInDays: 1 },
      deps,
    );
    expect(first.ok).toBe(true);

    const dup = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Team" },
      deps,
    );
    expect(dup).toMatchObject({ ok: false, kind: "conflict", code: "agent_grant_exists" });

    // Advance past expiration and re-mint: stale grant lazily expires cleanly.
    const later = new Date("2026-12-15T10:00:00.000Z");
    const renewed = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Team Renewed" },
      { ...deps, now: () => later },
    );
    expect(renewed.ok).toBe(true);
    expect(tables.agent_thread_grants.filter((g) => g.revoke_reason === "expired")).toHaveLength(1);
    expect(audits.some((a) => a.action === "agent.grant.revoked" && a.detail?.reason === "expired")).toBe(true);
  });
});

describe("default homeserver membership check", () => {
  let server: http.Server;
  let base = "";
  let mode: "joined" | "not_joined" | "missing_room" | "error_500" = "joined";
  const ADMIN_TOKEN = "syt_admin_secret_token";
  const LEAK = "sensitive-homeserver-internal-error-detail";
  const keys = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const PRIVATE_PEM = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ errcode: "M_UNKNOWN_TOKEN", error: LEAK }));
        return;
      }
      if (mode === "error_500") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ errcode: "M_UNKNOWN", error: LEAK }));
        return;
      }
      if (mode === "missing_room") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ errcode: "M_NOT_FOUND", error: "Room not found" }));
        return;
      }
      const members = mode === "joined" ? [MATRIX_A, "@other:home-a.test"] : ["@other:home-a.test"];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ members, total: members.length }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function stubBridgeEnv() {
    vi.stubEnv("MATRIX_IDENTITY_ENABLED", "true");
    vi.stubEnv("MATRIX_SERVER_NAME", "home-a.test");
    vi.stubEnv("MATRIX_HOMESERVER_URL", base);
    vi.stubEnv("MATRIX_HOMESERVER_PUBLIC_URL", "https://matrix.example.test");
    vi.stubEnv("MATRIX_REGISTRATION_SHARED_SECRET", "registration-shared-secret-0123456789abcdef");
    vi.stubEnv("MATRIX_ADMIN_ACCESS_TOKEN", ADMIN_TOKEN);
    vi.stubEnv("MATRIX_LOGIN_JWT_PRIVATE_KEY", PRIVATE_PEM);
    vi.stubEnv("MATRIX_LOGIN_JWT_ISSUER", "chat-identity/home-a");
    vi.stubEnv("MATRIX_REAUTH_ENCRYPTION_SECRET", "reauth-encryption-secret-0123456789abcdef");
  }

  it("queries the homeserver admin room members endpoint and handles joined, not-joined, 404, and 500 safely", async () => {
    stubBridgeEnv();
    const tables = seedTables();
    const db = makeFakeDb(tables);

    mode = "joined";
    const okRes = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_1, label: "Live" },
      { getOwnerAccount: activeAccountA, audit: async () => undefined },
    );
    expect(okRes.ok).toBe(true);

    mode = "not_joined";
    const notJoined = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_2, label: "Not joined" },
      { getOwnerAccount: activeAccountA, audit: async () => undefined },
    );
    expect(notJoined).toMatchObject({ ok: false, kind: "forbidden", code: "room_membership_required" });

    mode = "missing_room";
    const missing = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_2, label: "Missing" },
      { getOwnerAccount: activeAccountA, audit: async () => undefined },
    );
    expect(missing).toMatchObject({ ok: false, kind: "forbidden", code: "room_membership_required" });

    mode = "error_500";
    const failed = await createAgentThreadGrant(
      db,
      { ownerUserId: OWNER_A, principalId: PRINCIPAL_A1, roomId: ROOM_2, label: "Err" },
      { getOwnerAccount: activeAccountA, audit: async () => undefined },
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok && failed.kind === "error") {
      expect(String((failed.error as Error).message)).not.toContain(LEAK);
    } else {
      throw new Error("expected internal error failure");
    }
  });
});

describe("listAgentThreadGrants", () => {
  it("scopes strictly to owner, filters by room/revoked, and lazily expires overdue grants", async () => {
    const tables = seedTables();
    tables.agent_thread_grants.push(
      {
        id: "55555555-5555-4555-8555-555555555551",
        principal_id: PRINCIPAL_A1,
        owner_user_id: OWNER_A,
        room_id: ROOM_1,
        label: "Active",
        kinds: ["document"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "active",
        revoke_reason: null,
        created_at: "2026-12-13T01:00:00.000Z",
        activated_at: "2026-12-13T01:05:00.000Z",
        revoked_at: null,
      },
      {
        id: "55555555-5555-4555-8555-555555555552",
        principal_id: PRINCIPAL_A1,
        owner_user_id: OWNER_A,
        room_id: ROOM_2,
        label: "Expired",
        kinds: ["external"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2026-12-13T09:00:00.000Z",
        state: "pending",
        revoke_reason: null,
        created_at: "2026-12-13T02:00:00.000Z",
        activated_at: null,
        revoked_at: null,
      },
      {
        id: "55555555-5555-4555-8555-555555555553",
        principal_id: PRINCIPAL_B1,
        owner_user_id: OWNER_B,
        room_id: ROOM_1,
        label: "Foreign",
        kinds: ["document"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "active",
        revoke_reason: null,
        created_at: "2026-12-13T03:00:00.000Z",
        activated_at: null,
        revoked_at: null,
      },
    );

    const db = makeFakeDb(tables);
    const audits: AuditEventInput[] = [];
    const activeOnly = await listAgentThreadGrants(
      db,
      { ownerUserId: OWNER_A },
      { now: () => new Date("2026-12-13T10:00:00.000Z"), audit: async (e) => { audits.push(e); } },
    );

    expect(activeOnly.ok).toBe(true);
    if (!activeOnly.ok) return;
    expect(activeOnly.data.map((g) => g.id)).toEqual(["55555555-5555-4555-8555-555555555551"]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "agent.grant.revoked",
      detail: { grantId: "55555555-5555-4555-8555-555555555552", reason: "expired" },
    });

    const withRevoked = await listAgentThreadGrants(
      db,
      { ownerUserId: OWNER_A, includeRevoked: true },
      { now: () => new Date("2026-12-13T10:00:00.000Z"), audit: async () => undefined },
    );
    expect(withRevoked.ok).toBe(true);
    if (!withRevoked.ok) return;
    expect(withRevoked.data).toHaveLength(2);
    expect(withRevoked.data.every((g) => g.owner_user_id === OWNER_A)).toBe(true);
  });
});

describe("revokeAgentThreadGrant", () => {
  it.each(AGENT_GRANT_REVOKE_REASONS)("supports revoke reason %s and records audit event", async (reason) => {
    const tables = seedTables();
    const grantId = "66666666-6666-4666-8666-666666666661";
    tables.agent_thread_grants.push({
      id: grantId,
      principal_id: PRINCIPAL_A1,
      owner_user_id: OWNER_A,
      room_id: ROOM_1,
      label: "Team",
      kinds: ["document"],
      max_per_hour: 10,
      max_per_day: 40,
      standing: false,
      expires_at: "2027-01-01T00:00:00.000Z",
      state: "active",
      revoke_reason: null,
      created_at: "2026-12-13T00:00:00.000Z",
      activated_at: "2026-12-13T00:01:00.000Z",
      revoked_at: null,
    });
    const db = makeFakeDb(tables);
    const audits: AuditEventInput[] = [];
    const now = new Date("2026-12-13T12:00:00.000Z");

    const res = await revokeAgentThreadGrant(
      db,
      { grantId, actorUserId: reason === "owner" ? OWNER_A : undefined, reason },
      { now: () => now, audit: async (e) => { audits.push(e); } },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({
      id: grantId,
      state: "revoked",
      revoke_reason: reason,
      revoked_at: now.toISOString(),
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "agent.grant.revoked",
      detail: { grantId, principalId: PRINCIPAL_A1, roomId: ROOM_1, reason },
    });

    // Idempotent second revocation does not overwrite reason or emit duplicate audit.
    const repeat = await revokeAgentThreadGrant(
      db,
      { grantId, actorUserId: OWNER_A, reason: "owner" },
      { now: () => new Date("2026-12-13T13:00:00.000Z"), audit: async (e) => { audits.push(e); } },
    );
    expect(repeat.ok).toBe(true);
    if (!repeat.ok) return;
    expect(repeat.data.revoke_reason).toBe(reason);
    expect(audits).toHaveLength(1);
  });

  it("hides foreign grant existence as not_found when reason is owner", async () => {
    const tables = seedTables();
    const foreignGrant = "66666666-6666-4666-8666-666666666662";
    tables.agent_thread_grants.push({
      id: foreignGrant,
      principal_id: PRINCIPAL_B1,
      owner_user_id: OWNER_B,
      room_id: ROOM_1,
      label: "Foreign",
      kinds: ["document"],
      max_per_hour: 10,
      max_per_day: 40,
      standing: false,
      expires_at: "2027-01-01T00:00:00.000Z",
      state: "active",
      revoke_reason: null,
      created_at: "2026-12-13T00:00:00.000Z",
      activated_at: null,
      revoked_at: null,
    });
    const db = makeFakeDb(tables);

    const res = await revokeAgentThreadGrant(db, {
      grantId: foreignGrant,
      actorUserId: OWNER_A,
      reason: "owner",
    });
    expect(res).toMatchObject({ ok: false, kind: "not_found", code: "agent_grant_not_found" });
    expect(tables.agent_thread_grants[0].state).toBe("active");
  });
});

describe("offboarding and room cleanup hooks", () => {
  it("revokeGrantsForOwner revokes grants, deactivates principals, revokes credentials, and records audits", async () => {
    const tables = seedTables();
    tables.agent_thread_grants.push(
      {
        id: "77777777-7777-4777-8777-777777777771",
        principal_id: PRINCIPAL_A1,
        owner_user_id: OWNER_A,
        room_id: ROOM_1,
        label: "Room 1",
        kinds: ["document"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "active",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: "2026-12-13T00:05:00.000Z",
        revoked_at: null,
      },
      {
        id: "77777777-7777-4777-8777-777777777772",
        principal_id: PRINCIPAL_A1,
        owner_user_id: OWNER_A,
        room_id: ROOM_2,
        label: "Room 2",
        kinds: ["external"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "pending",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: null,
        revoked_at: null,
      },
      {
        id: "77777777-7777-4777-8777-777777777773",
        principal_id: PRINCIPAL_B1,
        owner_user_id: OWNER_B,
        room_id: ROOM_1,
        label: "Other Owner",
        kinds: ["document"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "active",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: null,
        revoked_at: null,
      },
    );
    const db = makeFakeDb(tables);
    const audits: AuditEventInput[] = [];
    const now = new Date("2026-12-13T15:00:00.000Z");

    const res = await revokeGrantsForOwner(
      db,
      { ownerUserId: OWNER_A, orgId: "org-123", reason: "offboarding" },
      { now: () => now, audit: async (e) => { audits.push(e); } },
    );

    expect(res).toEqual({
      ok: true,
      data: { revokedGrants: 2, deactivatedPrincipals: 1 },
    });
    expect(tables.agent_thread_grants[0]).toMatchObject({ state: "revoked", revoke_reason: "offboarding" });
    expect(tables.agent_thread_grants[1]).toMatchObject({ state: "revoked", revoke_reason: "offboarding" });
    expect(tables.agent_thread_grants[2]).toMatchObject({ state: "active", revoke_reason: null });

    expect(tables.agent_principals.find((p) => p.id === PRINCIPAL_A1)).toMatchObject({
      state: "revoked",
      revoked_at: now.toISOString(),
      revoked_reason: "offboarding",
    });
    expect(tables.agent_principals.find((p) => p.id === PRINCIPAL_B1)).toMatchObject({ state: "active" });

    expect(tables.agent_delivery_credentials[0].revoked_at).toBe(now.toISOString());
    expect(tables.agent_delivery_credentials[1].revoked_at).toBeNull();

    expect(audits.filter((a) => a.action === "agent.grant.revoked")).toHaveLength(2);
    expect(audits.filter((a) => a.action === "agent.principal.revoked")).toHaveLength(1);
  });

  it("revokeGrantsForRoom revokes all live grants for that room only", async () => {
    const tables = seedTables();
    tables.agent_thread_grants.push(
      {
        id: "88888888-8888-4888-8888-888888888881",
        principal_id: PRINCIPAL_A1,
        owner_user_id: OWNER_A,
        room_id: ROOM_1,
        label: "A in R1",
        kinds: ["document"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "active",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: null,
        revoked_at: null,
      },
      {
        id: "88888888-8888-4888-8888-888888888882",
        principal_id: PRINCIPAL_B1,
        owner_user_id: OWNER_B,
        room_id: ROOM_1,
        label: "B in R1",
        kinds: ["external"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "pending",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: null,
        revoked_at: null,
      },
      {
        id: "88888888-8888-4888-8888-888888888883",
        principal_id: PRINCIPAL_A1,
        owner_user_id: OWNER_A,
        room_id: ROOM_2,
        label: "A in R2",
        kinds: ["document"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "active",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: null,
        revoked_at: null,
      },
    );
    const db = makeFakeDb(tables);
    const audits: AuditEventInput[] = [];

    const res = await revokeGrantsForRoom(
      db,
      { roomId: ROOM_1 },
      { audit: async (e) => { audits.push(e); } },
    );

    expect(res).toEqual({ ok: true, data: { revokedGrants: 2 } });
    expect(tables.agent_thread_grants[0]).toMatchObject({ state: "revoked", revoke_reason: "removed" });
    expect(tables.agent_thread_grants[1]).toMatchObject({ state: "revoked", revoke_reason: "removed" });
    expect(tables.agent_thread_grants[2]).toMatchObject({ state: "active", revoke_reason: null });
    expect(audits).toHaveLength(2);
  });
});

describe("schema privacy invariants", () => {
  it("keeps agent_deliveries free of title, url, and content columns in both migration and schema.sql", () => {
    const repoRoot = path.resolve(__dirname, "../../../../..");
    const migration = fs.readFileSync(
      path.join(repoRoot, "backend/migrations/20261213_01_agent_threads.sql"),
      "utf8",
    );
    const schema = fs.readFileSync(path.join(repoRoot, "backend/schema.sql"), "utf8");

    for (const sql of [migration, schema]) {
      const deliveriesMatch = sql.match(/create table if not exists public\.agent_deliveries\s*\(([\s\S]*?)\);/);
      expect(deliveriesMatch).not.toBeNull();
      const body = deliveriesMatch![1];
      expect(body).not.toMatch(/\btitle\b/);
      expect(body).not.toMatch(/\burl\b/);
      expect(body).not.toMatch(/\bcontent\b/);
      expect(body).toMatch(/\burl_host\b/);
      expect(body).toMatch(/\burl_sha256\b/);

      const credsMatch = sql.match(/create table if not exists public\.agent_delivery_credentials\s*\(([\s\S]*?)\);/);
      expect(credsMatch).not.toBeNull();
      expect(credsMatch![1]).toMatch(/\bsecret_sha256\b/);
      expect(credsMatch![1]).not.toMatch(/\bsecret\b/);
    }
  });
});

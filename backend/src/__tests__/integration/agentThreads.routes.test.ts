import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Db } from "../../lib/db";
import type {
  AgentPrincipalRow,
  AgentThreadGrantRow,
} from "../../modules/agent-threads/agentThreads.types";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  db: undefined as Db | undefined,
  matrixAccountState: "active" as "active" | "none",
  matrixUserByOwner: new Map<string, string>(),
}));

vi.mock("../../lib/db", () => ({
  createDb: () => state.db,
}));

vi.mock("../../modules/matrix-identity/matrixIdentity.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/matrix-identity/matrixIdentity.service")>();
  return {
    ...actual,
    getMatrixAccount: async (_db: unknown, args: { userId: string }) => {
      if (state.matrixAccountState === "none") {
        return {
          ok: true,
          data: {
            enabled: true,
            server_name: "home-a.test",
            homeserver_base_url: "https://matrix.example.test",
            user_id: null,
            state: "none",
          },
        };
      }
      return {
        ok: true,
        data: {
          enabled: true,
          server_name: "home-a.test",
          homeserver_base_url: "https://matrix.example.test",
          user_id: state.matrixUserByOwner.get(args.userId) ?? null,
          state: state.matrixUserByOwner.has(args.userId) ? "active" : "none",
        },
      };
    },
  };
});

vi.mock("../../middleware/auth", () => ({
  requireAuth: (
    req: { get(name: string): string | undefined },
    res: { locals: Record<string, unknown>; status(code: number): { json(body: unknown): void } },
    next: () => void,
  ) => {
    const user = req.get("x-test-user");
    if (!user) return void res.status(401).json({ detail: "Invalid or expired session" });
    res.locals.userId = user;
    res.locals.userEmail = `${user}@test.local`;
    next();
  },
  requireMfaIfEnrolled: (
    req: { get(name: string): string | undefined },
    res: { status(code: number): { json(body: unknown): void } },
    next: () => void,
  ) => {
    if (req.get("x-test-mfa") === "required") {
      return void res.status(403).json({
        code: "mfa_verification_required",
        detail: "MFA verification required",
      });
    }
    next();
  },
}));

import { app } from "../../app";

interface Store {
  agent_principals: AgentPrincipalRow[];
  agent_thread_grants: AgentThreadGrantRow[];
  audit_events: Row[];
  failTable: string | null;
}

const SECRET_DB_LEAK = "internal: db password hunter2";
const SECRET_HS_LEAK = "homeserver: secret internal trace";

function makeInMemoryDb(store: Store): Db {
  class Query {
    private op: "select" | "insert" | "update" = "select";
    private insertRows: Row[] = [];
    private updatePatch: Row = {};
    private predicates: Array<(r: Row) => boolean> = [];
    private orderBy: { col: string; ascending: boolean } | null = null;
    private mode: "many" | "single" | "maybeSingle" = "many";

    constructor(private readonly table: "agent_principals" | "agent_thread_grants" | "audit_events") {}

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
      if (store.failTable === this.table) {
        return {
          data: null,
          error: { code: "XX000", message: SECRET_DB_LEAK, details: null, hint: null },
          count: null,
          status: 500,
          statusText: "Error",
        };
      }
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
      } else if (this.op === "insert") {
        for (const r of this.insertRows) {
          if (this.table === "agent_thread_grants") {
            const dup = store.agent_thread_grants.some(
              (g) =>
                g.principal_id === r.principal_id &&
                g.room_id === r.room_id &&
                (g.state === "pending" || g.state === "active"),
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
            created_at: new Date().toISOString(),
            activated_at: null,
            revoked_at: null,
            revoke_reason: null,
            ...r,
          };
          list.push(created);
          rows.push({ ...created });
        }
      } else if (this.op === "update") {
        for (let i = 0; i < list.length; i++) {
          if (matches(list[i])) {
            list[i] = { ...list[i], ...this.updatePatch };
            rows.push({ ...list[i] });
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
      return new Query(table as "agent_principals" | "agent_thread_grants" | "audit_events");
    },
  } as unknown as Db;
}

const ADMIN_TOKEN = "syt_admin_service_account_token";
const keys = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const PRIVATE_PEM = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();

const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";
const PRINCIPAL_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const PRINCIPAL_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const MATRIX_A = "@pabcdefghijklmnopqrst:home-a.test";
const MATRIX_B = "@pbcdefghijklmnopqrstuv:home-a.test";
const ROOM_1 = "!room1:home-a.test";
const ROOM_2 = "!room2:home-a.test";

let server: http.Server;
let base = "";
let roomMembers = new Map<string, string[]>();
let homeserverFailing = false;
let store: Store;
let logged: string[];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (homeserverFailing) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ errcode: "M_UNKNOWN", error: SECRET_HS_LEAK }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ errcode: "M_UNKNOWN_TOKEN", error: SECRET_HS_LEAK }));
      return;
    }
    const match = /^\/_synapse\/admin\/v1\/rooms\/([^/]+)\/members$/.exec(req.url ?? "");
    if (!match) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ errcode: "M_NOT_FOUND", error: "not found" }));
      return;
    }
    const roomId = decodeURIComponent(match[1]);
    const members = roomMembers.get(roomId);
    if (!members) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ errcode: "M_NOT_FOUND", error: "Room not found" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ members, total: members.length }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function enableAll() {
  vi.stubEnv("CHAT_AGENTS_ENABLED", "true");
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

beforeEach(() => {
  store = {
    agent_principals: [
      {
        id: PRINCIPAL_A,
        matrix_account_id: "33333333-3333-4333-8333-333333333331",
        owner_user_id: OWNER_A,
        runtime: "private-agent",
        device_id: "DEV1",
        state: "active",
        created_at: "2026-12-13T00:00:00.000Z",
        revoked_at: null,
        revoked_reason: null,
      },
      {
        id: PRINCIPAL_B,
        matrix_account_id: "33333333-3333-4333-8333-333333333332",
        owner_user_id: OWNER_B,
        runtime: "private-agent",
        device_id: "DEV2",
        state: "active",
        created_at: "2026-12-13T00:00:00.000Z",
        revoked_at: null,
        revoked_reason: null,
      },
    ],
    agent_thread_grants: [],
    audit_events: [],
    failTable: null,
  };
  state.db = makeInMemoryDb(store);
  state.matrixAccountState = "active";
  state.matrixUserByOwner = new Map([
    [OWNER_A, MATRIX_A],
    [OWNER_B, MATRIX_B],
  ]);
  roomMembers = new Map([
    [ROOM_1, [MATRIX_A, MATRIX_B]],
    [ROOM_2, [MATRIX_B]],
  ]);
  homeserverFailing = false;
  logged = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(
        args
          .map((a) => (typeof a === "string" ? a : JSON.stringify(a, Object.getOwnPropertyNames(a ?? {}))))
          .join(" "),
      );
    });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("/agent-threads HTTP routes", () => {
  it("returns 404 when feature flags are OFF", async () => {
    const getOff = await request(app).get("/agent-threads/grants").set("x-test-user", OWNER_A);
    expect(getOff.status).toBe(404);
    expect(getOff.body.code).toBe("agent_threads_unavailable");

    vi.stubEnv("CHAT_AGENTS_ENABLED", "true");
    vi.stubEnv("MATRIX_IDENTITY_ENABLED", "false");
    const postHalf = await request(app)
      .post("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .send({ principalId: PRINCIPAL_A, roomId: ROOM_1, label: "Room" });
    expect(postHalf.status).toBe(404);

    vi.stubEnv("CHAT_AGENTS_ENABLED", "false");
    vi.stubEnv("MATRIX_IDENTITY_ENABLED", "true");
    const delHalf = await request(app)
      .delete(`/agent-threads/grants/${crypto.randomUUID()}`)
      .set("x-test-user", OWNER_A);
    expect(delHalf.status).toBe(404);
  });

  it("returns 401 when unauthenticated and 403 when MFA is unsatisfied", async () => {
    enableAll();
    expect((await request(app).get("/agent-threads/grants")).status).toBe(401);
    expect((await request(app).post("/agent-threads/grants").send({})).status).toBe(401);
    expect((await request(app).delete(`/agent-threads/grants/${crypto.randomUUID()}`)).status).toBe(401);

    const mfaRes = await request(app)
      .get("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .set("x-test-mfa", "required");
    expect(mfaRes.status).toBe(403);
  });

  it("mints, lists, and revokes grants for the authenticated owner", async () => {
    enableAll();

    const createRes = await request(app)
      .post("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .send({
        principalId: PRINCIPAL_A,
        roomId: ROOM_1,
        label: "Team room",
        kinds: ["document", "external"],
        maxPerHour: 5,
        maxPerDay: 20,
        standing: true,
        expiresInDays: 30,
      });

    expect(createRes.status).toBe(201);
    expect(createRes.headers["cache-control"]).toBe("no-store");
    expect(createRes.body.grant).toMatchObject({
      principal_id: PRINCIPAL_A,
      owner_user_id: OWNER_A,
      room_id: ROOM_1,
      label: "Team room",
      kinds: ["document", "external"],
      max_per_hour: 5,
      max_per_day: 20,
      standing: true,
      state: "pending",
    });

    const grantId = createRes.body.grant.id as string;

    // Duplicate live grant is rejected as 409.
    const dupRes = await request(app)
      .post("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .send({ principalId: PRINCIPAL_A, roomId: ROOM_1, label: "Team room" });
    expect(dupRes.status).toBe(409);

    // Caller A sees the grant; Caller B does not.
    const listA = await request(app).get("/agent-threads/grants").set("x-test-user", OWNER_A);
    expect(listA.status).toBe(200);
    expect(listA.body.grants).toHaveLength(1);
    expect(listA.body.grants[0].id).toBe(grantId);

    const listB = await request(app).get("/agent-threads/grants").set("x-test-user", OWNER_B);
    expect(listB.status).toBe(200);
    expect(listB.body.grants).toEqual([]);

    // Foreign user cannot revoke A's grant (404).
    const foreignDel = await request(app)
      .delete(`/agent-threads/grants/${grantId}`)
      .set("x-test-user", OWNER_B);
    expect(foreignDel.status).toBe(404);

    // Owner revokes own grant cleanly (200) and repeat delete is idempotent.
    const ownerDel = await request(app)
      .delete(`/agent-threads/grants/${grantId}`)
      .set("x-test-user", OWNER_A);
    expect(ownerDel.status).toBe(200);
    expect(ownerDel.body.grant).toMatchObject({
      id: grantId,
      state: "revoked",
      revoke_reason: "owner",
    });

    const repeatDel = await request(app)
      .delete(`/agent-threads/grants/${grantId}`)
      .set("x-test-user", OWNER_A);
    expect(repeatDel.status).toBe(200);

    // Excluded by default, visible with ?includeRevoked=true.
    const afterDel = await request(app).get("/agent-threads/grants").set("x-test-user", OWNER_A);
    expect(afterDel.body.grants).toEqual([]);
    const withRevoked = await request(app)
      .get("/agent-threads/grants?includeRevoked=true")
      .set("x-test-user", OWNER_A);
    expect(withRevoked.body.grants).toHaveLength(1);
  });

  it("refuses minting when caller is not a room member or uses a foreign principal or invalid body", async () => {
    enableAll();

    // OWNER_A is NOT in ROOM_2.
    const notMember = await request(app)
      .post("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .send({ principalId: PRINCIPAL_A, roomId: ROOM_2, label: "Secret Room" });
    expect(notMember.status).toBe(403);
    expect(notMember.body.code).toBe("room_membership_required");

    // Foreign principal -> 404.
    const foreignPrincipal = await request(app)
      .post("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .send({ principalId: PRINCIPAL_B, roomId: ROOM_1, label: "Foreign" });
    expect(foreignPrincipal.status).toBe(404);

    // Validation 400 cases.
    const badBody = await request(app)
      .post("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .send(["not", "an", "object"]);
    expect(badBody.status).toBe(400);

    const badRoom = await request(app)
      .post("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .send({ principalId: PRINCIPAL_A, roomId: "invalid-room", label: "Room" });
    expect(badRoom.status).toBe(400);

    const badQuery = await request(app)
      .get("/agent-threads/grants?roomId=not-a-room")
      .set("x-test-user", OWNER_A);
    expect(badQuery.status).toBe(400);
  });

  it("redacts 5xx database and homeserver errors", async () => {
    enableAll();

    store.failTable = "agent_thread_grants";
    const dbErrRes = await request(app).get("/agent-threads/grants").set("x-test-user", OWNER_A);
    expect(dbErrRes.status).toBe(500);
    expect(dbErrRes.body.code).toBe("internal_error");
    expect(JSON.stringify(dbErrRes.body)).not.toContain(SECRET_DB_LEAK);

    store.failTable = null;
    homeserverFailing = true;
    const hsErrRes = await request(app)
      .post("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .send({ principalId: PRINCIPAL_A, roomId: ROOM_1, label: "Room" });
    expect(hsErrRes.status).toBe(500);
    expect(hsErrRes.body.code).toBe("internal_error");
    expect(JSON.stringify(hsErrRes.body)).not.toContain(SECRET_HS_LEAK);
  });
});

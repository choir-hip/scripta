import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Db } from "../../lib/db";
import type {
  AgentDeliveryCredentialRow,
  AgentDeliveryRow,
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
  agent_delivery_credentials: AgentDeliveryCredentialRow[];
  agent_deliveries: AgentDeliveryRow[];
  matrix_accounts: Row[];
  db_jobs: Row[];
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
    private limitCount: number | null = null;
    private selectedCols = "*";
    private mode: "many" | "single" | "maybeSingle" = "many";

    constructor(private readonly table: keyof Omit<Store, "failTable"> & string) {}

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

    gte(col: string, val: string) {
      this.predicates.push((r) => typeof r[col] === "string" && (r[col] as string) >= val);
      return this;
    }

    lte(col: string, val: string) {
      this.predicates.push((r) => typeof r[col] === "string" && (r[col] as string) <= val);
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

    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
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
        rows = list.filter(matches).map((r) => this.project(r));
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
          if (this.table === "agent_deliveries") {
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
            created_at: new Date().toISOString(),
            activated_at: null,
            revoked_at: null,
            revoke_reason: null,
            last_used_at: null,
            completed_at: null,
            ...r,
          };
          list.push(created);
          rows.push(this.project(created));
        }
      } else if (this.op === "update") {
        for (let i = 0; i < list.length; i++) {
          if (matches(list[i])) {
            list[i] = { ...list[i], ...this.updatePatch };
            rows.push(this.project(list[i]));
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
      return new Query(table as keyof Omit<Store, "failTable"> & string);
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
const AGENT_MATRIX_A = "@aaaaaaaaaaaaaaaaaaaaa:home-a.test";
const AGENT_MATRIX_B = "@abbbbbbbbbbbbbbbbbbbb:home-a.test";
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
  vi.stubEnv("FRONTEND_URL", "https://app.example.test");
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
    agent_delivery_credentials: [],
    agent_deliveries: [],
    matrix_accounts: [
      {
        id: "33333333-3333-4333-8333-333333333331",
        kind: "agent",
        owner_user_id: OWNER_A,
        server_name: "home-a.test",
        localpart: AGENT_MATRIX_A.slice(1, AGENT_MATRIX_A.indexOf(":")),
        state: "active",
      },
      {
        id: "33333333-3333-4333-8333-333333333332",
        kind: "agent",
        owner_user_id: OWNER_B,
        server_name: "home-a.test",
        localpart: AGENT_MATRIX_B.slice(1, AGENT_MATRIX_B.indexOf(":")),
        state: "active",
      },
      {
        id: "44444444-4444-4444-8444-444444444441",
        kind: "person",
        owner_user_id: OWNER_A,
        server_name: "home-a.test",
        localpart: MATRIX_A.slice(1, MATRIX_A.indexOf(":")),
        state: "active",
      },
      {
        id: "44444444-4444-4444-8444-444444444442",
        kind: "person",
        owner_user_id: OWNER_B,
        server_name: "home-a.test",
        localpart: MATRIX_B.slice(1, MATRIX_B.indexOf(":")),
        state: "active",
      },
    ],
    db_jobs: [],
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

  it("gates G2 credential, deliver, and deliveries routes behind feature flags and auth/MFA", async () => {
    const grantId = crypto.randomUUID();
    const credId = crypto.randomUUID();

    // Feature flag OFF -> 404 agent_threads_unavailable across all G2 routes.
    expect((await request(app).post("/agent-threads/deliver").send({})).status).toBe(404);
    expect(
      (await request(app).get(`/agent-threads/grants/${grantId}/deliveries`).set("x-test-user", OWNER_A)).status,
    ).toBe(404);
    expect(
      (await request(app).post(`/agent-threads/principals/${PRINCIPAL_A}/credentials`).set("x-test-user", OWNER_A))
        .status,
    ).toBe(404);
    expect(
      (await request(app).get(`/agent-threads/principals/${PRINCIPAL_A}/credentials`).set("x-test-user", OWNER_A))
        .status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .delete(`/agent-threads/principals/${PRINCIPAL_A}/credentials/${credId}`)
          .set("x-test-user", OWNER_A)
      ).status,
    ).toBe(404);

    enableAll();

    // Owner routes require session + MFA.
    expect((await request(app).get(`/agent-threads/grants/${grantId}/deliveries`)).status).toBe(401);
    expect((await request(app).post(`/agent-threads/principals/${PRINCIPAL_A}/credentials`).send({})).status).toBe(401);
    expect(
      (
        await request(app)
          .get(`/agent-threads/principals/${PRINCIPAL_A}/credentials`)
          .set("x-test-user", OWNER_A)
          .set("x-test-mfa", "required")
      ).status,
    ).toBe(403);

    // Deliver route requires bearer token (no session auth).
    expect((await request(app).post("/agent-threads/deliver").send({})).status).toBe(401);
    expect(
      (
        await request(app)
          .post("/agent-threads/deliver")
          .set("authorization", "Bearer atc_invalid_credential_0123456789")
          .send({})
      ).status,
    ).toBe(401);
  });

  it("mints/lists/revokes credentials, delivers via bearer token with idempotency/limits, and lists content-free statuses", async () => {
    enableAll();

    // 1. Mint, list, and verify foreign owner isolation on credentials.
    const mintRes = await request(app)
      .post(`/agent-threads/principals/${PRINCIPAL_A}/credentials`)
      .set("x-test-user", OWNER_A)
      .send({ label: "External Computer" });
    expect(mintRes.status).toBe(201);
    expect(mintRes.headers["cache-control"]).toBe("no-store");
    const tokenA = mintRes.body.token as string;
    const credA = mintRes.body.credential as { id: string; principalId: string; label: string };
    expect(tokenA.startsWith("atc_")).toBe(true);
    expect(credA.principalId).toBe(PRINCIPAL_A);

    const listCredsRes = await request(app)
      .get(`/agent-threads/principals/${PRINCIPAL_A}/credentials`)
      .set("x-test-user", OWNER_A);
    expect(listCredsRes.status).toBe(200);
    expect(listCredsRes.body.credentials).toHaveLength(1);
    expect(JSON.stringify(listCredsRes.body)).not.toContain(tokenA);
    expect(JSON.stringify(listCredsRes.body)).not.toContain("secret_sha256");

    // Foreign owner gets 404.
    expect(
      (await request(app).get(`/agent-threads/principals/${PRINCIPAL_A}/credentials`).set("x-test-user", OWNER_B))
        .status,
    ).toBe(404);

    // Mint credential for PRINCIPAL_B (to test cross-principal grant isolation).
    const mintBRes = await request(app)
      .post(`/agent-threads/principals/${PRINCIPAL_B}/credentials`)
      .set("x-test-user", OWNER_B)
      .send({ label: "B Computer" });
    expect(mintBRes.status).toBe(201);
    const tokenB = mintBRes.body.token as string;

    // 2. Create and activate a grant for PRINCIPAL_A.
    const grantRes = await request(app)
      .post("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .send({
        principalId: PRINCIPAL_A,
        roomId: ROOM_1,
        label: "Delivery Room",
        maxPerHour: 2,
        maxPerDay: 5,
      });
    expect(grantRes.status).toBe(201);
    const grantId = grantRes.body.grant.id as string;
    store.agent_thread_grants[0]!.state = "active";

    // 3. Reject non-DeliverEmbed payloads (generic event type / prose body).
    const genericMsg = await request(app)
      .post("/agent-threads/deliver")
      .set("authorization", `Bearer ${tokenA}`)
      .send({
        grantId,
        txnId: "txn-bad-1",
        type: "m.room.message",
        body: "Hello room",
      });
    expect(genericMsg.status).toBe(400);
    expect(genericMsg.body.code).toBe("invalid_deliver_embed");

    // 4. Reject cross-principal credential (PRINCIPAL_B cannot deliver to PRINCIPAL_A's grant).
    const crossPrincipal = await request(app)
      .post("/agent-threads/deliver")
      .set("authorization", `Bearer ${tokenB}`)
      .send({
        grantId,
        txnId: "txn-cross-1",
        kind: "external",
        url: "https://example.org/doc.pdf",
      });
    expect(crossPrincipal.status).toBe(404);

    // 5. Reject own-origin URL with 403.
    const ownOriginRes = await request(app)
      .post("/agent-threads/deliver")
      .set("authorization", `Bearer ${tokenA}`)
      .send({
        grantId,
        txnId: "txn-own-1",
        kind: "external",
        url: "https://app.example.test/chat/private-1",
      });
    expect(ownOriginRes.status).toBe(403);
    expect(ownOriginRes.body.code).toBe("own_origin_not_allowed");

    // 6. Valid delivery -> 202 queued + db_jobs row enqueued.
    const okRes = await request(app)
      .post("/agent-threads/deliver")
      .set("authorization", `Bearer ${tokenA}`)
      .send({
        grantId,
        txnId: "txn-ok-1",
        kind: "external",
        url: "https://example.org/brief.pdf?secret=1",
        title: "External Brief",
        mimeType: "application/pdf",
      });
    expect(okRes.status).toBe(202);
    expect(okRes.body).toEqual({
      deliveryId: expect.any(String),
      state: "queued",
      eventId: null,
      refusalCode: null,
      duplicate: false,
    });
    expect(store.db_jobs).toHaveLength(1);
    expect(store.db_jobs[0]!.kind).toBe("agent_threads.deliver_embed");

    // 7. Idempotent retry -> 200 duplicate: true, no new job.
    const dupRes = await request(app)
      .post("/agent-threads/deliver")
      .set("authorization", `Bearer ${tokenA}`)
      .send({
        grantId,
        txnId: "txn-ok-1",
        kind: "external",
        url: "https://example.org/brief.pdf?secret=1",
        title: "External Brief",
        mimeType: "application/pdf",
      });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body).toEqual({
      deliveryId: okRes.body.deliveryId,
      state: "queued",
      eventId: null,
      refusalCode: null,
      duplicate: true,
    });
    expect(store.db_jobs).toHaveLength(1);

    // 8. Conflicting txnId -> 409 txn_id_conflict.
    const conflictRes = await request(app)
      .post("/agent-threads/deliver")
      .set("authorization", `Bearer ${tokenA}`)
      .send({
        grantId,
        txnId: "txn-ok-1",
        kind: "external",
        url: "https://example.org/other.pdf",
      });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.code).toBe("txn_id_conflict");

    // 9. Second valid delivery hits hourly quota of 2 -> third gets 429.
    const secondOk = await request(app)
      .post("/agent-threads/deliver")
      .set("authorization", `Bearer ${tokenA}`)
      .send({
        grantId,
        txnId: "txn-ok-2",
        kind: "external",
        url: "https://example.org/second.pdf",
      });
    expect(secondOk.status).toBe(202);

    const rateLimited = await request(app)
      .post("/agent-threads/deliver")
      .set("authorization", `Bearer ${tokenA}`)
      .send({
        grantId,
        txnId: "txn-ok-3",
        kind: "external",
        url: "https://example.org/third.pdf",
      });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.body.code).toBe("rate_limit_grant_hourly");

    // 10. Owner reads content-free deliveries list (foreign owner gets 404).
    const deliveriesOwner = await request(app)
      .get(`/agent-threads/grants/${grantId}/deliveries`)
      .set("x-test-user", OWNER_A);
    expect(deliveriesOwner.status).toBe(200);
    expect(deliveriesOwner.body.deliveries.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(deliveriesOwner.body)).not.toContain("External Brief");
    expect(JSON.stringify(deliveriesOwner.body)).not.toContain("secret=1");

    expect(
      (await request(app).get(`/agent-threads/grants/${grantId}/deliveries`).set("x-test-user", OWNER_B)).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/agent-threads/grants/${grantId}/deliveries?limit=0`).set("x-test-user", OWNER_A))
        .status,
    ).toBe(400);

    // 11. Revoke credential -> subsequent /deliver gets 401.
    const revCred = await request(app)
      .delete(`/agent-threads/principals/${PRINCIPAL_A}/credentials/${credA.id}`)
      .set("x-test-user", OWNER_A);
    expect(revCred.status).toBe(200);
    expect(revCred.body.credential.revokedAt).toEqual(expect.any(String));

    const afterRevoke = await request(app)
      .post("/agent-threads/deliver")
      .set("authorization", `Bearer ${tokenA}`)
      .send({
        grantId,
        txnId: "txn-after-revoke",
        kind: "external",
        url: "https://example.org/fourth.pdf",
      });
    expect(afterRevoke.status).toBe(401);
  });

  it("supports owner-approved delivery via POST /agent-threads/grants/:grantId/deliver with strict guards", async () => {
    enableAll();
    const grantRes = await request(app)
      .post("/agent-threads/grants")
      .set("x-test-user", OWNER_A)
      .send({
        principalId: PRINCIPAL_A,
        roomId: ROOM_1,
        label: "Owner Approval Room",
      });
    expect(grantRes.status).toBe(201);
    const grantId = grantRes.body.grant.id as string;
    store.agent_thread_grants[0]!.state = "active";

    // Unauthenticated -> 401; MFA required -> 403.
    expect(
      (await request(app).post(`/agent-threads/grants/${grantId}/deliver`).send({})).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post(`/agent-threads/grants/${grantId}/deliver`)
          .set("x-test-user", OWNER_A)
          .set("x-test-mfa", "required")
          .send({})
      ).status,
    ).toBe(403);

    // Flag off -> 404.
    vi.stubEnv("CHAT_AGENTS_ENABLED", "false");
    expect(
      (
        await request(app)
          .post(`/agent-threads/grants/${grantId}/deliver`)
          .set("x-test-user", OWNER_A)
          .send({ txnId: "owner-1", kind: "external", url: "https://example.org/doc.pdf" })
      ).status,
    ).toBe(404);
    vi.stubEnv("CHAT_AGENTS_ENABLED", "true");

    // Rejects extra fields (including grantId in body or generic event type).
    const badExtra = await request(app)
      .post(`/agent-threads/grants/${grantId}/deliver`)
      .set("x-test-user", OWNER_A)
      .send({
        grantId,
        txnId: "owner-bad-1",
        kind: "external",
        url: "https://example.org/doc.pdf",
      });
    expect(badExtra.status).toBe(400);
    expect(badExtra.body.code).toBe("invalid_deliver_embed");

    // Non-owner -> 404.
    const foreign = await request(app)
      .post(`/agent-threads/grants/${grantId}/deliver`)
      .set("x-test-user", OWNER_B)
      .send({
        txnId: "owner-foreign-1",
        kind: "external",
        url: "https://example.org/doc.pdf",
      });
    expect(foreign.status).toBe(404);

    // Valid owner delivery -> 202 queued + db_jobs row.
    const okRes = await request(app)
      .post(`/agent-threads/grants/${grantId}/deliver`)
      .set("x-test-user", OWNER_A)
      .send({
        txnId: "owner-ok-1",
        kind: "external",
        url: "https://example.org/approved.pdf",
        title: "Approved Brief",
      });
    expect(okRes.status).toBe(202);
    expect(okRes.body).toEqual({
      deliveryId: expect.any(String),
      state: "queued",
      eventId: null,
      refusalCode: null,
      duplicate: false,
    });
    expect(store.db_jobs).toHaveLength(1);

    // Idempotent retry -> 200 duplicate: true.
    const dupRes = await request(app)
      .post(`/agent-threads/grants/${grantId}/deliver`)
      .set("x-test-user", OWNER_A)
      .send({
        txnId: "owner-ok-1",
        kind: "external",
        url: "https://example.org/approved.pdf",
        title: "Approved Brief",
      });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.duplicate).toBe(true);
    expect(store.db_jobs).toHaveLength(1);
  });
});

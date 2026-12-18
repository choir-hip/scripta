// The bridge's device, identity-reset and colleague routes over HTTP: the
// real router, services and homeserver client against a stub homeserver
// that behaves as Synapse 1.167 does for these calls (the interactive-auth
// session rules included). Sign-in, MFA and the recent-sign-in check are
// driven by test headers; the account table is the in-memory store; the
// organisation tables are a filtering fake.
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { AccountStore } from "../../modules/matrix-identity/matrixIdentity.store";
import type { ResetNoticeSender } from "../../modules/matrix-identity/matrixIdentity.notice";

const state = vi.hoisted(() => ({
  store: undefined as AccountStore | undefined,
  db: {} as unknown,
  notice: undefined as ResetNoticeSender | undefined,
  jobs: [] as Array<{ kind: string; payload: Record<string, unknown>; runAt?: string }>,
}));

vi.mock("../../lib/dbq/enqueue", () => ({
  enqueueDbJob: async (_db: unknown, input: { kind: string; payload: Record<string, unknown>; runAt?: string }) => {
    state.jobs.push(input);
    return { id: `job-${state.jobs.length}`, deduped: false };
  },
}));

vi.mock("../../lib/db", () => ({ createDb: () => state.db }));
vi.mock("../../modules/matrix-identity/matrixIdentity.store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  dbAccountStore: () => state.store,
}));
vi.mock("../../modules/matrix-identity/matrixIdentity.notice", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resetNoticeSender: () => state.notice,
}));
vi.mock("../../middleware/auth", () => ({
  requireAuth: (
    req: { get(name: string): string | undefined },
    res: { locals: Record<string, unknown>; status(code: number): { json(body: unknown): void } },
    next: () => void,
  ) => {
    const user = req.get("x-test-user");
    if (!user) return void res.status(401).json({ detail: "Invalid or expired session" });
    res.locals.userId = user;
    res.locals.userEmail = req.get("x-test-unconfirmed") ? "" : `${user}@test.local`;
    next();
  },
  requireMfaIfEnrolled: (
    req: { get(name: string): string | undefined },
    res: { status(code: number): { json(body: unknown): void } },
    next: () => void,
  ) => {
    if (req.get("x-test-mfa") === "required") {
      return void res.status(403).json({ code: "mfa_verification_required", detail: "MFA verification required" });
    }
    next();
  },
}));
vi.mock("../../middleware/recentSignIn", () => ({
  requireRecentSignIn:
    () =>
    (
      req: { get(name: string): string | undefined },
      res: { status(code: number): { json(body: unknown): void } },
      next: () => void,
    ) => {
      if (req.get("x-test-stale")) {
        return void res.status(403).json({ code: "recent_sign_in_required", detail: "Sign in again to continue." });
      }
      next();
    },
}));

import { app } from "../../app";
import { memoryAccountStore } from "../../modules/matrix-identity/__tests__/fakes";
import { tablesDb } from "../../modules/matrix-identity/__tests__/bridge";

const SHARED_SECRET = "registration-shared-secret-0123456789abcdef";
const ADMIN_TOKEN = "syt_admin_service_account_token";
const ADMIN_ID = "@bridgeadmin:home-a.test";
const ENCRYPTION_SECRET = "reauth-encryption-secret-0123456789abcdef";
const LEAK = "internal: db password hunter2";
const keys = crypto.generateKeyPairSync("ed25519");
const PRIVATE_PEM = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();

// ── A stub homeserver ────────────────────────────────────────────────────
type Account = { password: string; devices: string[]; deactivated: boolean };
const accounts = new Map<string, Account>(); // by localpart
const registeredPasswords: string[] = [];
/** Interactive-auth sessions: their route, and the account whose password completed them. */
const sessions = new Map<string, { path: string; completedFor: string | null }>();
let adminMaster = false;
let requests: string[] = [];
let failing = false;
let server: http.Server;
let base = "";
const nonces = new Set<string>();
const SIGNING = "/_matrix/client/v3/keys/device_signing/upload";

function reply(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      requests.push(`${req.method} ${url}`);
      if (failing) return reply(res, 500, { errcode: "M_UNKNOWN", error: LEAK });
      const body = raw ? JSON.parse(raw) : {};
      if (url === "/_synapse/admin/v1/register") {
        if (req.method === "GET") {
          const nonce = crypto.randomBytes(8).toString("hex");
          nonces.add(nonce);
          return reply(res, 200, { nonce });
        }
        const mac = crypto
          .createHmac("sha1", SHARED_SECRET)
          .update(`${body.nonce}\0${body.username}\0${body.password}\0${body.admin ? "admin" : "notadmin"}`)
          .digest("hex");
        if (!nonces.delete(body.nonce) || mac !== body.mac) return reply(res, 403, { errcode: "M_FORBIDDEN", error: LEAK });
        if (accounts.has(body.username)) return reply(res, 400, { errcode: "M_USER_IN_USE", error: LEAK });
        accounts.set(body.username, { password: body.password, devices: ["REG"], deactivated: false });
        registeredPasswords.push(body.password);
        return reply(res, 200, { user_id: `@${body.username}:home-a.test`, access_token: `reg:${body.username}`, device_id: "REG" });
      }
      if (url === "/_matrix/client/v3/logout") {
        const localpart = (req.headers.authorization ?? "").replace("Bearer reg:", "");
        const account = accounts.get(localpart);
        if (!account) return reply(res, 401, { errcode: "M_UNKNOWN_TOKEN", error: LEAK });
        account.devices = account.devices.filter((d) => d !== "REG");
        return reply(res, 200, {});
      }
      if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) return reply(res, 401, { errcode: "M_MISSING_TOKEN", error: LEAK });
      if (url === "/_matrix/client/v3/account/whoami") return reply(res, 200, { user_id: ADMIN_ID });
      if (url === "/_matrix/client/v3/keys/query") {
        const who = Object.keys(body.device_keys ?? {})[0];
        return reply(res, 200, { device_keys: { [who]: {} }, master_keys: who === ADMIN_ID && adminMaster ? { [who]: {} } : {} });
      }
      if (url === SIGNING) {
        // As Synapse 1.167: the admin account's first key needs no auth; after
        // that a different key needs interactive auth. The session is bound to
        // its route only. A completed stage is recorded before the
        // authenticated user is compared with the requester.
        if (!adminMaster) {
          adminMaster = true;
          return reply(res, 200, {});
        }
        const auth = body.auth ?? {};
        const session = sessions.get(auth.session);
        if (!session) return reply(res, 400, { errcode: "M_UNKNOWN", error: "Unknown session ID" });
        if (session.path !== SIGNING) {
          return reply(res, 403, { errcode: "M_UNKNOWN", error: "Requested operation has changed during the UI authentication session." });
        }
        if (auth.type === "m.login.password") {
          const localpart = String(auth.identifier?.user ?? "").slice(1).split(":")[0];
          const account = accounts.get(localpart);
          if (!account || account.password !== auth.password) {
            return reply(res, 401, { errcode: "M_FORBIDDEN", error: "Invalid password", flows: [{ stages: ["m.login.password"] }], completed: [] });
          }
          session.completedFor = auth.identifier.user;
        }
        if (session.completedFor) return reply(res, 403, { errcode: "M_FORBIDDEN", error: "Invalid auth" });
        return reply(res, 401, { session: auth.session, flows: [{ stages: ["m.login.password"] }], completed: [] });
      }
      const deactivate = /^\/_synapse\/admin\/v1\/deactivate\/([^/]+)$/.exec(url);
      if (deactivate) {
        const account = accounts.get(decodeURIComponent(deactivate[1]).slice(1).split(":")[0]);
        if (!account) return reply(res, 404, { errcode: "M_NOT_FOUND", error: "User not found" });
        account.deactivated = true;
        account.devices = [];
        account.password = "";
        return reply(res, 200, { id_server_unbind_result: "success" });
      }
      const match = /^\/_synapse\/admin\/v2\/users\/([^/]+?)(\/devices|\/delete_devices)?$/.exec(url);
      const localpart = match ? decodeURIComponent(match[1]).slice(1).split(":")[0] : "";
      const account = accounts.get(localpart);
      if (!match || !account) return reply(res, 404, { errcode: "M_NOT_FOUND", error: "not found" });
      if (match[2] === "/devices") {
        return reply(res, 200, {
          devices: account.devices.map((device_id) => ({ device_id, display_name: `${device_id} name`, last_seen_ts: 1765447200000, last_seen_ip: "10.9.8.7" })),
        });
      }
      if (match[2] === "/delete_devices") {
        account.devices = account.devices.filter((d) => !body.devices.includes(d));
        return reply(res, 200, {});
      }
      return reply(res, 200, { admin: false, deactivated: account.deactivated, creation_ts: Math.floor(Date.now() / 1000) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

// ── Per test ─────────────────────────────────────────────────────────────
let memory: ReturnType<typeof memoryAccountStore>;
let logged: string[] = [];
let notices: Array<{ userId: string }> = [];
let tables: Record<string, Array<Record<string, unknown>>> = {};

function enable(reset: "allowed" | "off" = "allowed") {
  vi.stubEnv("MATRIX_IDENTITY_ENABLED", "true");
  vi.stubEnv("MATRIX_SERVER_NAME", "home-a.test");
  vi.stubEnv("MATRIX_HOMESERVER_URL", base);
  vi.stubEnv("MATRIX_HOMESERVER_PUBLIC_URL", "https://matrix.example.test");
  vi.stubEnv("MATRIX_REGISTRATION_SHARED_SECRET", SHARED_SECRET);
  vi.stubEnv("MATRIX_ADMIN_ACCESS_TOKEN", ADMIN_TOKEN);
  vi.stubEnv("MATRIX_LOGIN_JWT_PRIVATE_KEY", PRIVATE_PEM);
  vi.stubEnv("MATRIX_LOGIN_JWT_ISSUER", "chat-identity/home-a");
  vi.stubEnv("MATRIX_IDENTITY_RESET", reset);
  vi.stubEnv("MATRIX_REAUTH_ENCRYPTION_SECRET", ENCRYPTION_SECRET);
  vi.stubEnv("MATRIX_HOMESERVER_TIMEOUT_MS", "2000");
}

beforeEach(() => {
  memory = memoryAccountStore();
  state.store = memory.store;
  tables = {};
  state.db = tablesDb(tables).db;
  notices = [];
  state.notice = {
    configured: true,
    async send(notice) {
      notices.push({ userId: notice.userId });
      return true;
    },
  };
  accounts.clear();
  sessions.clear();
  adminMaster = false;
  registeredPasswords.length = 0;
  requests = [];
  failing = false;
  logged = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a, Object.getOwnPropertyNames(a ?? {})))).join(" "));
    });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const newUser = () => crypto.randomUUID();
const as = (user: string) => ({
  get: (path: string) => request(app).get(path).set("x-test-user", user),
  post: (path: string, body?: unknown) => request(app).post(path).set("x-test-user", user).send(body as object),
  put: (path: string) => request(app).put(path).set("x-test-user", user),
  del: (path: string) => request(app).delete(path).set("x-test-user", user),
});

/** Provision through the real session route, then sign devices in. */
async function onChat(user: string, devices: string[] = []) {
  const res = await as(user).post("/matrix/session");
  expect(res.status).toBe(200);
  const localpart = String(res.body.user_id).slice(1).split(":")[0];
  accounts.get(localpart)!.devices.push(...devices);
  return { userId: res.body.user_id as string, localpart };
}

function expectNoSecrets(texts: string[], extra: string[] = []) {
  const secrets = [SHARED_SECRET, ADMIN_TOKEN, ENCRYPTION_SECRET, LEAK, ...registeredPasswords, ...extra];
  for (const text of texts) for (const secret of secrets) expect(text).not.toContain(secret);
}

describe("while the bridge is off", () => {
  it("every new route is inert and touches nothing", async () => {
    const user = newUser();
    const responses = [
      await as(user).get("/matrix/devices"),
      await as(user).del("/matrix/devices/ABC"),
      await as(user).post("/matrix/devices/remove-all"),
      await as(user).post("/matrix/identity-reset", { session: "S" }),
      await as(user).get("/matrix/handle"),
      await as(user).put("/matrix/handle").send({ handle: "alice" }),
      await as(user).post("/matrix/contacts/search", { query: "al" }),
    ];
    for (const res of responses) {
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("chat_identity_unavailable");
    }
    expect(requests).toEqual([]);
  });
});

describe("the cooling-off period after a credential change", () => {
  it("answers 403 recent_credential_change on every destructive route, and touches nothing", async () => {
    enable();
    const user = newUser();
    const { localpart } = await onChat(user, ["LAPTOP"]);
    tables.credential_changes = [{ user_id: user, at: new Date(Date.now() - 60_000).toISOString() }];
    requests = [];
    const responses = [
      await as(user).del("/matrix/devices/LAPTOP"),
      await as(user).post("/matrix/devices/remove-all"),
      await as(user).post("/matrix/identity-reset", { session: "S" }),
    ];
    for (const res of responses) {
      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        code: "recent_credential_change",
        detail: "For your safety, this is unavailable for a while after your password or sign-in methods change.",
      });
    }
    expect(requests).toEqual([]);
    expect(notices).toEqual([]);
    expect(accounts.get(localpart)!.devices).toContain("LAPTOP");
    // Listing is not destructive and stays available.
    expect((await as(user).get("/matrix/devices")).status).toBe(200);
    // A change more than 24 hours ago no longer counts.
    tables.credential_changes = [{ user_id: user, at: new Date(Date.now() - 25 * 3_600_000).toISOString() }];
    expect((await as(user).del("/matrix/devices/LAPTOP")).status).toBe(204);
  });
});

describe("devices", () => {
  it("need a signed-in caller", async () => {
    enable();
    expect((await request(app).get("/matrix/devices")).status).toBe(401);
    expect((await request(app).post("/matrix/devices/remove-all")).status).toBe(401);
    expect((await request(app).delete("/matrix/devices/X")).status).toBe(401);
  });

  it("lists the caller's own devices, no-store, without the device's address", async () => {
    enable();
    const alice = newUser();
    await onChat(alice, ["LAPTOP"]);
    await onChat(newUser(), ["NOTALICES"]);
    const res = await as(alice).get("/matrix/devices");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({ devices: [{ device_id: "LAPTOP", display_name: "LAPTOP name", last_seen_at: "2025-12-11T10:00:00.000Z" }] });
    expect(JSON.stringify(res.body)).not.toContain("10.9.8.7");
  });

  it("removing needs MFA when enrolled and a recent sign-in, checked before anything is touched", async () => {
    enable();
    const alice = newUser();
    const { localpart } = await onChat(alice, ["LAPTOP"]);
    requests = [];
    for (const [header, code] of [
      ["x-test-mfa", "mfa_verification_required"],
      ["x-test-stale", "recent_sign_in_required"],
    ] as const) {
      const one = await as(alice).del("/matrix/devices/LAPTOP").set(header, header === "x-test-mfa" ? "required" : "1");
      const all = await as(alice).post("/matrix/devices/remove-all").set(header, header === "x-test-mfa" ? "required" : "1");
      for (const res of [one, all]) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe(code);
      }
    }
    expect(requests).toEqual([]);
    expect(accounts.get(localpart)!.devices).toEqual(["LAPTOP"]);
  });

  it("removes one of the caller's devices; another person's device id is not found and survives", async () => {
    enable();
    const alice = newUser();
    const bob = newUser();
    const a = await onChat(alice, ["LAPTOP", "PHONE"]);
    const b = await onChat(bob, ["BOBS"]);
    const removed = await as(alice).del("/matrix/devices/PHONE");
    expect(removed.status).toBe(204);
    expect(accounts.get(a.localpart)!.devices).toEqual(["LAPTOP"]);
    const foreign = await as(alice).del("/matrix/devices/BOBS");
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe("chat_device_not_found");
    expect(accounts.get(b.localpart)!.devices).toEqual(["BOBS"]);
    // Nothing in the request can name Bob's account.
    const steered = await as(alice).post("/matrix/devices/remove-all", { user_id: b.userId, localpart: b.localpart }).query({ user_id: b.userId });
    expect(steered.status).toBe(200);
    expect(steered.body).toEqual({ removed: 1 });
    expect(accounts.get(a.localpart)!.devices).toEqual([]);
    expect(accounts.get(b.localpart)!.devices).toEqual(["BOBS"]);
  });

  it("answers a typed 404 to someone who never opened chat, and creates nothing", async () => {
    enable();
    const res = await as(newUser()).post("/matrix/devices/remove-all");
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("chat_account_not_found");
    expect(memory.rows()).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("answers the generic 500 with none of the homeserver's text when it fails", async () => {
    enable();
    const alice = newUser();
    await onChat(alice, ["LAPTOP"]);
    failing = true;
    const res = await as(alice).post("/matrix/devices/remove-all");
    expect(res.status).toBe(500);
    expect(res.body.code).toBe("internal_error");
    expectNoSecrets([...logged, JSON.stringify(res.body)]);
  });

  it("limits removals per account", async () => {
    enable();
    const alice = newUser();
    await onChat(alice);
    const statuses: number[] = [];
    for (let i = 0; i < 21; i += 1) statuses.push((await as(alice).post("/matrix/devices/remove-all")).status);
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});

describe("identity reset", () => {
  /** What the person's own client does first: upload new keys and get the homeserver's challenge. */
  function challenge(path = SIGNING): string {
    const id = crypto.randomBytes(12).toString("base64url").replace(/[^A-Za-z0-9]/g, "x");
    sessions.set(id, { path, completedFor: null });
    return id;
  }

  it("completes the caller's session for the caller's account, audited and noticed, and returns no secret", async () => {
    enable();
    const alice = newUser();
    const { userId } = await onChat(alice);
    const session = challenge();
    const res = await as(alice).post("/matrix/identity-reset", { session });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({ status: "authorized" });
    expect(sessions.get(session)!.completedFor).toBe(userId);
    expect(notices).toEqual([{ userId: alice }]);
    // The deadline that closes the session is queued durably.
    expect(state.jobs.at(-1)).toEqual({
      kind: "matrix.identity_reset.close",
      payload: { matrix_account_id: memory.rows()[0].id },
      dedupeKey: `matrix.identity_reset.close:${memory.rows()[0].id}`,
      runAt: expect.any(String),
      // Never `failed` while the session could be used (closeDueIdentityReset paces itself).
      maxAttempts: 2_147_483_647,
    });
    expect(tables.audit_events).toEqual([
      expect.objectContaining({
        user_id: alice,
        user_email: null,
        action: "chat.identity_reset.authorized",
        surface: "chat",
        detail: { matrix_account_id: memory.rows()[0].id, network: expect.stringMatching(/\/(24|48)$/) },
      }),
    ]);
    expectNoSecrets([...logged, JSON.stringify(res.body), JSON.stringify(tables.audit_events)], [session, userId]);
  });

  it("needs MFA, a recent sign-in and a confirmed email, before anything reaches the homeserver", async () => {
    enable();
    const alice = newUser();
    await onChat(alice);
    const session = challenge();
    requests = [];
    for (const [header, code] of [
      ["x-test-mfa", "mfa_verification_required"],
      ["x-test-stale", "recent_sign_in_required"],
      ["x-test-unconfirmed", "email_unconfirmed"],
    ] as const) {
      const res = await as(alice).post("/matrix/identity-reset", { session }).set(header, header === "x-test-mfa" ? "required" : "1");
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(code);
    }
    expect(requests).toEqual([]);
    expect(sessions.get(session)!.completedFor).toBeNull();
  });

  it("is refused, typed, in no-reset mode and when no notice can be sent", async () => {
    enable("off");
    const alice = newUser();
    await onChat(alice);
    const off = await as(alice).post("/matrix/identity-reset", { session: challenge() });
    expect(off.status).toBe(409);
    expect(off.body.code).toBe("identity_reset_unavailable");
    vi.unstubAllEnvs();
    enable();
    const bob = newUser();
    await onChat(bob);
    state.notice = { configured: false, send: async () => false };
    const unconfigured = await as(bob).post("/matrix/identity-reset", { session: challenge() });
    expect(unconfigured.status).toBe(409);
    expect(unconfigured.body.code).toBe("identity_reset_not_configured");
  });

  it("never completes a session the client opened on another route", async () => {
    enable();
    const alice = newUser();
    await onChat(alice);
    const session = challenge("/_matrix/client/v3/account/deactivate");
    const res = await as(alice).post("/matrix/identity-reset", { session });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("identity_reset_session_invalid");
    expect(sessions.get(session)!.completedFor).toBeNull();
    expect(notices).toEqual([]);
  });

  it("closes the session when the client reports it finished, so the person's own retry is refused", async () => {
    enable();
    const alice = newUser();
    const { userId } = await onChat(alice);
    const session = challenge();
    expect((await as(alice).post("/matrix/identity-reset", { session })).status).toBe(200);
    expect(sessions.get(session)!.completedFor).toBe(userId);
    const finished = await as(alice).post("/matrix/identity-reset/finish", { session });
    expect(finished.status).toBe(200);
    expect(finished.headers["cache-control"]).toBe("no-store");
    expect(finished.body).toEqual({ status: "closed" });
    expect(sessions.get(session)!.completedFor).not.toBe(userId);
    expect(sessions.get(session)!.completedFor).toMatch(/^@p[a-z2-7]{20}:home-a\.test$/);
    // Idempotent, and a session that is not the caller's recorded one is refused.
    expect((await as(alice).post("/matrix/identity-reset/finish", { session })).status).toBe(200);
    expect((await as(alice).post("/matrix/identity-reset", { session: challenge() })).status).toBe(200);
    const wrong = await as(alice).post("/matrix/identity-reset/finish", { session: "not-the-recorded-one" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe("identity_reset_session_invalid");
  });

  it("answers 429 after three resets a day, from the durable count", async () => {
    enable();
    const alice = newUser();
    await onChat(alice);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await as(alice).post("/matrix/identity-reset", { session: challenge() })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(notices).toHaveLength(3);
  });
});

describe("contacts", () => {
  it("searches active local chat accounts by handle, display name or exact email, without creating an account", async () => {
    enable();
    const me = newUser();
    const ann = newUser();
    const bob = newUser();
    const stranger = newUser();
    const annChat = await onChat(ann);
    const bobChat = await onChat(bob);
    // Stranger has a profile and a handle but no active chat account, so is never listed.
    state.db = tablesDb({
      user_profiles: [
        { user_id: me, email: "me@firm.test", display_name: "Ann Me" },
        { user_id: ann, email: "ann@firm.test", display_name: "Ann" },
        { user_id: bob, email: "bob@firm.test", display_name: "Bob" },
        { user_id: stranger, email: "stranger@firm.test", display_name: "Bob Stranger" },
      ],
      matrix_chat_handles: [
        { id: "h-me", owner_user_id: me, server_name: "home-a.test", handle: "anna", state: "active" },
        { id: "h-ann", owner_user_id: ann, server_name: "home-a.test", handle: "ann", state: "active" },
        { id: "h-bob", owner_user_id: bob, server_name: "home-a.test", handle: "robert", state: "active" },
        { id: "h-stranger", owner_user_id: stranger, server_name: "home-a.test", handle: "bobby", state: "active" },
      ],
    }).db;
    const res = await as(me).post("/matrix/contacts/search", { query: "ANN" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({
      contacts: [{ display_name: "Ann", handle: "ann", user_id: annChat.userId }],
    });

    const byDisplay = await as(me).post("/matrix/contacts/search", { query: "bo" });
    expect(byDisplay.status).toBe(200);
    expect(byDisplay.body).toEqual({
      contacts: [{ display_name: "Bob", handle: "robert", user_id: bobChat.userId }],
    });

    const byEmail = await as(me).post("/matrix/contacts/search", { query: "BOB@firm.test" });
    expect(byEmail.status).toBe(200);
    expect(byEmail.body).toEqual({
      contacts: [{ display_name: "Bob", handle: "robert", user_id: bobChat.userId }],
    });

    const inactive = await as(me).post("/matrix/contacts/search", { query: "stranger@firm.test" });
    expect(inactive.status).toBe(200);
    expect(inactive.body).toEqual({ contacts: [] });
    // Looking people up created no account for the caller.
    expect(memory.rows().filter((r) => r.owner_user_id === me)).toEqual([]);
  });

  it("is rate limited per account", async () => {
    enable();
    const me = newUser();
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await as(me).post("/matrix/contacts/search", { query: "al" })).status);
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});

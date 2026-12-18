// The chat identity bridge over HTTP: the real router, service, token minter
// and homeserver client, against a stub homeserver that checks the
// registration MAC and keeps its accounts. The account table is the
// in-memory store (the real one is covered by matrixIdentity.stack.test.ts).
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { AccountStore } from "../../modules/matrix-identity/matrixIdentity.store";
import type { HandleStore } from "../../modules/matrix-identity/matrixIdentity.handleStore";

const state = vi.hoisted(() => ({
  store: undefined as AccountStore | undefined,
  handles: undefined as HandleStore | undefined,
}));

vi.mock("../../lib/db", () => ({ createDb: () => ({}) }));
vi.mock("../../modules/matrix-identity/matrixIdentity.store", () => ({ dbAccountStore: () => state.store }));
vi.mock("../../modules/matrix-identity/matrixIdentity.handleStore", () => ({ dbHandleStore: () => state.handles }));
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

import { app } from "../../app";
import { memoryAccountStore } from "../../modules/matrix-identity/__tests__/fakes";
import { memoryHandleStore } from "../../modules/matrix-identity/__tests__/bridge";

const SHARED_SECRET = "registration-shared-secret-0123456789abcdef";
const ADMIN_TOKEN = "syt_admin_service_account_token";
const ENCRYPTION_SECRET = "reauth-encryption-secret-0123456789abcdef";
const LEAK = "internal: db password hunter2";
const keys = crypto.generateKeyPairSync("ed25519");
const PRIVATE_PEM = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();

// ── A stub homeserver ────────────────────────────────────────────────────
type Account = { password: string; devices: string[]; creation: number };
const accounts = new Map<string, Account>();
const registeredPasswords: string[] = [];
let requests: string[] = [];
let failing = false;
let server: http.Server;
let base = "";
const nonces = new Set<string>();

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
        if (!nonces.delete(body.nonce) || mac !== body.mac || body.admin !== false) {
          return reply(res, 403, { errcode: "M_FORBIDDEN", error: LEAK });
        }
        if (accounts.has(body.username)) return reply(res, 400, { errcode: "M_USER_IN_USE", error: LEAK });
        const device = `DEV${accounts.size + 1}`;
        accounts.set(body.username, { password: body.password, devices: [device], creation: Math.floor(Date.now() / 1000) });
        registeredPasswords.push(body.password);
        return reply(res, 200, {
          user_id: `@${body.username}:home-a.test`,
          access_token: `reg:${body.username}:${device}`,
          device_id: device,
        });
      }
      if (url === "/_matrix/client/v3/logout") {
        const [, localpart, device] = (req.headers.authorization ?? "").replace("Bearer ", "").split(":");
        const account = accounts.get(localpart);
        if (!account) return reply(res, 401, { errcode: "M_UNKNOWN_TOKEN", error: LEAK });
        account.devices = account.devices.filter((d) => d !== device);
        return reply(res, 200, {});
      }
      if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) return reply(res, 401, { errcode: "M_MISSING_TOKEN", error: LEAK });
      const match = /^\/_synapse\/admin\/v2\/users\/([^/]+?)(\/devices|\/delete_devices)?$/.exec(url);
      const localpart = match ? decodeURIComponent(match[1]).slice(1).split(":")[0] : "";
      const account = accounts.get(localpart);
      if (!match || !account) return reply(res, 404, { errcode: "M_NOT_FOUND", error: "not found" });
      if (!match[2]) return reply(res, 200, { admin: false, deactivated: false, creation_ts: account.creation });
      if (match[2] === "/devices") return reply(res, 200, { devices: account.devices.map((device_id) => ({ device_id })) });
      account.devices = account.devices.filter((d) => !body.devices.includes(d));
      return reply(res, 200, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

// ── Per test ─────────────────────────────────────────────────────────────
let memory: ReturnType<typeof memoryAccountStore>;
let logged: string[] = [];

function enable() {
  vi.stubEnv("MATRIX_IDENTITY_ENABLED", "true");
  vi.stubEnv("MATRIX_SERVER_NAME", "home-a.test");
  vi.stubEnv("MATRIX_HOMESERVER_URL", base);
  vi.stubEnv("MATRIX_HOMESERVER_PUBLIC_URL", "https://matrix.example.test");
  vi.stubEnv("MATRIX_REGISTRATION_SHARED_SECRET", SHARED_SECRET);
  vi.stubEnv("MATRIX_ADMIN_ACCESS_TOKEN", ADMIN_TOKEN);
  vi.stubEnv("MATRIX_LOGIN_JWT_PRIVATE_KEY", PRIVATE_PEM);
  vi.stubEnv("MATRIX_LOGIN_JWT_ISSUER", "chat-identity/home-a");
  vi.stubEnv("MATRIX_REAUTH_ENCRYPTION_SECRET", ENCRYPTION_SECRET);
  vi.stubEnv("MATRIX_HOMESERVER_TIMEOUT_MS", "2000");
}

beforeEach(() => {
  memory = memoryAccountStore();
  state.store = memory.store;
  state.handles = memoryHandleStore().store;
  accounts.clear();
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

let userSeq = 0;
const newUser = () => `user-${(userSeq += 1)}-${crypto.randomUUID()}`;
const chat = (user: string) => request(app).get("/matrix/handle").set("x-test-user", user);
const saveHandle = (user: string, handle: unknown) => request(app).put("/matrix/handle").set("x-test-user", user).send({ handle });
const session = (user: string) => request(app).post("/matrix/session").set("x-test-user", user);

function claimsOf(token: string) {
  const [header, payload, signature] = token.split(".");
  const verified = crypto.verify(
    null,
    Buffer.from(`${header}.${payload}`),
    keys.publicKey,
    Buffer.from(signature, "base64url"),
  );
  return { verified, header: JSON.parse(Buffer.from(header, "base64url").toString()), claims: JSON.parse(Buffer.from(payload, "base64url").toString()) };
}

/** Nothing secret may appear in a log line or in a response body. */
function expectNoSecrets(texts: string[], extra: string[] = []) {
  const secrets = [SHARED_SECRET, ADMIN_TOKEN, ENCRYPTION_SECRET, LEAK, ...registeredPasswords, ...extra];
  const pemBody = PRIVATE_PEM.split("\n")[1];
  for (const text of texts) {
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(text).not.toContain(pemBody);
  }
}

describe("POST /matrix/session", () => {
  it("needs a signed-in caller", async () => {
    enable();
    const res = await request(app).post("/matrix/session");
    expect(res.status).toBe(401);
    expect(requests).toEqual([]);
  });

  it("is inert while the bridge is switched off", async () => {
    const res = await session(newUser());
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: "chat_identity_unavailable", detail: "Chat sign-in is not available on this server." });
    expect(requests).toEqual([]);
    expect(memory.rows()).toEqual([]);
  });

  it("is inert while switched on but not fully configured", async () => {
    enable();
    vi.stubEnv("MATRIX_LOGIN_JWT_PRIVATE_KEY", "");
    const res = await session(newUser());
    expect(res.status).toBe(404);
    expect(requests).toEqual([]);
  });

  it("provisions once on the first call and returns a 60 s login token for that account", async () => {
    enable();
    const user = newUser();
    const res = await session(user);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(res.body).sort()).toEqual(["expires_in", "homeserver_base_url", "login_token", "server_name", "user_id"]);
    const [row] = memory.rows();
    expect(row).toMatchObject({ owner_user_id: user, state: "active", server_name: "home-a.test" });
    expect(res.body).toMatchObject({
      homeserver_base_url: "https://matrix.example.test",
      server_name: "home-a.test",
      user_id: `@${row.localpart}:home-a.test`,
      expires_in: 60,
    });
    const { verified, header, claims } = claimsOf(res.body.login_token);
    expect(verified).toBe(true);
    expect(header.alg).toBe("EdDSA");
    expect(claims).toMatchObject({ sub: row.localpart, aud: "home-a.test", iss: "chat-identity/home-a" });
    expect(claims.exp - claims.iat).toBe(60);
    expect(requests.filter((r) => r === "POST /_synapse/admin/v1/register")).toHaveLength(1);
    expect(accounts.get(row.localpart)!.devices).toEqual([]);
    // The browser-facing answer never names the internal homeserver URL.
    expect(JSON.stringify(res.body)).not.toContain(base);
    expectNoSecrets([...logged, JSON.stringify(res.body)]);
  });

  it("re-mints on the next call without registering again", async () => {
    enable();
    const user = newUser();
    const first = await session(user);
    requests = [];
    const second = await session(user);
    expect(second.status).toBe(200);
    expect(second.body.user_id).toBe(first.body.user_id);
    expect(second.body.login_token).not.toBe(first.body.login_token);
    expect(claimsOf(second.body.login_token).claims.jti).not.toBe(claimsOf(first.body.login_token).claims.jti);
    expect(requests).toEqual([]);
    expect(memory.rows()).toHaveLength(1);
  });

  it("mints only for the caller's own recorded localpart, whatever the request says", async () => {
    enable();
    const alice = newUser();
    const bob = newUser();
    const aliceSession = await session(alice);
    const aliceLocalpart = claimsOf(aliceSession.body.login_token).claims.sub;
    const steered = await session(bob)
      .query({ localpart: aliceLocalpart, user_id: aliceSession.body.user_id, sub: "admin" })
      .set("x-matrix-localpart", aliceLocalpart)
      .set("x-matrix-user-id", aliceSession.body.user_id)
      .send({ localpart: aliceLocalpart, user_id: aliceSession.body.user_id, sub: "admin", server_name: "home-b.test", owner_user_id: alice });
    expect(steered.status).toBe(200);
    const bobRow = memory.rows().find((r) => r.owner_user_id === bob)!;
    const { claims } = claimsOf(steered.body.login_token);
    expect(claims.sub).toBe(bobRow.localpart);
    expect(claims.sub).not.toBe(aliceLocalpart);
    expect(claims.aud).toBe("home-a.test");
    expect(steered.body.user_id).toBe(`@${bobRow.localpart}:home-a.test`);
    // And again, now that Bob's account exists.
    const again = await session(bob).send({ localpart: aliceLocalpart });
    expect(claimsOf(again.body.login_token).claims.sub).toBe(bobRow.localpart);
  });

  it("refuses an unconfirmed email address before touching the homeserver", async () => {
    enable();
    const res = await session(newUser()).set("x-test-unconfirmed", "1");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("email_unconfirmed");
    expect(requests).toEqual([]);
  });

  it("needs MFA when the person enrolled it", async () => {
    enable();
    const res = await session(newUser()).set("x-test-mfa", "required");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("mfa_verification_required");
    expect(requests).toEqual([]);
  });

  it("answers the generic 500 when the homeserver fails, with none of its text", async () => {
    enable();
    failing = true;
    const res = await session(newUser());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      code: "internal_error",
      detail: "Something went wrong. Please try again.",
      request_id: expect.any(String),
    });
    expect(logged.some((line) => line.includes("homeserver call failed during provisioning"))).toBe(true);
    expectNoSecrets([...logged, JSON.stringify(res.body)]);
    // The next call, with the homeserver back, provisions the same row.
    failing = false;
    const retry = await session(memory.rows()[0].owner_user_id!);
    expect(retry.status).toBe(200);
    expect(memory.rows()).toHaveLength(1);
  });

  it("refuses with 409 when the localpart belongs to an account it did not create", async () => {
    enable();
    const user = newUser();
    const draws: string[] = [];
    // Make the homeserver already hold whatever localpart the bridge picks next.
    const insert = memory.store.insertProvisioning;
    memory.store.insertProvisioning = async (account) => {
      accounts.set(account.localpart, { password: "x", devices: ["JWT"], creation: Math.floor(Date.now() / 1000) - 3600 });
      draws.push(account.localpart);
      return insert(account);
    };
    const res = await session(user);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ code: "chat_identity_blocked", detail: "Chat cannot be set up for this account. Contact your administrator." });
    expect(memory.rows()[0].state).toBe("conflict");
    expect(accounts.get(draws[0])!.devices).toEqual(["JWT"]);
    expect(logged.some((line) => line.includes("ALERT localpart collision"))).toBe(true);
    expectNoSecrets([...logged, JSON.stringify(res.body)]);
  });

  it("is rate limited per account", async () => {
    enable();
    const busy = newUser();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) statuses.push((await session(busy)).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect((await session(newUser())).status).toBe(200);
    expect(requests.filter((r) => r === "POST /_synapse/admin/v1/register")).toHaveLength(2);
  });

  it("counts requests that stop at the MFA check against the same limit", async () => {
    enable();
    const user = newUser();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) statuses.push((await session(user).set("x-test-mfa", "required")).status);
    expect(statuses.slice(0, 10).every((s) => s === 403)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("never writes a token or a secret to the logs", async () => {
    enable();
    const user = newUser();
    const tokens = [(await session(user)).body.login_token, (await session(user)).body.login_token];
    failing = true;
    await session(newUser());
    expect(logged.length).toBeGreaterThan(0);
    expectNoSecrets(logged, tokens);
  });
});

describe("GET /matrix/account", () => {
  it("says the bridge is off, without provisioning", async () => {
    const res = await request(app).get("/matrix/account").set("x-test-user", newUser());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false });
  });

  it("reports the caller's state and never provisions or mints", async () => {
    enable();
    const user = newUser();
    const before = await request(app).get("/matrix/account").set("x-test-user", user);
    expect(before.headers["cache-control"]).toBe("no-store");
    expect(before.body).toEqual({
      enabled: true,
      server_name: "home-a.test",
      homeserver_base_url: "https://matrix.example.test",
      user_id: null,
      state: "none",
    });
    expect(requests).toEqual([]);
    expect(memory.rows()).toEqual([]);
    const created = await session(user);
    const after = await request(app).get("/matrix/account").set("x-test-user", user);
    expect(after.body).toMatchObject({ state: "active", user_id: created.body.user_id });
    expect(JSON.stringify(after.body)).not.toContain("token");
  });

  it("needs a signed-in caller", async () => {
    expect((await request(app).get("/matrix/account")).status).toBe(401);
  });
});


describe("GET and PUT /matrix/handle", () => {
  it("requires a signed-in caller and is inert while the bridge is off", async () => {
    expect((await request(app).get("/matrix/handle")).status).toBe(401);
    const user = newUser();
    const res = await chat(user);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("chat_identity_unavailable");
    expect((await saveHandle(user, "alice")).status).toBe(404);
  });

  it("reads null, claims a normalized unique handle, and reports conflicts/validation", async () => {
    enable();
    const alice = newUser();
    const bob = newUser();
    const empty = await chat(alice);
    expect(empty.status).toBe(200);
    expect(empty.headers["cache-control"]).toBe("no-store");
    expect(empty.body).toEqual({ handle: null, server_name: "home-a.test" });

    const saved = await saveHandle(alice, "@Alice");
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ handle: "alice", server_name: "home-a.test" });
    expect((await chat(alice)).body).toEqual({ handle: "alice", server_name: "home-a.test" });

    const taken = await saveHandle(bob, "alice");
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe("chat_handle_taken");
    const invalid = await saveHandle(bob, "ab");
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("invalid_chat_handle");
    const unconfirmed = await request(app).put("/matrix/handle").set("x-test-user", bob).set("x-test-unconfirmed", "1").send({ handle: "bob" });
    expect(unconfirmed.status).toBe(403);
    expect(unconfirmed.body.code).toBe("email_unconfirmed");
  });
});

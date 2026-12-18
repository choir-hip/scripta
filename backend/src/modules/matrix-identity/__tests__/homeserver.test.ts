// The homeserver client against a stub HTTP server that checks what Synapse
// checks: the shared-secret registration MAC, the bearer tokens, the routes.
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHomeserverAdmin, describeHomeserverFailure, registrationMac } from "../matrixIdentity.homeserver";

const SHARED_SECRET = "shared-secret-for-registration-0123456789";
const ADMIN_TOKEN = "syt_admin_token_value";
const LEAK = "db password hunter2 at /var/lib/synapse";

type Seen = { method: string; url: string; authorization?: string; body: Record<string, unknown> | null };
let seen: Seen[] = [];
let mode: "normal" | "in_use" | "error500" | "slow" | "garbage" | "forbidden" = "normal";
const nonces = new Set<string>();
let server: http.Server;
let base = "";

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      const url = req.url ?? "";
      seen.push({ method: req.method ?? "", url, authorization: req.headers.authorization, body });
      if (mode === "slow") return void setTimeout(() => send(res, 200, {}), 2_000);
      if (mode === "garbage") return void send(res, 200, "<html>not json</html>");
      if (mode === "error500") return void send(res, 500, { errcode: "M_UNKNOWN", error: LEAK });
      if (url === "/_synapse/admin/v1/register" && req.method === "GET") {
        const nonce = crypto.randomBytes(16).toString("hex");
        nonces.add(nonce);
        return void send(res, 200, { nonce });
      }
      if (url === "/_synapse/admin/v1/register" && req.method === "POST") {
        const { nonce, username, password, admin, mac } = body as Record<string, string | boolean>;
        if (!nonces.delete(String(nonce))) return void send(res, 400, { errcode: "M_UNKNOWN", error: "unrecognised nonce" });
        const want = crypto
          .createHmac("sha1", SHARED_SECRET)
          .update(`${nonce}\0${username}\0${password}\0${admin ? "admin" : "notadmin"}`)
          .digest("hex");
        if (want !== mac) return void send(res, 403, { errcode: "M_FORBIDDEN", error: `HMAC incorrect ${LEAK}` });
        if (mode === "in_use") return void send(res, 400, { errcode: "M_USER_IN_USE", error: `User ID already taken. ${LEAK}` });
        return void send(res, 200, { user_id: `@${username}:home-a.test`, access_token: "syt_registration", device_id: "REGDEVICE" });
      }
      if (url === "/_matrix/client/v3/logout") {
        return void (req.headers.authorization === "Bearer syt_registration"
          ? send(res, 200, {})
          : send(res, 401, { errcode: "M_UNKNOWN_TOKEN", error: LEAK }));
      }
      if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) return void send(res, 401, { errcode: "M_MISSING_TOKEN", error: LEAK });
      if (mode === "forbidden") return void send(res, 403, { errcode: "M_FORBIDDEN", error: LEAK });
      if (url === "/_matrix/client/v3/keys/query" && req.method === "POST") {
        const who = Object.keys((body?.device_keys as Record<string, unknown>) ?? {})[0] ?? "";
        if (who === "@broken:home-a.test") return void send(res, 200, { failures: {} });
        if (who === "@plain:home-a.test") return void send(res, 200, { device_keys: { [who]: {} }, failures: {} });
        if (who === "@signed:home-a.test") {
          return void send(res, 200, {
            device_keys: { [who]: {} },
            master_keys: { [who]: { user_id: who, usage: ["master"], keys: {} } },
            failures: {},
          });
        }
        return void send(res, 200, {
          device_keys: { [who]: { AAA: { device_id: "AAA" }, BBB: { device_id: "BBB" } } },
          master_keys: {},
          self_signing_keys: {},
          failures: {},
        });
      }
      const user = /^\/_synapse\/admin\/v2\/users\/([^/]+)(\/devices|\/delete_devices)?$/.exec(url);
      if (user && decodeURIComponent(user[1]) === "@missing:home-a.test") {
        return void send(res, 404, { errcode: "M_NOT_FOUND", error: "User not found" });
      }
      if (user && !user[2]) {
        return void send(res, 200, {
          name: decodeURIComponent(user[1]),
          admin: false,
          deactivated: false,
          erased: false,
          locked: false,
          suspended: true,
          shadow_banned: false,
          is_guest: false,
          appservice_id: null,
          user_type: null,
          creation_ts: 1_800_000_000,
        });
      }
      if (user?.[2] === "/devices") return void send(res, 200, { devices: [{ device_id: "AAA" }, { device_id: "BBB" }], total: 2 });
      if (user?.[2] === "/delete_devices") return void send(res, 200, {});
      const room = /^\/_synapse\/admin\/v1\/rooms\/([^/]+)\/members$/.exec(url);
      if (room && req.method === "GET") {
        const roomId = decodeURIComponent(room[1]);
        if (roomId === "!missing:home-a.test") {
          return void send(res, 404, { errcode: "M_NOT_FOUND", error: "Room not found" });
        }
        if (roomId === "!broken:home-a.test") {
          return void send(res, 200, { members: "not-an-array" });
        }
        return void send(res, 200, {
          members: ["@u1:home-a.test", "@u2:home-a.test"],
          total: 2,
        });
      }
      send(res, 404, { errcode: "M_UNRECOGNIZED", error: "Unrecognized request" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  seen = [];
  mode = "normal";
});

const client = (overrides: Partial<Parameters<typeof createHomeserverAdmin>[0]> = {}) =>
  createHomeserverAdmin({ baseUrl: base, registrationSharedSecret: SHARED_SECRET, adminAccessToken: ADMIN_TOKEN, timeoutMs: 1_000, ...overrides });

describe("registrationMac", () => {
  it("is HMAC-SHA1 over nonce, user, password and the admin flag, NUL-separated", () => {
    const expected = crypto.createHmac("sha1", "k").update("n\0u\0p\0notadmin").digest("hex");
    expect(registrationMac({ sharedSecret: "k", nonce: "n", username: "u", password: "p", admin: false })).toBe(expected);
    expect(registrationMac({ sharedSecret: "k", nonce: "n", username: "u", password: "p", admin: true })).toBe(
      crypto.createHmac("sha1", "k").update("n\0u\0p\0admin").digest("hex"),
    );
  });
});

describe("homeserver client", () => {
  it("registers through the nonce flow as a non-admin with the given password", async () => {
    const result = await client().registerUser({ localpart: "pabcdefghijklmnopqrst", password: "pw" });
    expect(result).toEqual({
      ok: true,
      data: { userId: "@pabcdefghijklmnopqrst:home-a.test", accessToken: "syt_registration", deviceId: "REGDEVICE" },
    });
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(["GET /_synapse/admin/v1/register", "POST /_synapse/admin/v1/register"]);
    expect(seen[1].body).toMatchObject({ username: "pabcdefghijklmnopqrst", password: "pw", admin: false });
    expect(seen[1].body).not.toHaveProperty("user_type");
    // Registration needs no admin token, and none is sent.
    expect(seen.every((s) => s.authorization === undefined)).toBe(true);
  });

  it("reports a taken localpart as user_in_use, without the server's text", async () => {
    mode = "in_use";
    const result = await client().registerUser({ localpart: "pabcdefghijklmnopqrst", password: "pw" });
    expect(result).toEqual({ ok: false, failure: { kind: "user_in_use" } });
  });

  it("fails cleanly with a wrong shared secret", async () => {
    const result = await client({ registrationSharedSecret: "wrong" }).registerUser({ localpart: "p", password: "pw" });
    expect(result).toEqual({ ok: false, failure: { kind: "rejected", status: 403, errcode: "M_FORBIDDEN" } });
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  it("never passes on error text or bodies from a failing homeserver", async () => {
    mode = "error500";
    const results = [
      await client().registerUser({ localpart: "p", password: "pw" }),
      await client().getUser("@pabcdefghijklmnopqrst:home-a.test"),
      await client().logout("syt_registration"),
    ];
    for (const result of results) {
      expect(result).toEqual({ ok: false, failure: { kind: "server_error", status: 500 } });
      expect(JSON.stringify(result)).not.toContain("hunter2");
    }
    expect(describeHomeserverFailure({ kind: "rejected", status: 403, errcode: "M_FORBIDDEN" })).toEqual({
      kind: "rejected",
      status: 403,
      errcode: "M_FORBIDDEN",
    });
  });

  it("treats an unparseable success as an invalid response", async () => {
    mode = "garbage";
    expect(await client().getUser("@x:home-a.test")).toEqual({ ok: false, failure: { kind: "invalid_response" } });
  });

  it("gives up at its deadline", async () => {
    mode = "slow";
    const result = await client({ timeoutMs: 1_000 }).getUser("@x:home-a.test");
    expect(result).toEqual({ ok: false, failure: { kind: "unreachable", reason: "timeout" } });
  });

  it("reports an unreachable homeserver", async () => {
    const result = await client({ baseUrl: "http://127.0.0.1:1" }).getUser("@x:home-a.test");
    expect(result).toEqual({ ok: false, failure: { kind: "unreachable", reason: "network" } });
  });

  it("logs out the registration device with its own token", async () => {
    expect(await client().logout("syt_registration")).toEqual({ ok: true, data: null });
    expect(seen[0]).toMatchObject({ method: "POST", url: "/_matrix/client/v3/logout", authorization: "Bearer syt_registration" });
    expect((await client().logout("other")).ok).toBe(false);
  });

  it("looks a user up with the admin token and reads the creation time in seconds", async () => {
    const result = await client().getUser("@pabcdefghijklmnopqrst:home-a.test");
    expect(result).toEqual({
      ok: true,
      data: {
        admin: false,
        deactivated: false,
        erased: false,
        locked: false,
        suspended: true,
        shadowBanned: false,
        isGuest: false,
        appserviceId: null,
        userType: null,
        creationTimeMs: 1_800_000_000_000,
      },
    });
    expect(seen[0]).toMatchObject({
      url: "/_synapse/admin/v2/users/%40pabcdefghijklmnopqrst%3Ahome-a.test",
      authorization: `Bearer ${ADMIN_TOKEN}`,
    });
    expect(await client().getUser("@missing:home-a.test")).toEqual({ ok: false, failure: { kind: "not_found" } });
  });

  it("maps a refused admin call to rejected", async () => {
    mode = "forbidden";
    expect(await client().getUser("@x:home-a.test")).toEqual({ ok: false, failure: { kind: "rejected", status: 403, errcode: "M_FORBIDDEN" } });
  });

  it("lists and deletes devices with the admin token", async () => {
    expect(await client().listDevices("@u:home-a.test")).toEqual({ ok: true, data: ["AAA", "BBB"] });
    expect(await client().deleteDevices("@u:home-a.test", ["AAA"])).toEqual({ ok: true, data: null });
    expect(seen[1]).toMatchObject({
      method: "POST",
      url: "/_synapse/admin/v2/users/%40u%3Ahome-a.test/delete_devices",
      body: { devices: ["AAA"] },
    });
    seen = [];
    expect(await client().deleteDevices("@u:home-a.test", [])).toEqual({ ok: true, data: null });
    expect(seen).toEqual([]);
  });

  it("reads an account's published keys with the admin token", async () => {
    expect(await client().queryKeys("@u:home-a.test")).toEqual({ ok: true, data: { deviceKeyCount: 2, crossSigning: false } });
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "/_matrix/client/v3/keys/query",
      authorization: `Bearer ${ADMIN_TOKEN}`,
      body: { device_keys: { "@u:home-a.test": [] } },
    });
    expect(await client().queryKeys("@plain:home-a.test")).toEqual({ ok: true, data: { deviceKeyCount: 0, crossSigning: false } });
    expect(await client().queryKeys("@signed:home-a.test")).toEqual({ ok: true, data: { deviceKeyCount: 0, crossSigning: true } });
    // An answer without a device_keys section is not read as "no keys".
    expect(await client().queryKeys("@broken:home-a.test")).toEqual({ ok: false, failure: { kind: "invalid_response" } });
  });

  it("lists room members with the admin token and maps failures safely", async () => {
    expect(await client().listRoomMembers("!room:home-a.test")).toEqual({
      ok: true,
      data: ["@u1:home-a.test", "@u2:home-a.test"],
    });
    expect(seen[0]).toMatchObject({
      method: "GET",
      url: "/_synapse/admin/v1/rooms/!room%3Ahome-a.test/members",
      authorization: `Bearer ${ADMIN_TOKEN}`,
    });
    expect(await client().listRoomMembers("!missing:home-a.test")).toEqual({
      ok: false,
      failure: { kind: "not_found" },
    });
    expect(await client().listRoomMembers("!broken:home-a.test")).toEqual({
      ok: false,
      failure: { kind: "invalid_response" },
    });
    mode = "error500";
    const errRes = await client().listRoomMembers("!room:home-a.test");
    expect(errRes).toEqual({ ok: false, failure: { kind: "server_error", status: 500 } });
    expect(JSON.stringify(errRes)).not.toContain("hunter2");
  });

  it("updates a display name through the admin user route without passing error text", async () => {
    expect(await client().setDisplayName("@pabcdefghijklmnopqrst:home-a.test", "yusef")).toEqual({
      ok: true,
      data: null,
    });
    expect(seen[0]).toMatchObject({
      method: "PUT",
      url: "/_synapse/admin/v2/users/%40pabcdefghijklmnopqrst%3Ahome-a.test",
      authorization: `Bearer ${ADMIN_TOKEN}`,
      body: { displayname: "yusef" },
    });
    mode = "error500";
    const failedRes = await client().setDisplayName("@pabcdefghijklmnopqrst:home-a.test", "yusef");
    expect(failedRes).toEqual({ ok: false, failure: { kind: "server_error", status: 500 } });
    expect(JSON.stringify(failedRes)).not.toContain("hunter2");
  });

  it("has no way to use the admin 'log in as user' route", () => {
    const methods = Object.keys(client()).sort();
    expect(methods).toEqual([
      "adminUserId",
      "deactivateUser",
      "deleteDevices",
      "ensureAdminCrossSigning",
      "getUser",
      "listDeviceDetails",
      "listDevices",
      "listRoomMembers",
      "logout",
      "queryKeys",
      "registerUser",
      "setDisplayName",
      "uiaPasswordStage",
    ]);
  });
});

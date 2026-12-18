// A small client for the homeserver calls the bridge makes with its own
// credentials: shared-secret registration, logging out the device that
// registration creates, the admin lookups provisioning needs, a person's
// device list and device deletion, deactivation with erase, and completing
// the password stage of an identity-reset challenge (see uiaPasswordStage).
//
// Rules it keeps:
// - Every request has a deadline (AbortSignal.timeout).
// - A failure is a typed value: never the homeserver's `error` text, never a
//   response body, never a URL with a secret in it. A Matrix `errcode` is
//   kept only when it has the M_UPPER_CASE shape (a code, like a SQLSTATE),
//   for decisions and logs; it is never sent to a browser.
// - It never uses the admin "log in as user" route
//   (`POST /_synapse/admin/v1/users/<id>/login`). That token has no device,
//   outlives the user's own logout and even deactivation with erase, and the
//   bridge must never hold one for a person. There is deliberately no method
//   for it.
// - It lives in this module, not lib/: no other module calls the homeserver.
import crypto from "node:crypto";

export type HomeserverFailure =
  | { kind: "user_in_use" }
  | { kind: "not_found" }
  | { kind: "rejected"; status: number; errcode: string | null }
  | { kind: "server_error"; status: number }
  | { kind: "unreachable"; reason: "timeout" | "network" }
  | { kind: "invalid_response" };

export type HomeserverResult<T> = { ok: true; data: T } | { ok: false; failure: HomeserverFailure };

export interface RegisteredUser {
  userId: string;
  accessToken: string;
  deviceId: string;
}

/** What provisioning reads of an existing account (Synapse admin API v2 user). */
export interface HomeserverUser {
  admin: boolean;
  deactivated: boolean;
  erased: boolean;
  locked: boolean;
  suspended: boolean;
  shadowBanned: boolean;
  isGuest: boolean;
  appserviceId: string | null;
  userType: string | null;
  /** Creation time in milliseconds since the epoch, or null when not reported. */
  creationTimeMs: number | null;
}

/** One of an account's devices, as the admin device list reports it. */
export interface HomeserverDevice {
  deviceId: string;
  displayName: string | null;
  /** Last activity in milliseconds since the epoch, or null when never seen. */
  lastSeenTs: number | null;
}

/**
 * Where a user-interactive-auth session for replacing cross-signing keys
 * stands, as seen from a request made with the admin service account's own
 * token on the same route:
 * - open: a session on that route, password stage not completed;
 * - completed: its password stage is completed (for some account);
 * - other_operation: the session belongs to another route (Synapse refuses
 *   to use it here), so nothing was or will be submitted to it;
 * - unknown_session: no such session;
 * - wrong_password: the submitted password was refused;
 * - not_challenged: the request needed no interactive auth at all.
 */
export type UiaSessionState =
  | "open"
  | "completed"
  | "other_operation"
  | "unknown_session"
  | "wrong_password"
  | "not_challenged";

/** What the homeserver publishes of an account's end-to-end keys. */
export interface PublishedKeys {
  /** Devices with uploaded device keys. */
  deviceKeyCount: number;
  /** Whether any cross-signing key (master, self-signing, user-signing) is published. */
  crossSigning: boolean;
}

export interface HomeserverAdmin {
  /** Shared-secret registration of a non-admin account with a re-authentication-only password. */
  registerUser(args: { localpart: string; password: string; displayname?: string }): Promise<HomeserverResult<RegisteredUser>>;
  /** Log out (and so delete) the device behind `accessToken`. */
  logout(accessToken: string): Promise<HomeserverResult<null>>;
  getUser(userId: string): Promise<HomeserverResult<HomeserverUser>>;
  listDevices(userId: string): Promise<HomeserverResult<string[]>>;
  deleteDevices(userId: string, deviceIds: string[]): Promise<HomeserverResult<null>>;
  /** The account's published keys, read with the admin service account's own token (`/keys/query`). */
  queryKeys(userId: string): Promise<HomeserverResult<PublishedKeys>>;
  /** The account's devices with display name and last activity (admin API). */
  listDeviceDetails(userId: string): Promise<HomeserverResult<HomeserverDevice[]>>;
  /** Admin deactivation with erase. Repeating it on a deactivated account succeeds. */
  deactivateUser(userId: string): Promise<HomeserverResult<null>>;
  /** Update an account's profile display name (the server-local handle) with the admin token. */
  setDisplayName(userId: string, displayname: string): Promise<HomeserverResult<null>>;
  /** Admin list of joined Matrix user IDs in a room (`/_synapse/admin/v1/rooms/:roomId/members`). */
  listRoomMembers(roomId: string): Promise<HomeserverResult<string[]>>;
  /** The admin service account's own user id. */
  adminUserId(): Promise<HomeserverResult<string>>;
  /**
   * Give the admin service account a cross-signing master key if it has
   * none (a first upload needs no interactive auth). The private half is
   * discarded: the key exists only so the account's own requests to the
   * signing-key route reach Synapse's interactive-auth check
   * (uiaPasswordStage). The admin account is never in a room.
   */
  ensureAdminCrossSigning(adminUserId: string): Promise<HomeserverResult<null>>;
  /**
   * Read (password omitted) or complete (password given) the password stage
   * of the interactive-auth session `session` on
   * `POST /_matrix/client/v3/keys/device_signing/upload`, using the admin
   * service account's own token. Synapse 1.167 checks only that the session
   * was opened on this route and method; it records which user created the
   * session but does not compare it on this path. It records a completed
   * stage on the session BEFORE it compares the authenticated user with the
   * requester, and that comparison is the real binding: the stage is
   * recorded for the account whose password was given (and this request
   * itself is refused as "another user"); that account's own client then
   * repeats its upload with the session and succeeds, and anyone else's is
   * refused. A session opened on any other route is refused before the
   * password is even checked. Neither the person's access token nor the
   * password leaves the backend.
   *
   * A "read" is not free of effects. Synapse stores each request's body and
   * the requester's address and user agent on the session, so every call
   * replaces the session's stored body with this request's (a throwaway key
   * for the admin account) and records the backend's address. That is
   * harmless: the upload that finally succeeds uses its own body, not the
   * stored one. And while the admin account has no master key yet, this
   * request is a first upload, which needs no interactive auth: it would
   * simply PUBLISH the throwaway key and touch no session (`not_challenged`).
   * So callers run ensureAdminCrossSigning first.
   */
  uiaPasswordStage(args: {
    adminUserId: string;
    session: string;
    user?: { userId: string; password: string };
  }): Promise<HomeserverResult<UiaSessionState>>;
}

export interface HomeserverAdminOptions {
  /** How this process reaches the homeserver; never a browser-facing URL. */
  baseUrl: string;
  registrationSharedSecret: string;
  adminAccessToken: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

const ERRCODE = /^M_[A-Z_]{1,64}$/;

type Json = Record<string, unknown>;

/**
 * The MAC Synapse and Tuwunel check on shared-secret registration:
 * HMAC-SHA1 over nonce, username, password and "admin"/"notadmin", each
 * separated by a NUL byte (the same construction as infra/matrix-local/add-user.sh).
 */
export function registrationMac(args: {
  sharedSecret: string;
  nonce: string;
  username: string;
  password: string;
  admin: boolean;
}): string {
  return crypto
    .createHmac("sha1", args.sharedSecret)
    .update(`${args.nonce}\0${args.username}\0${args.password}\0${args.admin ? "admin" : "notadmin"}`, "utf8")
    .digest("hex");
}

function asObject(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

export function createHomeserverAdmin(options: HomeserverAdminOptions): HomeserverAdmin {
  const base = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? fetch;

  type Sent = { ok: true; status: number; body: Json | null } | { ok: false; failure: HomeserverFailure };

  async function send(
    method: "GET" | "POST" | "PUT",
    path: string,
    { body, bearer }: { body?: Json; bearer?: string } = {},
  ): Promise<Sent> {
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      const name = (error as { name?: unknown } | null)?.name;
      return {
        ok: false,
        failure: { kind: "unreachable", reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" },
      };
    }
    let parsed: Json | null = null;
    try {
      parsed = asObject(await response.json());
    } catch {
      parsed = null;
    }
    return { ok: true, status: response.status, body: parsed };
  }

  const errcodeOf = (body: Json | null): string | null =>
    typeof body?.errcode === "string" && ERRCODE.test(body.errcode) ? body.errcode : null;

  async function call(
    method: "GET" | "POST" | "PUT",
    path: string,
    init: { body?: Json; bearer?: string } = {},
  ): Promise<HomeserverResult<Json>> {
    const sent = await send(method, path, init);
    if (!sent.ok) return sent;
    const { status, body: parsed } = sent;
    if (status >= 200 && status < 300) {
      return parsed ? { ok: true, data: parsed } : { ok: false, failure: { kind: "invalid_response" } };
    }
    const errcode = errcodeOf(parsed);
    if (errcode === "M_USER_IN_USE") return { ok: false, failure: { kind: "user_in_use" } };
    // Only Synapse's own answer counts as "no such thing". A bare 404 (a
    // reverse proxy that blocks /_synapse/admin, a wrong base URL) is a
    // refusal: treating it as "gone" would let account deletion mark a live
    // chat account closed.
    if (status === 404 && errcode === "M_NOT_FOUND") {
      return { ok: false, failure: { kind: "not_found" } };
    }
    if (status >= 500) return { ok: false, failure: { kind: "server_error", status } };
    return { ok: false, failure: { kind: "rejected", status, errcode } };
  }

  const admin = { bearer: options.adminAccessToken };
  const userPath = (userId: string) => encodeURIComponent(userId);

  const client: HomeserverAdmin = {
    async registerUser({ localpart, password, displayname }) {
      const nonceResult = await call("GET", "/_synapse/admin/v1/register");
      if (!nonceResult.ok) return nonceResult;
      const nonce = nonceResult.data.nonce;
      if (typeof nonce !== "string" || !nonce) return { ok: false, failure: { kind: "invalid_response" } };
      const result = await call("POST", "/_synapse/admin/v1/register", {
        body: {
          nonce,
          username: localpart,
          password,
          admin: false,
          ...(displayname !== undefined ? { displayname } : {}),
          mac: registrationMac({
            sharedSecret: options.registrationSharedSecret,
            nonce,
            username: localpart,
            password,
            admin: false,
          }),
        },
      });
      if (!result.ok) return result;
      const { user_id: userId, access_token: accessToken, device_id: deviceId } = result.data;
      if (typeof userId !== "string" || typeof accessToken !== "string" || typeof deviceId !== "string") {
        return { ok: false, failure: { kind: "invalid_response" } };
      }
      return { ok: true, data: { userId, accessToken, deviceId } };
    },

    async logout(accessToken) {
      const result = await call("POST", "/_matrix/client/v3/logout", { body: {}, bearer: accessToken });
      return result.ok ? { ok: true, data: null } : result;
    },

    async getUser(userId) {
      const result = await call("GET", `/_synapse/admin/v2/users/${userPath(userId)}`, admin);
      if (!result.ok) return result;
      const data = result.data;
      const creation = typeof data.creation_ts === "number" && Number.isFinite(data.creation_ts) ? data.creation_ts : null;
      return {
        ok: true,
        data: {
          admin: data.admin === true || data.admin === 1,
          deactivated: data.deactivated === true || data.deactivated === 1,
          erased: data.erased === true,
          locked: data.locked === true,
          suspended: data.suspended === true,
          shadowBanned: data.shadow_banned === true || data.shadow_banned === 1,
          isGuest: data.is_guest === true || data.is_guest === 1,
          appserviceId: typeof data.appservice_id === "string" ? data.appservice_id : null,
          userType: typeof data.user_type === "string" ? data.user_type : null,
          // Synapse stores and reports seconds; accept milliseconds too.
          creationTimeMs: creation === null ? null : creation < 1e11 ? creation * 1000 : creation,
        },
      };
    },

    async listDevices(userId) {
      const result = await call("GET", `/_synapse/admin/v2/users/${userPath(userId)}/devices`, admin);
      if (!result.ok) return result;
      const devices = result.data.devices;
      if (!Array.isArray(devices)) return { ok: false, failure: { kind: "invalid_response" } };
      const ids = devices.map((device) => asObject(device)?.device_id);
      if (!ids.every((id): id is string => typeof id === "string")) {
        return { ok: false, failure: { kind: "invalid_response" } };
      }
      return { ok: true, data: ids };
    },

    async deleteDevices(userId, deviceIds) {
      if (deviceIds.length === 0) return { ok: true, data: null };
      const result = await call("POST", `/_synapse/admin/v2/users/${userPath(userId)}/delete_devices`, {
        ...admin,
        body: { devices: deviceIds },
      });
      return result.ok ? { ok: true, data: null } : result;
    },

    async queryKeys(userId) {
      const result = await call("POST", "/_matrix/client/v3/keys/query", {
        ...admin,
        body: { device_keys: { [userId]: [] } },
      });
      if (!result.ok) return result;
      const section = (name: string) => asObject(result.data[name]);
      const devices = asObject(section("device_keys")?.[userId]);
      if (!section("device_keys")) return { ok: false, failure: { kind: "invalid_response" } };
      const crossSigning = ["master_keys", "self_signing_keys", "user_signing_keys"].some(
        (name) => asObject(section(name)?.[userId]) !== null,
      );
      return { ok: true, data: { deviceKeyCount: devices ? Object.keys(devices).length : 0, crossSigning } };
    },

    async listDeviceDetails(userId) {
      const result = await call("GET", `/_synapse/admin/v2/users/${userPath(userId)}/devices`, admin);
      if (!result.ok) return result;
      const devices = result.data.devices;
      if (!Array.isArray(devices)) return { ok: false, failure: { kind: "invalid_response" } };
      const out: HomeserverDevice[] = [];
      for (const entry of devices) {
        const device = asObject(entry);
        if (!device || typeof device.device_id !== "string") return { ok: false, failure: { kind: "invalid_response" } };
        const seen = device.last_seen_ts;
        out.push({
          deviceId: device.device_id,
          displayName: typeof device.display_name === "string" ? device.display_name : null,
          lastSeenTs: typeof seen === "number" && Number.isFinite(seen) ? seen : null,
        });
      }
      return { ok: true, data: out };
    },

    async deactivateUser(userId) {
      const result = await call("POST", `/_synapse/admin/v1/deactivate/${userPath(userId)}`, { ...admin, body: { erase: true } });
      return result.ok ? { ok: true, data: null } : result;
    },

    async setDisplayName(userId, displayname) {
      const result = await call("PUT", `/_synapse/admin/v2/users/${userPath(userId)}`, { ...admin, body: { displayname } });
      return result.ok ? { ok: true, data: null } : result;
    },

    async listRoomMembers(roomId) {
      const result = await call("GET", `/_synapse/admin/v1/rooms/${encodeURIComponent(roomId)}/members`, admin);
      if (!result.ok) return result;
      const members = result.data.members;
      if (!Array.isArray(members) || !members.every((entry): entry is string => typeof entry === "string")) {
        return { ok: false, failure: { kind: "invalid_response" } };
      }
      return { ok: true, data: members };
    },

    async adminUserId() {
      const result = await call("GET", "/_matrix/client/v3/account/whoami", admin);
      if (!result.ok) return result;
      const userId = result.data.user_id;
      return typeof userId === "string" && userId.startsWith("@")
        ? { ok: true, data: userId }
        : { ok: false, failure: { kind: "invalid_response" } };
    },

    async ensureAdminCrossSigning(adminUserId) {
      const keys = await client.queryKeys(adminUserId);
      if (!keys.ok) return keys;
      if (keys.data.crossSigning) return { ok: true, data: null };
      const result = await call("POST", SIGNING_KEY_UPLOAD, { ...admin, body: throwawayMasterKey(adminUserId) });
      return result.ok ? { ok: true, data: null } : result;
    },

    async uiaPasswordStage({ adminUserId, session, user }) {
      const auth: Json = user
        ? {
            type: "m.login.password",
            session,
            identifier: { type: "m.id.user", user: user.userId },
            password: user.password,
          }
        : { session };
      // A fresh key every time, so the request always differs from what the
      // admin account has published and reaches the interactive-auth check.
      const sent = await send("POST", SIGNING_KEY_UPLOAD, { ...admin, body: { ...throwawayMasterKey(adminUserId), auth } });
      if (!sent.ok) return sent;
      const { status, body } = sent;
      const errcode = errcodeOf(body);
      if (status >= 200 && status < 300) return { ok: true, data: "not_challenged" };
      if (status === 400) return { ok: true, data: "unknown_session" };
      if (status === 401) {
        const completed = Array.isArray(body?.completed) ? body.completed : [];
        if (completed.includes("m.login.password")) return { ok: true, data: "completed" };
        if (errcode === "M_FORBIDDEN") return { ok: true, data: "wrong_password" };
        if (Array.isArray(body?.flows)) return { ok: true, data: "open" };
        return { ok: false, failure: { kind: "rejected", status, errcode } };
      }
      if (status === 403) {
        // M_FORBIDDEN: the session's stage is complete for an account that
        // is not the requester (Synapse's "Invalid auth"). M_UNKNOWN: the
        // session was opened on another route.
        if (errcode === "M_FORBIDDEN") return { ok: true, data: "completed" };
        if (errcode === "M_UNKNOWN") return { ok: true, data: "other_operation" };
        return { ok: false, failure: { kind: "rejected", status, errcode } };
      }
      if (status >= 500) return { ok: false, failure: { kind: "server_error", status } };
      return { ok: false, failure: { kind: "rejected", status, errcode } };
    },
  };
  return client;
}

const SIGNING_KEY_UPLOAD = "/_matrix/client/v3/keys/device_signing/upload";

/** A cross-signing master key for `userId` whose private half is thrown away at once. */
function throwawayMasterKey(userId: string): Json {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const key = raw.toString("base64").replace(/=+$/, "");
  return { master_key: { user_id: userId, usage: ["master"], keys: { [`ed25519:${key}`]: key } } };
}

/** The loggable shape of a failure: kind, status and code only. */
export function describeHomeserverFailure(failure: HomeserverFailure): Record<string, string | number> {
  const out: Record<string, string | number> = { kind: failure.kind };
  if ("status" in failure) out.status = failure.status;
  if ("errcode" in failure && failure.errcode) out.errcode = failure.errcode;
  if ("reason" in failure) out.reason = failure.reason;
  return out;
}

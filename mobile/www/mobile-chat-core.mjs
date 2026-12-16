// Pure-ESM mobile chat core for the signed local Capacitor bundle.
//
// Zero Node-only imports, zero WebAssembly fallbacks, zero hardcoded default
// server URLs, and zero remote code loading. Uses the native Capacitor
// `ChatCrypto` plugin exclusively for end-to-end encryption over
// `x.megolm.v1.aes-sha2.olm-mlkem768`.

import {
  clearSavedOrgServerUrl,
  normalizeOrgServerUrl,
  resolveNativeChatCrypto,
} from "./server-select.mjs";

export const HYBRID_ROOM_ALGORITHM = "x.megolm.v1.aes-sha2.olm-mlkem768";
export const ARTIFACT_EMBED_EVENT_TYPE = "x.artifact.embed";
export const MOBILE_SESSION_STORAGE_KEY = "chat_mobile_session_v1";
export const MOBILE_PASS_STORAGE_KEY = "chat_mobile_store_pass_v1";

const PERSON_LOCALPART_RE = /^p[a-z2-7]{20}$/;
const AGENT_LOCALPART_RE = /^a[a-z2-7]{20}$/;
const MATRIX_USER_ID_RE = /^@[a-z0-9._=\-/+]+:[a-z0-9.-]+(?::\d{1,5})?$/i;

const VALID_EMBED_KINDS = new Set([
  "document",
  "image",
  "video",
  "audio",
  "interactive_code",
  "external",
]);

const EMBED_MIME_ALLOWLIST = {
  document: new Set(["application/pdf", "text/markdown", "text/plain", "text/html"]),
  image: new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]),
  video: new Set(["video/mp4", "video/webm", "video/quicktime"]),
  audio: new Set(["audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg"]),
  interactive_code: new Set(["text/html"]),
};
const ALL_EMBED_MIMES = new Set(
  Object.values(EMBED_MIME_ALLOWLIST).flatMap((set) => [...set]),
);

const EMBED_TOP_KEYS = [
  "v",
  "kind",
  "url",
  "title",
  "mime_type",
  "version",
  "access",
  "size_bytes",
  "agent_attribution",
];
const EMBED_TOP_KEY_SET = new Set(EMBED_TOP_KEYS);
const EMBED_VERSION_KEYS = ["n", "living"];
const EMBED_ATTR_KEYS = ["principal", "on_behalf_of", "runtime"];
const VISIBLE_ASCII_RE = /^[\x21-\x7e]+$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DISALLOWED_TITLE_RE =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/;

export class MobileChatError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = "MobileChatError";
    this.code = code;
    this.status = status;
  }
}

export function isMatrixUserId(value) {
  return typeof value === "string" && value.length <= 255 && MATRIX_USER_ID_RE.test(value);
}

export function isAgentUserId(userId) {
  if (!isMatrixUserId(userId)) return false;
  const colon = userId.indexOf(":");
  return AGENT_LOCALPART_RE.test(userId.slice(1, colon));
}

export function isPersonUserId(userId) {
  if (!isMatrixUserId(userId)) return false;
  const colon = userId.indexOf(":");
  return PERSON_LOCALPART_RE.test(userId.slice(1, colon));
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function checkClosedKeys(obj, required, allowed) {
  for (const key of required) {
    if (!hasOwn(obj, key)) return "missing-field";
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return "extra-field";
  }
  return "ok";
}

function validateEmbedUrl(url, ownOrigin = null) {
  if (typeof url !== "string" || url.length === 0 || url.length > 2048) return "invalid-url";
  if (!VISIBLE_ASCII_RE.test(url) || url.includes("\\") || url.includes("#")) return "invalid-url";
  if (!/^https:\/\//i.test(url)) return "invalid-url";

  const afterScheme = url.slice(8);
  const authority = afterScheme.split(/[/?]/, 1)[0];
  if (!authority || authority.includes("@") || authority.includes("[") || authority.includes("]")) {
    return "invalid-url";
  }
  const colonIdx = authority.indexOf(":");
  if (colonIdx !== -1) {
    if (authority.indexOf(":", colonIdx + 1) !== -1 || authority.slice(colonIdx + 1) !== "443") {
      return "invalid-url";
    }
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "invalid-url";
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host)
  ) {
    return "invalid-url";
  }
  const labels = host.split(".");
  if (labels.length < 2 || host.length > 253 || labels.some((label) => !DNS_LABEL_RE.test(label))) {
    return "invalid-url";
  }
  if (ownOrigin) {
    try {
      if (parsed.origin === new URL(ownOrigin).origin) return "own-origin-url";
    } catch {
      // Ignore invalid ownOrigin option.
    }
  }
  return "ok";
}

/**
 * Closed-schema validator for `x.artifact.embed` payloads matching the web and
 * backend validator (`frontend/src/app/lib/chat/embeds/validateEmbed.ts`).
 */
export function validateArtifactEmbed(content, { sender, ownOrigin = null } = {}) {
  if (!isPlainObject(content)) return { ok: false, reason: "invalid-schema" };
  let serialized;
  try {
    serialized = JSON.stringify(content);
  } catch {
    return { ok: false, reason: "invalid-schema" };
  }
  if (new TextEncoder().encode(serialized).byteLength > 4096) {
    return { ok: false, reason: "content-too-large" };
  }
  if (!hasOwn(content, "v")) return { ok: false, reason: "missing-field" };
  if (content.v !== 1) return { ok: false, reason: "unknown-version" };

  const topKeys = checkClosedKeys(content, EMBED_TOP_KEYS, EMBED_TOP_KEY_SET);
  if (topKeys !== "ok") return { ok: false, reason: topKeys };

  if (typeof content.kind !== "string" || !VALID_EMBED_KINDS.has(content.kind)) {
    return { ok: false, reason: "invalid-kind" };
  }
  const urlStatus = validateEmbedUrl(content.url, ownOrigin);
  if (urlStatus !== "ok") return { ok: false, reason: urlStatus };

  if (content.title !== null) {
    if (
      typeof content.title !== "string" ||
      content.title.length === 0 ||
      DISALLOWED_TITLE_RE.test(content.title) ||
      content.title.trim() !== content.title ||
      content.title.normalize("NFC") !== content.title ||
      [...content.title].length > 80
    ) {
      return { ok: false, reason: "invalid-title" };
    }
  }

  if (content.mime_type !== null) {
    if (typeof content.mime_type !== "string") return { ok: false, reason: "invalid-mime-type" };
    const allowed =
      content.kind === "external" ? ALL_EMBED_MIMES : EMBED_MIME_ALLOWLIST[content.kind];
    if (!allowed.has(content.mime_type)) return { ok: false, reason: "invalid-mime-type" };
  }

  if (!isPlainObject(content.version)) return { ok: false, reason: "invalid-version" };
  const versionKeys = checkClosedKeys(
    content.version,
    EMBED_VERSION_KEYS,
    new Set(EMBED_VERSION_KEYS),
  );
  if (versionKeys !== "ok") return { ok: false, reason: versionKeys };
  const { n, living } = content.version;
  if (n !== null && (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 0x7fffffff)) {
    return { ok: false, reason: "invalid-version" };
  }
  if (typeof living !== "boolean") return { ok: false, reason: "invalid-version" };

  if (content.access !== "open" && content.access !== "gated" && content.access !== null) {
    return { ok: false, reason: "invalid-access" };
  }

  if (
    content.size_bytes !== null &&
    (typeof content.size_bytes !== "number" ||
      !Number.isSafeInteger(content.size_bytes) ||
      content.size_bytes < 0)
  ) {
    return { ok: false, reason: "invalid-size" };
  }

  if (!isPlainObject(content.agent_attribution)) {
    return { ok: false, reason: "invalid-attribution" };
  }
  const attrKeys = checkClosedKeys(
    content.agent_attribution,
    EMBED_ATTR_KEYS,
    new Set(EMBED_ATTR_KEYS),
  );
  if (attrKeys !== "ok") return { ok: false, reason: attrKeys };
  const { principal, on_behalf_of: onBehalfOf, runtime } = content.agent_attribution;
  if (
    !isMatrixUserId(principal) ||
    !isMatrixUserId(onBehalfOf) ||
    (runtime !== "private-agent" && runtime !== "computer")
  ) {
    return { ok: false, reason: "invalid-attribution" };
  }
  if (sender !== undefined && principal !== sender) {
    return { ok: false, reason: "principal-mismatch" };
  }

  return { ok: true, value: content };
}

/**
 * Classifies a decrypted room event following the S6 event-kind rules:
 * - Agent senders may only produce validated `x.artifact.embed` cards; any
 *   agent chat prose (`m.room.message`) or malformed embed fails closed to
 *   `agent-refused` with zero refused body text exposed.
 * - Human senders may only produce `m.room.message` (`msgtype: "m.text"`)
 *   without claiming agent attribution.
 */
export function classifyRoomEvent({ sender, type, content, trust = "unverified", ownOrigin = null }) {
  const safeContent = isPlainObject(content) ? content : {};
  const isAgent = isAgentUserId(sender);

  if (isAgent) {
    if (type !== ARTIFACT_EMBED_EVENT_TYPE) {
      return { kind: "agent-refused", reason: "wrong-type" };
    }
    if (trust !== "verified" && trust !== "unverified") {
      return { kind: "agent-refused", reason: trust || "unknown-device" };
    }
    const validated = validateArtifactEmbed(safeContent, { sender, ownOrigin });
    if (!validated.ok) {
      return { kind: "agent-refused", reason: validated.reason };
    }
    return { kind: "embed", embed: validated.value };
  }

  if (
    type.startsWith("x.artifact") ||
    type.includes("embed") ||
    hasOwn(safeContent, "agent_attribution") ||
    safeContent.msgtype === "m.notice"
  ) {
    return { kind: "agent-refused", reason: "claims-agent" };
  }

  if (type !== "m.room.message") {
    return { kind: "unsupported", type };
  }
  if (safeContent.msgtype !== "m.text" || typeof safeContent.body !== "string") {
    return { kind: "unsupported", type };
  }
  return { kind: "text", body: safeContent.body.slice(0, 65536) };
}

/**
 * Builds a content-free Matrix HTTP pusher configuration (`event_id_only`).
 */
export function buildEventIdOnlyPusher({ gatewayUrl, appId, pushkey, allowLoopbackHttp = false }) {
  const normalizedBase = normalizeOrgServerUrl(gatewayUrl, { allowLoopbackHttp });
  if (typeof appId !== "string" || !appId.trim()) {
    throw new MobileChatError("invalid_argument", "appId is required");
  }
  if (typeof pushkey !== "string" || !pushkey.trim()) {
    throw new MobileChatError("invalid_argument", "pushkey is required");
  }
  const url = normalizedBase.endsWith("/_matrix/push/v1/notify")
    ? normalizedBase
    : `${normalizedBase}/_matrix/push/v1/notify`;
  return {
    kind: "http",
    app_id: appId.trim(),
    pushkey: pushkey.trim(),
    data: {
      url,
      format: "event_id_only",
    },
  };
}

function defaultStorage() {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function defaultPreferences(globalObj = globalThis) {
  const prefs = globalObj?.Capacitor?.Plugins?.Preferences;
  return prefs && typeof prefs.get === "function" ? prefs : null;
}

async function kvRead(key, { storage = defaultStorage(), preferences = defaultPreferences() } = {}) {
  if (preferences) {
    try {
      const res = await preferences.get({ key });
      if (typeof res?.value === "string") return res.value;
    } catch {
      // Fall back to storage.
    }
  }
  if (storage) {
    try {
      return storage.getItem(key);
    } catch {
      return null;
    }
  }
  return null;
}

async function kvWrite(key, value, { storage = defaultStorage(), preferences = defaultPreferences() } = {}) {
  if (preferences) {
    try {
      await preferences.set({ key, value });
    } catch {
      // Mirror to localStorage.
    }
  }
  if (storage) {
    storage.setItem(key, value);
  }
}

async function kvRemove(key, { storage = defaultStorage(), preferences = defaultPreferences() } = {}) {
  if (preferences) {
    try {
      await preferences.remove({ key });
    } catch {
      // Best-effort.
    }
  }
  if (storage) {
    storage.removeItem(key);
  }
}

function randomHex(byteCount = 24) {
  const bytes = new Uint8Array(byteCount);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function storeNameForAccount(userId, deviceId) {
  const safe = `${userId}_${deviceId}`.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  return `chat_${safe}`;
}

export async function readSavedMobileSession(opts = {}) {
  const raw = await kvRead(MOBILE_SESSION_STORAGE_KEY, opts);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.serverUrl !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function saveMobileSession(session, opts = {}) {
  await kvWrite(MOBILE_SESSION_STORAGE_KEY, JSON.stringify(session), opts);
}

export async function clearSavedMobileSession(opts = {}) {
  await kvRemove(MOBILE_SESSION_STORAGE_KEY, opts);
}

async function ensureStorePassphrase(opts = {}) {
  const existing = await kvRead(MOBILE_PASS_STORAGE_KEY, opts);
  if (existing && existing.length >= 32) return existing;
  const fresh = randomHex(32);
  await kvWrite(MOBILE_PASS_STORAGE_KEY, fresh, opts);
  return fresh;
}

/**
 * Stateful mobile chat client bridging:
 * 1. Organisation backend Bearer auth & discovery (`/auth/mobile/*`, `/orgs`,
 *    `/matrix/*`, `/safety/*`).
 * 2. Stock Matrix homeserver client-server API (`/_matrix/client/v3/*`).
 * 3. Native Capacitor `ChatCrypto` plugin (SQLite hybrid crypto; zero WASM).
 */
export class MobileChatClient {
  #fetchImpl;
  #globalObj;
  #storage;
  #preferences;
  #cryptoPlugin;
  #serverUrl = null;
  #auth = null; // { access_token, refresh_token, expires_at, user }
  #pendingMfa = null; // { factors, user, session }
  #matrix = null; // { homeserverBaseUrl, serverName, userId, deviceId, accessToken, storeName }
  #cryptoOpen = false;
  #nextBatch = null;
  #rooms = new Map(); // roomId -> { roomId, name, isDirect, encrypted, encryptionAlgorithm, members: Set, events: [], eventIds: Set, unreadCount }
  #invites = new Map(); // roomId -> { roomId, name, inviter, isDirect }
  #ignoredUsers = new Set();
  #orgs = [];
  #blocks = [];
  #terms = null;
  #identityChanges = new Map(); // userId -> { userId, message }
  #listeners = new Set();
  #txnCounter = 0;

  constructor({
    fetchImpl = globalThis.fetch?.bind(globalThis),
    globalObj = globalThis,
    storage = defaultStorage(),
    preferences = defaultPreferences(globalObj),
    cryptoPlugin = null,
  } = {}) {
    this.#fetchImpl = fetchImpl;
    this.#globalObj = globalObj;
    this.#storage = storage;
    this.#preferences = preferences;
    this.#cryptoPlugin = cryptoPlugin;
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit() {
    const snap = this.snapshot();
    for (const listener of this.#listeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  #storageOpts() {
    return { storage: this.#storage, preferences: this.#preferences };
  }

  #plugin() {
    if (this.#cryptoPlugin) return this.#cryptoPlugin;
    return resolveNativeChatCrypto(this.#globalObj);
  }

  snapshot() {
    const rooms = [...this.#rooms.values()].map((room) => ({
      roomId: room.roomId,
      name: room.name || this.#fallbackRoomName(room),
      isDirect: room.isDirect,
      encrypted: room.encrypted,
      encryptionAlgorithm: room.encryptionAlgorithm,
      members: [...room.members],
      events: room.events.filter((ev) => !this.#ignoredUsers.has(ev.sender)),
      unreadCount: room.unreadCount,
    }));
    const invites = [...this.#invites.values()].filter(
      (inv) => !inv.inviter || !this.#ignoredUsers.has(inv.inviter),
    );
    return {
      serverUrl: this.#serverUrl,
      user: this.#auth?.user ?? null,
      signedIn: Boolean(this.#auth?.access_token),
      pendingMfa: this.#pendingMfa
        ? { factors: this.#pendingMfa.factors, email: this.#pendingMfa.user?.email ?? "" }
        : null,
      matrix: this.#matrix
        ? {
            homeserverBaseUrl: this.#matrix.homeserverBaseUrl,
            serverName: this.#matrix.serverName,
            userId: this.#matrix.userId,
            deviceId: this.#matrix.deviceId,
          }
        : null,
      cryptoOpen: this.#cryptoOpen,
      orgs: [...this.#orgs],
      rooms,
      invites,
      blocks: [...this.#blocks],
      ignoredUsers: [...this.#ignoredUsers],
      terms: this.#terms,
      identityChanges: [...this.#identityChanges.values()],
    };
  }

  #fallbackRoomName(room) {
    const selfId = this.#matrix?.userId;
    const others = [...room.members].filter((id) => id !== selfId);
    if (others.length === 1) return others[0];
    if (others.length > 1) return `Group (${others.length + 1})`;
    return room.roomId;
  }

  async setServerUrl(serverUrl, { allowLoopbackHttp = true } = {}) {
    const normalized = normalizeOrgServerUrl(serverUrl, { allowLoopbackHttp });
    this.#serverUrl = normalized;
    this.#emit();
    return normalized;
  }

  async restoreSavedSession(expectedServerUrl = null) {
    const saved = await readSavedMobileSession(this.#storageOpts());
    if (!saved) return false;
    if (expectedServerUrl && saved.serverUrl !== expectedServerUrl) return false;
    this.#serverUrl = saved.serverUrl;
    if (saved.auth?.access_token && saved.auth?.refresh_token) {
      this.#auth = saved.auth;
    }
    if (saved.matrix?.accessToken && saved.matrix?.userId && saved.matrix?.deviceId) {
      this.#matrix = saved.matrix;
    }
    this.#emit();
    return Boolean(this.#auth);
  }

  async #persistState() {
    if (!this.#serverUrl || !this.#auth) return;
    await saveMobileSession(
      {
        serverUrl: this.#serverUrl,
        auth: this.#auth,
        matrix: this.#matrix,
      },
      this.#storageOpts(),
    );
  }

  async #apiFetch(path, { method = "GET", body = null, auth = true, retryRefresh = true } = {}) {
    if (!this.#serverUrl) {
      throw new MobileChatError("no_server", "Select your organisation server first.");
    }
    const headers = { Accept: "application/json" };
    if (body !== null) headers["Content-Type"] = "application/json";
    if (auth && this.#auth?.access_token) {
      headers.Authorization = `Bearer ${this.#auth.access_token}`;
    }
    const url = `${this.#serverUrl}${path}`;
    const response = await this.#fetchImpl(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      credentials: "omit",
    });

    if (response.status === 401 && auth && retryRefresh && this.#auth?.refresh_token) {
      const refreshed = await this.refreshAuth();
      if (refreshed) {
        return this.#apiFetch(path, { method, body, auth, retryRefresh: false });
      }
    }

    if (response.status === 204) return null;
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const code = typeof payload?.code === "string" ? payload.code : `http_${response.status}`;
      const detail =
        typeof payload?.detail === "string" && payload.detail
          ? payload.detail
          : `Request failed (${response.status}).`;
      throw new MobileChatError(code, detail, response.status);
    }
    return payload;
  }

  async #matrixFetch(path, { method = "GET", body = null, accessToken = this.#matrix?.accessToken } = {}) {
    if (!this.#matrix?.homeserverBaseUrl) {
      throw new MobileChatError("matrix_not_connected", "Chat session is not connected.");
    }
    const headers = { Accept: "application/json" };
    if (body !== null) headers["Content-Type"] = "application/json";
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const base = this.#matrix.homeserverBaseUrl.replace(/\/+$/, "");
    const response = await this.#fetchImpl(`${base}${path}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      credentials: "omit",
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const code = typeof payload?.errcode === "string" ? payload.errcode : `matrix_${response.status}`;
      const msg =
        typeof payload?.error === "string" && payload.error
          ? payload.error
          : `Homeserver request failed (${response.status}).`;
      throw new MobileChatError(code, msg, response.status);
    }
    return payload;
  }

  // ── Authentication ────────────────────────────────────────────────────

  async login(email, password) {
    const data = await this.#apiFetch("/auth/mobile/login", {
      method: "POST",
      auth: false,
      retryRefresh: false,
      body: { email: String(email ?? "").trim(), password: String(password ?? "") },
    });
    if (data?.mfa?.required) {
      this.#pendingMfa = {
        user: data.user,
        session: data.session,
        factors: Array.isArray(data.mfa.factors) ? data.mfa.factors : [],
      };
      this.#emit();
      return { mfaRequired: true, factors: this.#pendingMfa.factors };
    }
    this.#pendingMfa = null;
    this.#auth = {
      ...data.session,
      user: data.user,
    };
    await this.#persistState();
    this.#emit();
    return { mfaRequired: false, user: data.user };
  }

  async verifyMfa(factorId, code) {
    if (!this.#pendingMfa?.session?.access_token) {
      throw new MobileChatError("mfa_not_pending", "No MFA challenge is active.");
    }
    const tempAccess = this.#pendingMfa.session.access_token;
    const tempRefresh = this.#pendingMfa.session.refresh_token;
    this.#auth = {
      access_token: tempAccess,
      refresh_token: tempRefresh,
      expires_at: this.#pendingMfa.session.expires_at ?? null,
      user: this.#pendingMfa.user,
    };
    try {
      const data = await this.#apiFetch("/auth/mobile/mfa/verify", {
        method: "POST",
        auth: true,
        retryRefresh: false,
        body: {
          factorId,
          code: String(code ?? "").trim(),
          refreshToken: tempRefresh,
        },
      });
      this.#pendingMfa = null;
      this.#auth = {
        ...data.session,
        user: data.user,
      };
      await this.#persistState();
      this.#emit();
      return data.user;
    } catch (err) {
      this.#auth = null;
      throw err;
    }
  }

  async refreshAuth() {
    if (!this.#auth?.refresh_token) return false;
    try {
      const data = await this.#apiFetch("/auth/mobile/refresh", {
        method: "POST",
        auth: false,
        retryRefresh: false,
        body: { refreshToken: this.#auth.refresh_token },
      });
      this.#auth = {
        ...data.session,
        user: data.user,
      };
      await this.#persistState();
      this.#emit();
      return true;
    } catch {
      return false;
    }
  }

  async signOut({ clearServer = false } = {}) {
    const storeName = this.#matrix?.storeName ?? null;
    if (this.#matrix?.accessToken) {
      try {
        await this.#matrixFetch("/_matrix/client/v3/logout", { method: "POST", body: {} });
      } catch {
        // Best-effort Matrix logout.
      }
    }
    if (this.#auth?.access_token) {
      try {
        await this.#apiFetch("/auth/mobile/logout", {
          method: "POST",
          auth: true,
          retryRefresh: false,
          body: { refreshToken: this.#auth.refresh_token, scope: "local" },
        });
      } catch {
        // Best-effort backend logout.
      }
    }
    if (this.#cryptoOpen) {
      try {
        await this.#plugin().close({});
      } catch {
        // Best-effort close.
      }
      if (storeName) {
        try {
          await this.#plugin().destroyStore({ storeName });
        } catch {
          // Best-effort local store wipe.
        }
      }
    }
    await clearSavedMobileSession(this.#storageOpts());
    await kvRemove(MOBILE_PASS_STORAGE_KEY, this.#storageOpts());
    if (clearServer) {
      await clearSavedOrgServerUrl(this.#storageOpts());
      this.#serverUrl = null;
    }
    this.#auth = null;
    this.#pendingMfa = null;
    this.#matrix = null;
    this.#cryptoOpen = false;
    this.#nextBatch = null;
    this.#rooms.clear();
    this.#invites.clear();
    this.#ignoredUsers.clear();
    this.#orgs = [];
    this.#blocks = [];
    this.#terms = null;
    this.#identityChanges.clear();
    this.#emit();
  }

  // ── Bootstrap: Terms, Orgs, Matrix Session, Native Crypto ─────────────

  async loadTermsStatus() {
    this.#terms = await this.#apiFetch("/safety/terms");
    this.#emit();
    return this.#terms;
  }

  async acceptTerms(termsVersion) {
    this.#terms = await this.#apiFetch("/safety/terms/accept", {
      method: "POST",
      body: { termsVersion },
    });
    this.#emit();
    return this.#terms;
  }

  async loadOrganizations() {
    const orgs = await this.#apiFetch("/orgs");
    this.#orgs = Array.isArray(orgs) ? orgs : [];
    this.#emit();
    return this.#orgs;
  }

  async loadBlocks() {
    const res = await this.#apiFetch("/safety/blocks");
    this.#blocks = Array.isArray(res?.blocks) ? res.blocks : [];
    for (const block of this.#blocks) {
      if (block.block_kind === "user" && typeof block.target === "string") {
        this.#ignoredUsers.add(block.target);
      }
    }
    this.#emit();
    return this.#blocks;
  }

  async listDevices() {
    const res = await this.#apiFetch("/matrix/devices");
    return Array.isArray(res?.devices) ? res.devices : [];
  }

  /**
   * Provisions/obtains a Matrix JWT session from the organisation backend,
   * logs into the homeserver directly, opens the native SQLite hybrid crypto
   * store, bootstraps cross-signing without reset, and uploads initial keys.
   */
  async connectChat() {
    const plugin = this.#plugin();

    if (!this.#matrix?.accessToken) {
      const sessionInfo = await this.#apiFetch("/matrix/session", { method: "POST", body: {} });
      const homeserverBaseUrl = normalizeOrgServerUrl(sessionInfo.homeserver_base_url, {
        allowLoopbackHttp: true,
      });
      this.#matrix = {
        homeserverBaseUrl,
        serverName: sessionInfo.server_name,
        userId: sessionInfo.user_id,
        deviceId: null,
        accessToken: null,
        storeName: null,
      };
      const loginRes = await this.#matrixFetch("/_matrix/client/v3/login", {
        method: "POST",
        accessToken: null,
        body: {
          type: "org.matrix.login.jwt",
          token: sessionInfo.login_token,
          initial_device_display_name: "Mobile",
        },
      });
      this.#matrix = {
        homeserverBaseUrl,
        serverName: sessionInfo.server_name,
        userId: loginRes.user_id || sessionInfo.user_id,
        deviceId: loginRes.device_id,
        accessToken: loginRes.access_token,
        storeName: storeNameForAccount(
          loginRes.user_id || sessionInfo.user_id,
          loginRes.device_id,
        ),
      };
      await this.#persistState();
    }

    if (!this.#cryptoOpen) {
      const passphrase = await ensureStorePassphrase(this.#storageOpts());
      await plugin.open({
        userId: this.#matrix.userId,
        deviceId: this.#matrix.deviceId,
        storeName: this.#matrix.storeName,
        passphrase,
        mode: "full",
      });
      this.#cryptoOpen = true;
      await plugin.bootstrapCrossSigning({ reset: false });
      await this.drainOutgoingCryptoRequests();
    }

    this.#emit();
    return this.#matrix;
  }

  async drainOutgoingCryptoRequests() {
    const plugin = this.#plugin();
    const raw = await plugin.outgoingRequests({});
    const requests = Array.isArray(raw) ? raw : Array.isArray(raw?.requests) ? raw.requests : [];
    for (const req of requests) {
      if (!req || !req.id || !req.kind) continue;
      const responseBody = await this.#sendOutgoingCryptoRequest(req);
      await plugin.markRequestAsSent({
        id: String(req.id),
        kind: String(req.kind),
        responseBody: typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody ?? {}),
      });
    }
    return requests.length;
  }

  async #sendOutgoingCryptoRequest(req) {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body ?? {};
    switch (req.kind) {
      case "keys-upload":
      case "keys_upload":
        return this.#matrixFetch("/_matrix/client/v3/keys/upload", { method: "POST", body });
      case "keys-query":
      case "keys_query":
        return this.#matrixFetch("/_matrix/client/v3/keys/query", { method: "POST", body });
      case "keys-claim":
      case "keys_claim":
        return this.#matrixFetch("/_matrix/client/v3/keys/claim", { method: "POST", body });
      case "to-device":
      case "to_device": {
        const eventType = encodeURIComponent(req.eventType || req.event_type || "m.room.encrypted");
        const txnId = encodeURIComponent(req.txnId || req.txn_id || `${Date.now()}_${++this.#txnCounter}`);
        return this.#matrixFetch(`/_matrix/client/v3/sendToDevice/${eventType}/${txnId}`, {
          method: "PUT",
          body,
        });
      }
      case "signature-upload":
      case "signature_upload":
        return this.#matrixFetch("/_matrix/client/v3/keys/signatures/upload", {
          method: "POST",
          body,
        });
      case "room-message":
      case "room_message": {
        const roomId = encodeURIComponent(req.roomId || req.room_id);
        const eventType = encodeURIComponent(req.eventType || req.event_type || "m.room.message");
        const txnId = encodeURIComponent(req.txnId || req.txn_id || `${Date.now()}_${++this.#txnCounter}`);
        return this.#matrixFetch(`/_matrix/client/v3/rooms/${roomId}/send/${eventType}/${txnId}`, {
          method: "PUT",
          body,
        });
      }
      default:
        return {};
    }
  }

  // ── Sync & Decryption ─────────────────────────────────────────────────

  async syncOnce({ timeoutMs = 0 } = {}) {
    if (!this.#matrix?.accessToken || !this.#cryptoOpen) {
      throw new MobileChatError("not_connected", "Connect chat before syncing.");
    }
    const params = new URLSearchParams({
      timeout: String(timeoutMs),
      set_presence: "offline",
    });
    if (this.#nextBatch) params.set("since", this.#nextBatch);

    const syncRes = await this.#matrixFetch(`/_matrix/client/v3/sync?${params.toString()}`);
    if (typeof syncRes?.next_batch === "string" && syncRes.next_batch) {
      this.#nextBatch = syncRes.next_batch;
    }

    const plugin = this.#plugin();
    await plugin.receiveSyncChanges({
      toDevice: syncRes?.to_device?.events ?? [],
      changed: syncRes?.device_lists?.changed ?? [],
      left: syncRes?.device_lists?.left ?? [],
      counts: syncRes?.device_one_time_keys_count ?? {},
      unusedFallbackKeys: syncRes?.device_unused_fallback_key_types ?? [],
    });
    await this.drainOutgoingCryptoRequests();

    // Account data: ignored users & m.direct map
    const directRoomIds = new Set();
    for (const ev of syncRes?.account_data?.events ?? []) {
      if (ev?.type === "m.ignored_user_list" && isPlainObject(ev.content?.ignored_users)) {
        for (const uid of Object.keys(ev.content.ignored_users)) {
          this.#ignoredUsers.add(uid);
        }
      }
      if (ev?.type === "m.direct" && isPlainObject(ev.content)) {
        for (const list of Object.values(ev.content)) {
          if (Array.isArray(list)) {
            for (const rid of list) {
              if (typeof rid === "string") directRoomIds.add(rid);
            }
          }
        }
      }
    }

    // Invites (require explicit accept/decline; never auto-join)
    const inviteMap = syncRes?.rooms?.invite ?? {};
    for (const [roomId, data] of Object.entries(inviteMap)) {
      const stateEvents = data?.invite_state?.events ?? [];
      let name = null;
      let inviter = null;
      let isDirect = directRoomIds.has(roomId);
      for (const ev of stateEvents) {
        if (ev?.type === "m.room.name" && typeof ev.content?.name === "string") {
          name = ev.content.name;
        }
        if (ev?.type === "m.room.member" && ev.state_key === this.#matrix.userId) {
          inviter = typeof ev.sender === "string" ? ev.sender : inviter;
          if (ev.content?.is_direct === true) isDirect = true;
        }
      }
      this.#invites.set(roomId, { roomId, name, inviter, isDirect });
    }

    // Left rooms
    const leaveMap = syncRes?.rooms?.leave ?? {};
    for (const roomId of Object.keys(leaveMap)) {
      this.#rooms.delete(roomId);
      this.#invites.delete(roomId);
    }

    // Joined rooms
    const joinMap = syncRes?.rooms?.join ?? {};
    for (const [roomId, data] of Object.entries(joinMap)) {
      this.#invites.delete(roomId);
      let room = this.#rooms.get(roomId);
      if (!room) {
        room = {
          roomId,
          name: "",
          isDirect: directRoomIds.has(roomId),
          encrypted: false,
          encryptionAlgorithm: null,
          members: new Set(),
          events: [],
          eventIds: new Set(),
          unreadCount: 0,
        };
        this.#rooms.set(roomId, room);
      }
      if (directRoomIds.has(roomId)) room.isDirect = true;
      if (typeof data?.unread_notifications?.notification_count === "number") {
        room.unreadCount = data.unread_notifications.notification_count;
      }

      const stateEvents = data?.state?.events ?? [];
      const timelineEvents = data?.timeline?.events ?? [];
      for (const ev of [...stateEvents, ...timelineEvents]) {
        if (!ev || typeof ev !== "object") continue;
        if (ev.type === "m.room.name" && typeof ev.content?.name === "string") {
          room.name = ev.content.name;
        } else if (ev.type === "m.room.member" && typeof ev.state_key === "string") {
          if (ev.content?.membership === "join" || ev.content?.membership === "invite") {
            room.members.add(ev.state_key);
          } else if (ev.content?.membership === "leave" || ev.content?.membership === "ban") {
            room.members.delete(ev.state_key);
          }
          if (ev.content?.is_direct === true) room.isDirect = true;
        } else if (ev.type === "m.room.encryption" && typeof ev.content?.algorithm === "string") {
          room.encryptionAlgorithm = ev.content.algorithm;
          room.encrypted = ev.content.algorithm === HYBRID_ROOM_ALGORITHM;
          if (room.encrypted) {
            await plugin.setRoomEncryption({
              roomId,
              content: { algorithm: HYBRID_ROOM_ALGORITHM },
            });
          }
        }
      }

      for (const ev of timelineEvents) {
        if (!ev || !ev.event_id || room.eventIds.has(ev.event_id)) continue;
        if (ev.type === "m.room.encrypted") {
          room.eventIds.add(ev.event_id);
          const item = await this.#decryptTimelineEvent(roomId, ev);
          room.events.push(item);
        } else if (ev.type === "m.room.message" || ev.type === ARTIFACT_EMBED_EVENT_TYPE) {
          // Plaintext events in an encrypted room are never trusted as E2EE messages.
          room.eventIds.add(ev.event_id);
          if (room.encrypted) {
            room.events.push({
              eventId: ev.event_id,
              sender: ev.sender,
              ts: ev.origin_server_ts ?? Date.now(),
              state: { kind: "undecryptable", reason: "unencrypted-in-encrypted-room" },
            });
          } else {
            const classified = classifyRoomEvent({
              sender: ev.sender,
              type: ev.type,
              content: ev.content,
              trust: "unverified",
              ownOrigin: this.#serverUrl,
            });
            room.events.push({
              eventId: ev.event_id,
              sender: ev.sender,
              ts: ev.origin_server_ts ?? Date.now(),
              state: classified,
            });
          }
        }
      }
    }

    this.#emit();
    return { nextBatch: this.#nextBatch, roomCount: this.#rooms.size, inviteCount: this.#invites.size };
  }

  async #decryptTimelineEvent(roomId, ev) {
    const plugin = this.#plugin();
    try {
      const dec = await plugin.decryptRoomEvent({ roomId, event: ev });
      const innerType = dec?.type || dec?.event?.type || "m.room.message";
      const innerContent = dec?.content || dec?.event?.content || {};
      const sender = dec?.sender || ev.sender;
      const trust = dec?.trust || "unverified";
      const classified = classifyRoomEvent({
        sender,
        type: innerType,
        content: innerContent,
        trust,
        ownOrigin: this.#serverUrl,
      });
      return {
        eventId: ev.event_id,
        sender,
        ts: ev.origin_server_ts ?? Date.now(),
        trust,
        state: classified,
      };
    } catch (err) {
      const code = err?.code || "decryption_failed";
      if (code === "identity_changed" || code === "identity-changed") {
        this.#identityChanges.set(ev.sender, {
          userId: ev.sender,
          message: "Security identity changed. Verify this person before trusting new messages.",
        });
      }
      return {
        eventId: ev.event_id,
        sender: ev.sender,
        ts: ev.origin_server_ts ?? Date.now(),
        state: { kind: "undecryptable", reason: code },
      };
    }
  }

  // ── Discovery & Room Creation ─────────────────────────────────────────

  async searchColleagues(orgId, query = "") {
    const body = { org_id: orgId };
    const trimmed = String(query ?? "").trim();
    if (trimmed) body.query = trimmed;
    const res = await this.#apiFetch("/matrix/contacts/resolve", { method: "POST", body });
    return Array.isArray(res?.contacts) ? res.contacts : [];
  }

  async lookupFederatedUser(rawUserId) {
    const userId = String(rawUserId ?? "").trim();
    if (!isMatrixUserId(userId)) {
      throw new MobileChatError(
        "invalid_user_id",
        "Enter an exact chat address such as @p…:server.example.",
      );
    }
    if (isAgentUserId(userId)) {
      throw new MobileChatError(
        "agent_not_invitable",
        "Agents cannot be invited directly to human chats.",
      );
    }
    const profile = await this.#matrixFetch(
      `/_matrix/client/v3/profile/${encodeURIComponent(userId)}`,
    );
    return {
      user_id: userId,
      display_name: typeof profile?.displayname === "string" ? profile.displayname : null,
    };
  }

  async createRoom({ name = "", members = [], isDirect = false } = {}) {
    const cleanMembers = [...new Set(members.map((m) => String(m).trim()).filter(Boolean))];
    if (cleanMembers.length === 0) {
      throw new MobileChatError("invalid_argument", "Choose at least one person to message.");
    }
    for (const userId of cleanMembers) {
      if (!isMatrixUserId(userId)) {
        throw new MobileChatError("invalid_user_id", `Invalid chat address: ${userId}`);
      }
      if (isAgentUserId(userId)) {
        throw new MobileChatError("agent_not_invitable", "Agents cannot be invited directly.");
      }
    }
    const body = {
      preset: "private_chat",
      is_direct: Boolean(isDirect),
      invite: cleanMembers,
      initial_state: [
        {
          type: "m.room.encryption",
          state_key: "",
          content: { algorithm: HYBRID_ROOM_ALGORITHM },
        },
      ],
    };
    const trimmedName = String(name ?? "").trim();
    if (!isDirect && trimmedName) body.name = trimmedName;

    const created = await this.#matrixFetch("/_matrix/client/v3/createRoom", {
      method: "POST",
      body,
    });
    const roomId = created.room_id;
    await this.#plugin().setRoomEncryption({
      roomId,
      content: { algorithm: HYBRID_ROOM_ALGORITHM },
    });
    this.#rooms.set(roomId, {
      roomId,
      name: trimmedName,
      isDirect: Boolean(isDirect),
      encrypted: true,
      encryptionAlgorithm: HYBRID_ROOM_ALGORITHM,
      members: new Set([this.#matrix.userId, ...cleanMembers]),
      events: [],
      eventIds: new Set(),
      unreadCount: 0,
    });
    this.#emit();
    return roomId;
  }

  async acceptInvite(roomId) {
    await this.#matrixFetch(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, {
      method: "POST",
      body: {},
    });
    this.#invites.delete(roomId);
    this.#emit();
    await this.syncOnce({ timeoutMs: 0 });
  }

  async declineInvite(roomId) {
    await this.#matrixFetch(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/leave`, {
      method: "POST",
      body: {},
    });
    this.#invites.delete(roomId);
    this.#emit();
  }

  async leaveRoom(roomId) {
    await this.#matrixFetch(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/leave`, {
      method: "POST",
      body: {},
    });
    this.#rooms.delete(roomId);
    this.#emit();
  }

  // ── Encrypted Messaging ───────────────────────────────────────────────

  async sendMessage(roomId, rawBody) {
    const body = String(rawBody ?? "").trim();
    if (!body) {
      throw new MobileChatError("empty_message", "Enter a message before sending.");
    }
    const room = this.#rooms.get(roomId);
    if (!room || !room.encrypted || room.encryptionAlgorithm !== HYBRID_ROOM_ALGORITHM) {
      throw new MobileChatError(
        "room_unsupported",
        "This room does not use required end-to-end encryption.",
      );
    }

    const plugin = this.#plugin();
    // Filter out any agent principals so room keys are never shared with agents.
    const humanMembers = [...room.members].filter((uid) => !isAgentUserId(uid));
    await plugin.shareRoomKey({
      roomId,
      members: humanMembers,
      settings: { algorithm: HYBRID_ROOM_ALGORITHM },
    });
    await this.drainOutgoingCryptoRequests();

    const encryptedContent = await plugin.encryptRoomEvent({
      roomId,
      type: "m.room.message",
      content: { msgtype: "m.text", body },
    });
    const txnId = `m_${Date.now()}_${++this.#txnCounter}`;
    const sent = await this.#matrixFetch(
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.encrypted/${encodeURIComponent(txnId)}`,
      {
        method: "PUT",
        body: encryptedContent,
      },
    );

    const eventId = sent?.event_id || `$local_${txnId}`;
    if (!room.eventIds.has(eventId)) {
      room.eventIds.add(eventId);
      room.events.push({
        eventId,
        sender: this.#matrix.userId,
        ts: Date.now(),
        trust: "verified",
        state: { kind: "text", body },
      });
    }
    this.#emit();
    return { eventId };
  }

  // ── Safety, Moderation & Push ─────────────────────────────────────────

  async reportMessage({ roomId, eventId = null, reportedMatrixUserId = null, reason, details = "" }) {
    return this.#apiFetch("/safety/reports", {
      method: "POST",
      body: {
        targetKind: eventId ? "event" : reportedMatrixUserId ? "user" : "room",
        roomId,
        eventId,
        reportedMatrixUserId,
        reason,
        details,
      },
    });
  }

  async blockUser(matrixUserId) {
    if (!isMatrixUserId(matrixUserId)) {
      throw new MobileChatError("invalid_user_id", "Invalid chat address to block.");
    }
    const created = await this.#apiFetch("/safety/blocks", {
      method: "POST",
      body: { blockKind: "user", target: matrixUserId },
    });
    this.#ignoredUsers.add(matrixUserId);
    if (created?.block) {
      this.#blocks = [...this.#blocks.filter((b) => b.target !== matrixUserId), created.block];
    }
    if (this.#matrix?.userId) {
      const ignored = Object.fromEntries([...this.#ignoredUsers].map((u) => [u, {}]));
      await this.#matrixFetch(
        `/_matrix/client/v3/user/${encodeURIComponent(this.#matrix.userId)}/account_data/m.ignored_user_list`,
        { method: "PUT", body: { ignored_users: ignored } },
      );
    }
    this.#emit();
    return created;
  }

  async unblockUser(blockId, targetUserId = null) {
    await this.#apiFetch(`/safety/blocks/${encodeURIComponent(blockId)}`, { method: "DELETE" });
    this.#blocks = this.#blocks.filter((b) => b.id !== blockId);
    if (targetUserId) {
      this.#ignoredUsers.delete(targetUserId);
      if (this.#matrix?.userId) {
        const ignored = Object.fromEntries([...this.#ignoredUsers].map((u) => [u, {}]));
        await this.#matrixFetch(
          `/_matrix/client/v3/user/${encodeURIComponent(this.#matrix.userId)}/account_data/m.ignored_user_list`,
          { method: "PUT", body: { ignored_users: ignored } },
        );
      }
    }
    this.#emit();
  }

  async registerPushPusher({ gatewayUrl, appId, pushkey, allowLoopbackHttp = false }) {
    const config = buildEventIdOnlyPusher({ gatewayUrl, appId, pushkey, allowLoopbackHttp });
    await this.#matrixFetch("/_matrix/client/v3/pushers/set", {
      method: "POST",
      body: {
        ...config,
        app_display_name: "Mobile",
        device_display_name: "Mobile",
        lang: "en",
      },
    });
    return config;
  }
}

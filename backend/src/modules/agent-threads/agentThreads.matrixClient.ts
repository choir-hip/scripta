// Strict allowlist Matrix client for agent principals (Mission 21 S6 §C.6 & §C.8).
//
// Invariants enforced at both the TypeScript type level and runtime:
// - Endpoints are constructed strictly from the `AgentEndpoint` discriminated
//   union allowlist; no room-read endpoints, no plaintext room send, no media
//   endpoints, no URL-preview calls, no room creation, no profile changes,
//   and no read markers exist here.
// - `sendToDevice` accepts ONLY `m.room.encrypted` and `m.room_key.withheld`.
// - `sendAgentPrincipalState` is pinned to `x.agent.principal` and the agent's
//   own `@a...` user ID as state key.
// - `sendEncryptedEmbed` is pinned to `m.room.encrypted`.
// - `restrictedSync` sends the strict state-only server filter AND strips
//   `to_device.events` to `[]` before returning so zero to-device events ever
//   reach the agent's crypto port.
// - Every HTTP call enforces `encodeURIComponent` per segment, `redirect: "error"`,
//   `AbortSignal.timeout`, bounded response byte caps, and Bearer header auth
//   (never token-in-URL).

import type { AgentRuntime } from "./agentThreads.types";

const MiB = 1_048_576;
const MAX_ERROR_BODY_BYTES = 65_536;
const MAX_ENCRYPTED_EVENT_BYTES = 65_536;
const MAX_REQUEST_BODY_BYTES = 64 * MiB;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_ID_LENGTH = 255;
const MAX_TOKEN_LENGTH = 4_096;
const LOGIN_TYPE = "org.matrix.login.jwt";
const AGENT_DEVICE_DISPLAY_NAME = "Agent";

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const WHITESPACE = /\s/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const SERVER_NAME = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?$/;
const AGENT_USER_ID_PATTERN = /^@a[a-z2-7]{20}:/;
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;

export const AGENT_ALLOWED_SYNC_STATE_TYPES = [
  "m.room.member",
  "m.room.power_levels",
  "m.room.create",
  "m.room.encryption",
  "x.agent.grant",
  "x.agent.principal",
] as const;

const ALLOWED_SYNC_STATE_TYPE_SET: ReadonlySet<string> = new Set(AGENT_ALLOWED_SYNC_STATE_TYPES);

/** Server-side sync filter enforced on every agent `restrictedSync` call (§C.6). */
export const AGENT_RESTRICTED_SYNC_FILTER = Object.freeze({
  room: Object.freeze({
    timeline: Object.freeze({ limit: 0 }),
    state: Object.freeze({
      types: Object.freeze([...AGENT_ALLOWED_SYNC_STATE_TYPES]),
    }),
    account_data: Object.freeze({ not_types: Object.freeze(["*"]) }),
    ephemeral: Object.freeze({ not_types: Object.freeze(["*"]) }),
  }),
  account_data: Object.freeze({ not_types: Object.freeze(["*"]) }),
  presence: Object.freeze({ not_types: Object.freeze(["*"]) }),
});

export type AgentToDeviceEventType = "m.room.encrypted" | "m.room_key.withheld";
const ALLOWED_TO_DEVICE_TYPES: ReadonlySet<string> = new Set<AgentToDeviceEventType>([
  "m.room.encrypted",
  "m.room_key.withheld",
]);

export type AgentEndpoint =
  | { readonly name: "login" }
  | { readonly name: "keys-upload" }
  | { readonly name: "keys-query" }
  | { readonly name: "keys-claim" }
  | { readonly name: "send-to-device"; readonly eventType: AgentToDeviceEventType; readonly txnId: string }
  | { readonly name: "signatures-upload" }
  | { readonly name: "device-signing-upload" }
  | { readonly name: "restricted-sync"; readonly query: Readonly<Record<string, string>> }
  | { readonly name: "join"; readonly roomId: string }
  | { readonly name: "leave"; readonly roomId: string }
  | {
      readonly name: "agent-principal-state";
      readonly roomId: string;
      readonly eventType: "x.agent.principal";
      readonly stateKey: string;
    }
  | {
      readonly name: "encrypted-room-send";
      readonly roomId: string;
      readonly eventType: "m.room.encrypted";
      readonly txnId: string;
    };

export type AgentEndpointName = AgentEndpoint["name"];

interface EndpointSpec {
  readonly method: "GET" | "POST" | "PUT";
  readonly auth: boolean;
  readonly maxResponseBytes: number;
}

export const AGENT_ENDPOINTS: { readonly [N in AgentEndpointName]: EndpointSpec } = {
  login: { method: "POST", auth: false, maxResponseBytes: MiB },
  "keys-upload": { method: "POST", auth: true, maxResponseBytes: 64 * MiB },
  "keys-query": { method: "POST", auth: true, maxResponseBytes: 64 * MiB },
  "keys-claim": { method: "POST", auth: true, maxResponseBytes: 64 * MiB },
  "send-to-device": { method: "PUT", auth: true, maxResponseBytes: 64 * MiB },
  "signatures-upload": { method: "POST", auth: true, maxResponseBytes: 64 * MiB },
  "device-signing-upload": { method: "POST", auth: true, maxResponseBytes: 64 * MiB },
  "restricted-sync": { method: "GET", auth: true, maxResponseBytes: 64 * MiB },
  join: { method: "POST", auth: true, maxResponseBytes: MiB },
  leave: { method: "POST", auth: true, maxResponseBytes: MiB },
  "agent-principal-state": { method: "PUT", auth: true, maxResponseBytes: MiB },
  "encrypted-room-send": { method: "PUT", auth: true, maxResponseBytes: MiB },
};

type EndpointField = "roomId" | "eventType" | "txnId" | "stateKey" | "query";

const ENDPOINT_FIELDS: { readonly [N in AgentEndpointName]: readonly EndpointField[] } = {
  login: [],
  "keys-upload": [],
  "keys-query": [],
  "keys-claim": [],
  "send-to-device": ["eventType", "txnId"],
  "signatures-upload": [],
  "device-signing-upload": [],
  "restricted-sync": ["query"],
  join: ["roomId"],
  leave: ["roomId"],
  "agent-principal-state": ["roomId", "eventType", "stateKey"],
  "encrypted-room-send": ["roomId", "eventType", "txnId"],
};

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type MatrixFailureCode =
  | "invalid-argument"
  | "not-signed-in"
  | "interactive-auth-required"
  | "token-rejected"
  | "rate-limited"
  | "forbidden"
  | "not-found"
  | "refused"
  | "server-error"
  | "redirect"
  | "network"
  | "aborted"
  | "response-too-large"
  | "bad-response"
  | "session-mismatch";

export interface MatrixFailure {
  readonly ok: false;
  readonly code: MatrixFailureCode;
  readonly retryable: boolean;
  readonly status: number | null;
  readonly errcode: string | null;
  readonly retryAfterMs: number | null;
}

export type MatrixCallResult<T> = { readonly ok: true; readonly value: T } | MatrixFailure;

export interface MatrixStateEvent {
  readonly type: string;
  readonly state_key: string;
  readonly sender: string;
  readonly content: Readonly<Record<string, unknown>>;
}

export interface RestrictedSyncResponse {
  readonly nextBatch: string;
  /** Always empty: to-device events are stripped before leaving `restrictedSync`. */
  readonly toDevice: readonly [];
  /** Count of to-device events dropped by `restrictedSync`. */
  readonly toDeviceDroppedCount: number;
  readonly deviceLists: { readonly changed: readonly string[]; readonly left: readonly string[] };
  readonly oneTimeKeyCounts: Readonly<Record<string, number>> | null;
  readonly unusedFallbackKeyTypes: readonly string[] | null;
  readonly rooms: {
    readonly invite: Readonly<Record<string, { readonly inviteStateEvents: readonly MatrixStateEvent[] }>>;
    readonly join: Readonly<Record<string, { readonly stateEvents: readonly MatrixStateEvent[] }>>;
    readonly leave: Readonly<Record<string, { readonly stateEvents: readonly MatrixStateEvent[] }>>;
  };
}

export interface AgentCryptoTransportRequest {
  readonly kind: string;
  readonly id: string | null;
  readonly body: string;
  readonly eventType?: string;
  readonly txnId?: string;
}

export type AgentCryptoTransportResponse =
  | { readonly ok: true; readonly body: string }
  | { readonly ok: false; readonly retryable: boolean; readonly message: string };

export interface AgentCryptoTransport {
  send(
    request: AgentCryptoTransportRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<AgentCryptoTransportResponse>;
}

/** Strict Matrix client surface exposed to the agent gateway. */
export interface AgentMatrixClient {
  readonly userId: string;
  readonly deviceId: string | null;
  login(
    input: { readonly loginToken: string; readonly deviceId?: string | null },
    signal?: AbortSignal,
  ): Promise<MatrixCallResult<{ readonly userId: string; readonly deviceId: string }>>;
  keysUpload(bodyJson: string, signal?: AbortSignal): Promise<MatrixCallResult<string>>;
  keysQuery(bodyJson: string, signal?: AbortSignal): Promise<MatrixCallResult<string>>;
  keysClaim(bodyJson: string, signal?: AbortSignal): Promise<MatrixCallResult<string>>;
  sendToDevice(
    input: { readonly eventType: AgentToDeviceEventType; readonly txnId: string; readonly bodyJson: string },
    signal?: AbortSignal,
  ): Promise<MatrixCallResult<string>>;
  signaturesUpload(bodyJson: string, signal?: AbortSignal): Promise<MatrixCallResult<string>>;
  deviceSigningUpload(bodyJson: string, signal?: AbortSignal): Promise<MatrixCallResult<string>>;
  restrictedSync(
    input?: { readonly since?: string | null; readonly timeoutMs?: number },
    signal?: AbortSignal,
  ): Promise<MatrixCallResult<RestrictedSyncResponse>>;
  joinRoom(roomId: string, signal?: AbortSignal): Promise<MatrixCallResult<{ readonly roomId: string }>>;
  leaveRoom(roomId: string, signal?: AbortSignal): Promise<MatrixCallResult<null>>;
  sendAgentPrincipalState(
    input: {
      readonly roomId: string;
      readonly content: { readonly v: 1; readonly owner: string; readonly runtime: AgentRuntime };
    },
    signal?: AbortSignal,
  ): Promise<MatrixCallResult<{ readonly eventId: string }>>;
  sendEncryptedEmbed(
    input: {
      readonly roomId: string;
      readonly txnId: string;
      readonly content: Readonly<Record<string, unknown>>;
    },
    signal?: AbortSignal,
  ): Promise<MatrixCallResult<{ readonly eventId: string }>>;
  createCryptoTransport(): AgentCryptoTransport;
}

export interface CreateAgentMatrixClientOptions {
  readonly homeserverUrl: string;
  readonly agentUserId: string;
  readonly deviceId?: string | null;
  readonly fetch?: FetchLike;
  readonly requestTimeoutMs?: number;
}

function isServerName(value: string): boolean {
  const m = SERVER_NAME.exec(value);
  return m !== null && (m[1] === undefined || Number(m[1]) <= 65_535);
}

function isOpaqueId(value: unknown, allowSpaces = false): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    !LONE_SURROGATE.test(value) &&
    !CONTROL_CHARS.test(value) &&
    (allowSpaces || !WHITESPACE.test(value))
  );
}

export function isMatrixUserId(value: unknown): value is string {
  if (!isOpaqueId(value, false)) return false;
  const colon = value.indexOf(":");
  return value.startsWith("@") && colon >= 2 && isServerName(value.slice(colon + 1));
}

export function isAgentMatrixUserId(value: unknown): value is string {
  return isMatrixUserId(value) && AGENT_USER_ID_PATTERN.test(value);
}

export function isRoomId(value: unknown): value is string {
  return isOpaqueId(value, false) && /^!\S+$/.test(value);
}

export function isEventId(value: unknown): value is string {
  return isOpaqueId(value, false) && /^\$\S+$/.test(value);
}

export function isTxnId(value: unknown): value is string {
  return isOpaqueId(value, false);
}

export function isDeviceId(value: unknown): value is string {
  return isOpaqueId(value, true);
}

export function isSyncToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_TOKEN_LENGTH &&
    VISIBLE_ASCII.test(value)
  );
}

function isCredential(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 8_192 &&
    VISIBLE_ASCII.test(value)
  );
}

export function validateHomeserverBaseUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new TypeError("homeserverUrl must be a non-empty URL");
  }
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("homeserverUrl must use http or https");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TypeError("homeserverUrl must be a plain base URL");
  }
  return url.toString().replace(/\/+$/, "");
}

function encodeSegment(segment: string): string {
  if (segment === "" || segment === "." || segment === ".." || LONE_SURROGATE.test(segment)) {
    throw new TypeError("invalid Matrix path segment");
  }
  return encodeURIComponent(segment);
}

/**
 * Snapshot an untrusted endpoint object into a frozen plain object with
 * primitive properties so getters cannot mutate values between validation and
 * URL construction.
 */
export function snapshotAgentEndpoint(raw: unknown): AgentEndpoint | null {
  try {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const source = raw as Record<string, unknown>;
    const name = source.name;
    if (typeof name !== "string" || !Object.hasOwn(ENDPOINT_FIELDS, name)) return null;
    const out: Record<string, unknown> = { name };
    for (const field of ENDPOINT_FIELDS[name as AgentEndpointName]) {
      const value = source[field];
      if (field !== "query") {
        if (typeof value !== "string") return null;
        out[field] = value;
        continue;
      }
      if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
      const query: Record<string, string> = {};
      for (const [key, item] of Object.entries(value)) {
        if (typeof item !== "string") return null;
        query[key] = item;
      }
      out.query = Object.freeze(query);
    }
    return Object.freeze(out) as unknown as AgentEndpoint;
  } catch {
    return null;
  }
}

function endpointSegments(endpoint: AgentEndpoint, ownAgentUserId: string): readonly string[] {
  switch (endpoint.name) {
    case "login":
      return ["v3", "login"];
    case "keys-upload":
      return ["v3", "keys", "upload"];
    case "keys-query":
      return ["v3", "keys", "query"];
    case "keys-claim":
      return ["v3", "keys", "claim"];
    case "send-to-device":
      if (!ALLOWED_TO_DEVICE_TYPES.has(endpoint.eventType)) {
        throw new TypeError("disallowed to-device eventType for agent client");
      }
      if (!isTxnId(endpoint.txnId)) {
        throw new TypeError("invalid txnId");
      }
      return ["v3", "sendToDevice", endpoint.eventType, endpoint.txnId];
    case "signatures-upload":
      return ["v3", "keys", "signatures", "upload"];
    case "device-signing-upload":
      return ["v3", "keys", "device_signing", "upload"];
    case "restricted-sync":
      return ["v3", "sync"];
    case "join":
      if (!isRoomId(endpoint.roomId)) throw new TypeError("invalid roomId");
      return ["v3", "join", endpoint.roomId];
    case "leave":
      if (!isRoomId(endpoint.roomId)) throw new TypeError("invalid roomId");
      return ["v3", "rooms", endpoint.roomId, "leave"];
    case "agent-principal-state":
      if (!isRoomId(endpoint.roomId)) throw new TypeError("invalid roomId");
      if (endpoint.eventType !== "x.agent.principal") {
        throw new TypeError("agent state endpoint is pinned to x.agent.principal");
      }
      if (!isAgentMatrixUserId(endpoint.stateKey) || endpoint.stateKey !== ownAgentUserId) {
        throw new TypeError("x.agent.principal stateKey must match own agent userId");
      }
      return ["v3", "rooms", endpoint.roomId, "state", "x.agent.principal", endpoint.stateKey];
    case "encrypted-room-send":
      if (!isRoomId(endpoint.roomId)) throw new TypeError("invalid roomId");
      if (endpoint.eventType !== "m.room.encrypted") {
        throw new TypeError("agent room send is pinned to m.room.encrypted");
      }
      if (!isTxnId(endpoint.txnId)) throw new TypeError("invalid txnId");
      return ["v3", "rooms", endpoint.roomId, "send", "m.room.encrypted", endpoint.txnId];
    default: {
      const unreachable: never = endpoint;
      throw new TypeError(`not an allowed agent endpoint: ${String((unreachable as { name?: unknown }).name)}`);
    }
  }
}

/**
 * Build and verify the full homeserver URL for an allowlisted `AgentEndpoint`.
 * Throws `TypeError` before any network call on disallowed endpoints or bad IDs.
 */
export function buildAgentEndpointUrl(
  baseUrl: string,
  rawEndpoint: AgentEndpoint,
  ownAgentUserId: string,
): string {
  const base = validateHomeserverBaseUrl(baseUrl);
  const endpoint = snapshotAgentEndpoint(rawEndpoint);
  if (!endpoint) {
    throw new TypeError("unknown or malformed agent Matrix endpoint");
  }
  const segments = endpointSegments(endpoint, ownAgentUserId);
  const path = segments.map(encodeSegment).join("/");
  const query =
    "query" in endpoint ? new URLSearchParams(Object.entries(endpoint.query)).toString() : "";
  const url = `${base}/_matrix/client/${path}${query ? `?${query}` : ""}`;
  if (new URL(url).href !== url) {
    throw new TypeError("agent Matrix URL normalization mismatch");
  }
  return url;
}

type JsonObject = { readonly [key: string]: unknown };

function parseJsonObject(text: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(text, (key, value: unknown) =>
      key === "__proto__" ? undefined : value,
    );
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonObject)
      : null;
  } catch {
    return null;
  }
}

function own(obj: JsonObject, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function fail(
  code: MatrixFailureCode,
  retryable: boolean,
  extra: { status?: number | null; errcode?: string | null; retryAfterMs?: number | null } = {},
): MatrixFailure {
  return {
    ok: false,
    code,
    retryable,
    status: extra.status ?? null,
    errcode: extra.errcode ?? null,
    retryAfterMs: extra.retryAfterMs ?? null,
  };
}

function discardBody(body: { cancel(): Promise<void> } | null): void {
  body?.cancel().then(
    () => undefined,
    () => undefined,
  );
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; code: "response-too-large" | "network" | "bad-response" | "aborted" }> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    discardBody(response.body);
    return { ok: false, code: "response-too-large" };
  }
  if (response.body === null) {
    return { ok: true, text: "" };
  }
  const reader = response.body.getReader();
  const onAbort = () => discardBody(reader);
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return { ok: false, code: "aborted" };
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        discardBody(reader);
        return { ok: false, code: "response-too-large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, code: signal.aborted ? "aborted" : "network" };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(combined) };
  } catch {
    return { ok: false, code: "bad-response" };
  }
}

function classifyHttpFailure(
  status: number,
  json: JsonObject | null,
  retryAfterHeader: string | null,
): MatrixFailure {
  const rawErrcode = json ? own(json, "errcode") : undefined;
  const errcode = typeof rawErrcode === "string" && /^M_[A-Z0-9_]+$/.test(rawErrcode) ? rawErrcode : null;
  if (status === 401) {
    if (json && (own(json, "flows") !== undefined || own(json, "session") !== undefined)) {
      return fail("interactive-auth-required", false, { status, errcode });
    }
    if (errcode === "M_UNKNOWN_TOKEN") {
      return fail("token-rejected", false, { status, errcode });
    }
    return fail("refused", false, { status, errcode });
  }
  if (status === 429 || errcode === "M_LIMIT_EXCEEDED") {
    const ms = json ? own(json, "retry_after_ms") : undefined;
    let retryAfterMs: number | null = null;
    if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
      retryAfterMs = Math.min(Math.ceil(ms), 86_400_000);
    } else if (retryAfterHeader !== null && /^\d{1,5}$/.test(retryAfterHeader)) {
      retryAfterMs = Math.min(Number(retryAfterHeader) * 1000, 86_400_000);
    }
    return fail("rate-limited", true, { status, errcode, retryAfterMs });
  }
  if (status === 403) return fail("forbidden", false, { status, errcode });
  if (status === 404) return fail("not-found", false, { status, errcode });
  if (status >= 400 && status < 500) return fail("refused", false, { status, errcode });
  return fail("server-error", true, { status, errcode });
}

function combineSignals(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  return AbortSignal.any([timeoutSignal, callerSignal]);
}

function extractUserIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (isMatrixUserId(item)) out.push(item);
  }
  return out;
}

function extractCounts(raw: unknown): Record<string, number> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) {
      out[k] = v;
    }
  }
  return out;
}

function extractFallbackTypes(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.length > 0 && item.length <= 128) {
      out.push(item);
    }
  }
  return out;
}

function extractAllowedStateEvents(rawEvents: unknown): MatrixStateEvent[] {
  if (!Array.isArray(rawEvents)) return [];
  const out: MatrixStateEvent[] = [];
  for (const rawEvent of rawEvents) {
    if (rawEvent === null || typeof rawEvent !== "object" || Array.isArray(rawEvent)) continue;
    const ev = rawEvent as JsonObject;
    const type = own(ev, "type");
    const stateKey = own(ev, "state_key");
    const sender = own(ev, "sender");
    const content = own(ev, "content");
    if (
      typeof type !== "string" ||
      !ALLOWED_SYNC_STATE_TYPE_SET.has(type) ||
      typeof stateKey !== "string" ||
      !isMatrixUserId(sender) ||
      content === null ||
      typeof content !== "object" ||
      Array.isArray(content)
    ) {
      continue;
    }
    out.push({
      type,
      state_key: stateKey,
      sender,
      content: content as JsonObject,
    });
  }
  return out;
}

function parseRestrictedSyncResponse(json: JsonObject): RestrictedSyncResponse | null {
  const nextBatch = own(json, "next_batch");
  if (!isSyncToken(nextBatch)) return null;

  // CRITICAL (§C.6 / §G): Drop every to-device event before returning.
  let toDeviceDroppedCount = 0;
  const rawToDevice = own(json, "to_device");
  if (rawToDevice !== null && typeof rawToDevice === "object" && !Array.isArray(rawToDevice)) {
    const rawEvents = own(rawToDevice as JsonObject, "events");
    if (Array.isArray(rawEvents)) {
      toDeviceDroppedCount = rawEvents.length;
    }
  }

  const rawDeviceLists = own(json, "device_lists");
  const deviceListsObj =
    rawDeviceLists !== null && typeof rawDeviceLists === "object" && !Array.isArray(rawDeviceLists)
      ? (rawDeviceLists as JsonObject)
      : null;

  const rawRooms = own(json, "rooms");
  const roomsObj =
    rawRooms !== null && typeof rawRooms === "object" && !Array.isArray(rawRooms)
      ? (rawRooms as JsonObject)
      : null;

  const invite: Record<string, { readonly inviteStateEvents: readonly MatrixStateEvent[] }> = {};
  const rawInvite = roomsObj ? own(roomsObj, "invite") : undefined;
  if (rawInvite !== null && typeof rawInvite === "object" && !Array.isArray(rawInvite)) {
    for (const [roomId, roomObj] of Object.entries(rawInvite)) {
      if (!isRoomId(roomId) || roomObj === null || typeof roomObj !== "object" || Array.isArray(roomObj)) {
        continue;
      }
      const inviteState = own(roomObj as JsonObject, "invite_state");
      const rawEvents =
        inviteState !== null && typeof inviteState === "object" && !Array.isArray(inviteState)
          ? own(inviteState as JsonObject, "events")
          : undefined;
      invite[roomId] = {
        inviteStateEvents: extractAllowedStateEvents(rawEvents),
      };
    }
  }

  const join: Record<string, { readonly stateEvents: readonly MatrixStateEvent[] }> = {};
  const rawJoin = roomsObj ? own(roomsObj, "join") : undefined;
  if (rawJoin !== null && typeof rawJoin === "object" && !Array.isArray(rawJoin)) {
    for (const [roomId, roomObj] of Object.entries(rawJoin)) {
      if (!isRoomId(roomId) || roomObj === null || typeof roomObj !== "object" || Array.isArray(roomObj)) {
        continue;
      }
      const stateBlock = own(roomObj as JsonObject, "state");
      const rawStateEvents =
        stateBlock !== null && typeof stateBlock === "object" && !Array.isArray(stateBlock)
          ? own(stateBlock as JsonObject, "events")
          : undefined;
      // Defense in depth: some homeservers include state events inside timeline
      // even when timeline.limit is 0; keep ONLY allowed state types with string state_key.
      const timelineBlock = own(roomObj as JsonObject, "timeline");
      const rawTimelineEvents =
        timelineBlock !== null && typeof timelineBlock === "object" && !Array.isArray(timelineBlock)
          ? own(timelineBlock as JsonObject, "events")
          : undefined;
      join[roomId] = {
        stateEvents: [
          ...extractAllowedStateEvents(rawStateEvents),
          ...extractAllowedStateEvents(rawTimelineEvents),
        ],
      };
    }
  }

  const leave: Record<string, { readonly stateEvents: readonly MatrixStateEvent[] }> = {};
  const rawLeave = roomsObj ? own(roomsObj, "leave") : undefined;
  if (rawLeave !== null && typeof rawLeave === "object" && !Array.isArray(rawLeave)) {
    for (const [roomId, roomObj] of Object.entries(rawLeave)) {
      if (!isRoomId(roomId) || roomObj === null || typeof roomObj !== "object" || Array.isArray(roomObj)) {
        continue;
      }
      const stateBlock = own(roomObj as JsonObject, "state");
      const rawStateEvents =
        stateBlock !== null && typeof stateBlock === "object" && !Array.isArray(stateBlock)
          ? own(stateBlock as JsonObject, "events")
          : undefined;
      leave[roomId] = {
        stateEvents: extractAllowedStateEvents(rawStateEvents),
      };
    }
  }

  return {
    nextBatch,
    toDevice: [] as const,
    toDeviceDroppedCount,
    deviceLists: {
      changed: extractUserIdList(deviceListsObj ? own(deviceListsObj, "changed") : undefined),
      left: extractUserIdList(deviceListsObj ? own(deviceListsObj, "left") : undefined),
    },
    oneTimeKeyCounts: extractCounts(own(json, "device_one_time_keys_count")),
    unusedFallbackKeyTypes: extractFallbackTypes(own(json, "device_unused_fallback_key_types")),
    rooms: { invite, join, leave },
  };
}

/**
 * Create a strict allowlist Matrix client pinned to a single agent principal
 * (`@a…:home`). Never exposes room-read, plaintext-send, media, or URL-preview
 * methods.
 */
export function createAgentMatrixClient(options: CreateAgentMatrixClientOptions): AgentMatrixClient {
  const baseUrl = validateHomeserverBaseUrl(options.homeserverUrl);
  if (!isAgentMatrixUserId(options.agentUserId)) {
    throw new TypeError("agentUserId must be a valid @a... agent Matrix user ID");
  }
  const ownAgentUserId = options.agentUserId;
  const fetchFn: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const requestTimeoutMs =
    typeof options.requestTimeoutMs === "number" &&
    Number.isFinite(options.requestTimeoutMs) &&
    options.requestTimeoutMs > 0
      ? Math.min(options.requestTimeoutMs, 120_000)
      : DEFAULT_REQUEST_TIMEOUT_MS;

  let currentDeviceId: string | null = options.deviceId ?? null;
  let accessToken: string | null = null;

  async function execute(
    endpoint: AgentEndpoint,
    body: string | null,
    callerSignal?: AbortSignal,
    timeoutOverrideMs?: number,
  ): Promise<MatrixCallResult<{ readonly text: string; readonly json: JsonObject }>> {
    const snap = snapshotAgentEndpoint(endpoint);
    if (!snap) return fail("invalid-argument", false);
    const spec = AGENT_ENDPOINTS[snap.name];
    if (spec.auth && accessToken === null) {
      return fail("not-signed-in", false);
    }

    let url: string;
    try {
      url = buildAgentEndpointUrl(baseUrl, snap, ownAgentUserId);
    } catch {
      return fail("invalid-argument", false);
    }

    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== null) {
      if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BODY_BYTES) {
        return fail("invalid-argument", false);
      }
      headers["Content-Type"] = "application/json";
    }
    if (spec.auth && accessToken !== null) {
      headers.Authorization = `Bearer ${accessToken}`;
    }

    const effectiveTimeoutMs =
      timeoutOverrideMs !== undefined
        ? Math.min(Math.max(requestTimeoutMs, timeoutOverrideMs + 5_000), 120_000)
        : requestTimeoutMs;
    const signal = combineSignals(effectiveTimeoutMs, callerSignal);

    let response: Response;
    try {
      response = await fetchFn(url, {
        method: spec.method,
        headers,
        body,
        signal,
        redirect: "error",
      });
    } catch {
      return fail(callerSignal?.aborted || signal.aborted ? "aborted" : "network", true);
    }

    const status = response.status;
    if (response.type === "opaqueredirect" || response.redirected || (status >= 300 && status < 400)) {
      discardBody(response.body);
      return fail("redirect", false, { status });
    }

    const success = status >= 200 && status < 300;
    const maxBytes = success ? spec.maxResponseBytes : Math.min(spec.maxResponseBytes, MAX_ERROR_BODY_BYTES);
    const read = await readBoundedText(response, maxBytes, signal);
    if (!read.ok) {
      if (!success && read.code === "response-too-large") {
        return classifyHttpFailure(status, null, response.headers.get("retry-after"));
      }
      return fail(read.code, read.code === "network" || read.code === "aborted", { status });
    }

    const json = parseJsonObject(read.text);
    if (!success) {
      return classifyHttpFailure(status, json, response.headers.get("retry-after"));
    }
    if (!json) {
      return fail("bad-response", false, { status });
    }
    return { ok: true, value: { text: read.text, json } };
  }

  async function passthroughJson(
    endpoint: AgentEndpoint,
    bodyJson: string,
    signal?: AbortSignal,
  ): Promise<MatrixCallResult<string>> {
    if (typeof bodyJson !== "string" || Buffer.byteLength(bodyJson, "utf8") > MAX_REQUEST_BODY_BYTES) {
      return fail("invalid-argument", false);
    }
    const res = await execute(endpoint, bodyJson, signal);
    return res.ok ? { ok: true, value: res.value.text } : res;
  }

  const client: AgentMatrixClient = {
    get userId() {
      return ownAgentUserId;
    },
    get deviceId() {
      return currentDeviceId;
    },

    async login(input, signal) {
      if (!input || !isCredential(input.loginToken)) {
        return fail("invalid-argument", false);
      }
      const requestedDeviceId = input.deviceId ?? currentDeviceId;
      if (requestedDeviceId !== null && requestedDeviceId !== undefined && !isDeviceId(requestedDeviceId)) {
        return fail("invalid-argument", false);
      }
      const body: Record<string, unknown> = {
        type: LOGIN_TYPE,
        token: input.loginToken,
        initial_device_display_name: AGENT_DEVICE_DISPLAY_NAME,
      };
      if (requestedDeviceId) {
        body.device_id = requestedDeviceId;
      }

      const res = await execute({ name: "login" }, JSON.stringify(body), signal);
      if (!res.ok) return res;

      const userId = own(res.value.json, "user_id");
      const deviceId = own(res.value.json, "device_id");
      const token = own(res.value.json, "access_token");
      if (!isAgentMatrixUserId(userId) || !isDeviceId(deviceId) || !isCredential(token)) {
        return fail("bad-response", false);
      }
      if (userId !== ownAgentUserId || (requestedDeviceId && deviceId !== requestedDeviceId)) {
        return fail("session-mismatch", false);
      }
      currentDeviceId = deviceId;
      accessToken = token;
      return { ok: true, value: { userId, deviceId } };
    },

    keysUpload(bodyJson, signal) {
      return passthroughJson({ name: "keys-upload" }, bodyJson, signal);
    },

    keysQuery(bodyJson, signal) {
      return passthroughJson({ name: "keys-query" }, bodyJson, signal);
    },

    keysClaim(bodyJson, signal) {
      return passthroughJson({ name: "keys-claim" }, bodyJson, signal);
    },

    async sendToDevice(input, signal) {
      if (!input || typeof input !== "object") return fail("invalid-argument", false);
      if (!ALLOWED_TO_DEVICE_TYPES.has(input.eventType) || !isTxnId(input.txnId)) {
        return fail("invalid-argument", false);
      }
      return passthroughJson(
        { name: "send-to-device", eventType: input.eventType, txnId: input.txnId },
        input.bodyJson,
        signal,
      );
    },

    signaturesUpload(bodyJson, signal) {
      return passthroughJson({ name: "signatures-upload" }, bodyJson, signal);
    },

    deviceSigningUpload(bodyJson, signal) {
      return passthroughJson({ name: "device-signing-upload" }, bodyJson, signal);
    },

    async restrictedSync(input = {}, signal) {
      const query: Record<string, string> = {
        filter: JSON.stringify(AGENT_RESTRICTED_SYNC_FILTER),
      };
      if (input.since !== undefined && input.since !== null) {
        if (!isSyncToken(input.since)) return fail("invalid-argument", false);
        query.since = input.since;
      }
      const timeoutMs =
        typeof input.timeoutMs === "number" &&
        Number.isInteger(input.timeoutMs) &&
        input.timeoutMs >= 0 &&
        input.timeoutMs <= 30_000
          ? input.timeoutMs
          : 0;
      query.timeout = String(timeoutMs);

      const res = await execute({ name: "restricted-sync", query }, null, signal, timeoutMs);
      if (!res.ok) return res;
      const parsed = parseRestrictedSyncResponse(res.value.json);
      if (!parsed) return fail("bad-response", false);
      return { ok: true, value: parsed };
    },

    async joinRoom(roomId, signal) {
      if (!isRoomId(roomId)) return fail("invalid-argument", false);
      const res = await execute({ name: "join", roomId }, "{}", signal);
      if (!res.ok) return res;
      const joinedId = own(res.value.json, "room_id");
      if (joinedId !== roomId) return fail("bad-response", false);
      return { ok: true, value: { roomId } };
    },

    async leaveRoom(roomId, signal) {
      if (!isRoomId(roomId)) return fail("invalid-argument", false);
      const res = await execute({ name: "leave", roomId }, "{}", signal);
      if (!res.ok) return res;
      return { ok: true, value: null };
    },

    async sendAgentPrincipalState(input, signal) {
      if (!input || typeof input !== "object" || !isRoomId(input.roomId)) {
        return fail("invalid-argument", false);
      }
      const content = input.content;
      if (
        !content ||
        typeof content !== "object" ||
        content.v !== 1 ||
        !isMatrixUserId(content.owner) ||
        (content.runtime !== "private-agent" && content.runtime !== "computer")
      ) {
        return fail("invalid-argument", false);
      }
      const res = await execute(
        {
          name: "agent-principal-state",
          roomId: input.roomId,
          eventType: "x.agent.principal",
          stateKey: ownAgentUserId,
        },
        JSON.stringify({ v: 1, owner: content.owner, runtime: content.runtime }),
        signal,
      );
      if (!res.ok) return res;
      const eventId = own(res.value.json, "event_id");
      if (!isEventId(eventId)) return fail("bad-response", false);
      return { ok: true, value: { eventId } };
    },

    async sendEncryptedEmbed(input, signal) {
      if (
        !input ||
        typeof input !== "object" ||
        !isRoomId(input.roomId) ||
        !isTxnId(input.txnId) ||
        input.content === null ||
        typeof input.content !== "object" ||
        Array.isArray(input.content)
      ) {
        return fail("invalid-argument", false);
      }
      const serialized = JSON.stringify(input.content);
      if (Buffer.byteLength(serialized, "utf8") > MAX_ENCRYPTED_EVENT_BYTES) {
        return fail("invalid-argument", false);
      }
      const res = await execute(
        {
          name: "encrypted-room-send",
          roomId: input.roomId,
          eventType: "m.room.encrypted",
          txnId: input.txnId,
        },
        serialized,
        signal,
      );
      if (!res.ok) return res;
      const eventId = own(res.value.json, "event_id");
      if (!isEventId(eventId)) return fail("bad-response", false);
      return { ok: true, value: { eventId } };
    },

    createCryptoTransport(): AgentCryptoTransport {
      return {
        async send(request, sendOptions) {
          if (!request || typeof request !== "object") {
            return { ok: false, retryable: false, message: "request failed: invalid-argument" };
          }
          const signal = sendOptions?.signal;
          const mapResult = (kind: string, r: MatrixCallResult<string>): AgentCryptoTransportResponse => {
            if (r.ok) return { ok: true, body: r.value };
            return {
              ok: false,
              retryable: r.retryable,
              message: `${kind} failed: ${r.code}${r.status === null ? "" : ` ${r.status}`}`,
            };
          };

          switch (request.kind) {
            case "keys-upload":
              return mapResult(request.kind, await client.keysUpload(request.body, signal));
            case "keys-query":
              return mapResult(request.kind, await client.keysQuery(request.body, signal));
            case "keys-claim":
              return mapResult(request.kind, await client.keysClaim(request.body, signal));
            case "to-device":
              if (
                !request.eventType ||
                !ALLOWED_TO_DEVICE_TYPES.has(request.eventType) ||
                !request.txnId
              ) {
                return {
                  ok: false,
                  retryable: false,
                  message: "to-device failed: disallowed-event-type",
                };
              }
              return mapResult(
                request.kind,
                await client.sendToDevice(
                  {
                    eventType: request.eventType as AgentToDeviceEventType,
                    txnId: request.txnId,
                    bodyJson: request.body,
                  },
                  signal,
                ),
              );
            case "signature-upload":
              return mapResult(request.kind, await client.signaturesUpload(request.body, signal));
            case "signing-keys-upload":
              return mapResult(request.kind, await client.deviceSigningUpload(request.body, signal));
            case "room-message":
              return {
                ok: false,
                retryable: false,
                message: "room-message failed: unencrypted-refused",
              };
            default:
              return {
                ok: false,
                retryable: false,
                message: "request failed: unsupported-kind",
              };
          }
        },
      };
    },
  };

  return client;
}

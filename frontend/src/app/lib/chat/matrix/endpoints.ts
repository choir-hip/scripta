// The only client-server endpoints this layer can call.
//
// A request names an `Endpoint` value, never a path: the path is built here
// from fixed segments and percent-encoded identifiers, so an endpoint not in
// this list cannot be requested (it does not type-check, and an unknown name
// throws before any request). Deliberately absent: media, key backup
// (`room_keys`), dehydrated devices, the room and user directories, account
// data other than `m.direct` and `m.ignored_user_list`, registration, password
// and 3pid changes, presence, typing, public receipts, `keys/changes`, and
// anything that completes interactive auth.

import type { HomeserverBase } from "./baseUrl";
import { isUserId } from "./validate";

export type AllowedAccountDataType = "m.direct" | "m.ignored_user_list";
export const ALLOWED_ACCOUNT_DATA_TYPES: ReadonlySet<string> = new Set<AllowedAccountDataType>([
    "m.direct",
    "m.ignored_user_list",
]);

export type Endpoint =
    | { readonly name: "versions" }
    | { readonly name: "capabilities" }
    | { readonly name: "login" }
    | { readonly name: "refresh" }
    | { readonly name: "logout" }
    | { readonly name: "keys-upload" }
    | { readonly name: "keys-query" }
    | { readonly name: "keys-claim" }
    | { readonly name: "send-to-device"; readonly eventType: string; readonly txnId: string }
    | { readonly name: "signatures-upload" }
    | { readonly name: "device-signing-upload" }
    /** Encrypted room events only: a plaintext send cannot be built. */
    | { readonly name: "room-send"; readonly roomId: string; readonly eventType: "m.room.encrypted"; readonly txnId: string }
    | { readonly name: "sync"; readonly query: Readonly<Record<string, string>> }
    | { readonly name: "filter-upload"; readonly userId: string }
    | { readonly name: "create-room" }
    | { readonly name: "invite"; readonly roomId: string }
    | { readonly name: "join"; readonly roomId: string }
    | { readonly name: "leave"; readonly roomId: string }
    | { readonly name: "forget"; readonly roomId: string }
    | { readonly name: "messages"; readonly roomId: string; readonly query: Readonly<Record<string, string>> }
    | { readonly name: "members"; readonly roomId: string; readonly query: Readonly<Record<string, string>> }
    | { readonly name: "room-encryption-state"; readonly roomId: string }
    /** State send, strictly pinned to `x.agent.grant` and the sender's own user id. */
    | { readonly name: "agent-grant-state"; readonly roomId: string; readonly stateKey: string }
    | { readonly name: "read-markers"; readonly roomId: string }
    /** Account data write, strictly pinned to `ALLOWED_ACCOUNT_DATA_TYPES` and the sender's own user id. */
    | { readonly name: "account-data-put"; readonly userId: string; readonly dataType: AllowedAccountDataType }
    | { readonly name: "profile"; readonly userId: string }
    | { readonly name: "devices" };

export type EndpointName = Endpoint["name"];

/** The endpoints only the session itself sends (sign-in, renewal, sign-out). */
export type SessionEndpointName = "login" | "refresh" | "logout";
export const SESSION_ENDPOINTS: ReadonlySet<string> = new Set<SessionEndpointName>(["login", "refresh", "logout"]);
/** What `MatrixSession.request()` accepts: every endpoint but the session's own. */
export type RequestEndpoint = Exclude<Endpoint, { readonly name: SessionEndpointName }>;
export type Method = "GET" | "POST" | "PUT";

const MiB = 1_048_576;

interface Spec {
    readonly method: Method;
    /** Whether the request carries the access token. */
    readonly auth: boolean;
    /** The largest response body read, in bytes. */
    readonly maxResponse: number;
}

/**
 * Method, auth and response bound per endpoint. The crypto requests take the
 * crypto package's bound on a server's answer (MAX_RESPONSE, 64 MiB); a sync
 * the same; everything else is small.
 */
export const ENDPOINTS: { readonly [N in EndpointName]: Spec } = {
    versions: { method: "GET", auth: false, maxResponse: MiB },
    capabilities: { method: "GET", auth: true, maxResponse: MiB },
    login: { method: "POST", auth: false, maxResponse: MiB },
    refresh: { method: "POST", auth: false, maxResponse: MiB },
    logout: { method: "POST", auth: true, maxResponse: MiB },
    "keys-upload": { method: "POST", auth: true, maxResponse: 64 * MiB },
    "keys-query": { method: "POST", auth: true, maxResponse: 64 * MiB },
    "keys-claim": { method: "POST", auth: true, maxResponse: 64 * MiB },
    "send-to-device": { method: "PUT", auth: true, maxResponse: 64 * MiB },
    "signatures-upload": { method: "POST", auth: true, maxResponse: 64 * MiB },
    "device-signing-upload": { method: "POST", auth: true, maxResponse: 64 * MiB },
    "room-send": { method: "PUT", auth: true, maxResponse: 64 * MiB },
    sync: { method: "GET", auth: true, maxResponse: 64 * MiB },
    "filter-upload": { method: "POST", auth: true, maxResponse: MiB },
    "create-room": { method: "POST", auth: true, maxResponse: MiB },
    invite: { method: "POST", auth: true, maxResponse: MiB },
    join: { method: "POST", auth: true, maxResponse: MiB },
    leave: { method: "POST", auth: true, maxResponse: MiB },
    forget: { method: "POST", auth: true, maxResponse: MiB },
    messages: { method: "GET", auth: true, maxResponse: 16 * MiB },
    members: { method: "GET", auth: true, maxResponse: 16 * MiB },
    "room-encryption-state": { method: "GET", auth: true, maxResponse: MiB },
    "agent-grant-state": { method: "PUT", auth: true, maxResponse: MiB },
    "read-markers": { method: "POST", auth: true, maxResponse: MiB },
    "account-data-put": { method: "PUT", auth: true, maxResponse: MiB },
    profile: { method: "GET", auth: true, maxResponse: MiB },
    devices: { method: "GET", auth: true, maxResponse: 4 * MiB },
};

type Field = "roomId" | "eventType" | "txnId" | "userId" | "stateKey" | "dataType" | "query";

/** The fields each endpoint carries besides its name: what `snapshotEndpoint` copies. */
const FIELDS: { readonly [N in EndpointName]: readonly Field[] } = {
    versions: [],
    capabilities: [],
    login: [],
    refresh: [],
    logout: [],
    "keys-upload": [],
    "keys-query": [],
    "keys-claim": [],
    "send-to-device": ["eventType", "txnId"],
    "signatures-upload": [],
    "device-signing-upload": [],
    "room-send": ["roomId", "eventType", "txnId"],
    sync: ["query"],
    "filter-upload": ["userId"],
    "create-room": [],
    invite: ["roomId"],
    join: ["roomId"],
    leave: ["roomId"],
    forget: ["roomId"],
    messages: ["roomId", "query"],
    members: ["roomId", "query"],
    "room-encryption-state": ["roomId"],
    "agent-grant-state": ["roomId", "stateKey"],
    "read-markers": ["roomId"],
    "account-data-put": ["userId", "dataType"],
    profile: ["userId"],
    devices: [],
};

/**
 * A caller's endpoint, read once into a frozen record of primitives (the
 * query a frozen record of strings), or null when its name is unknown or a
 * field has the wrong type or cannot be read. Everything after the public
 * boundary uses the snapshot only, so a getter that answers differently on
 * a second read changes nothing. The values are checked as path segments
 * later, when the URL is built.
 */
export function snapshotEndpoint(raw: unknown): Endpoint | null {
    try {
        if (raw === null || typeof raw !== "object") return null;
        const source = raw as Record<string, unknown>;
        const name = source.name;
        if (typeof name !== "string" || !Object.hasOwn(FIELDS, name)) return null;
        const out: Record<string, unknown> = { name };
        for (const field of FIELDS[name as EndpointName]) {
            const value = source[field];
            if (field !== "query") {
                if (typeof value !== "string") return null;
                if (field === "dataType" && !ALLOWED_ACCOUNT_DATA_TYPES.has(value)) return null;
                out[field] = value;
                continue;
            }
            if (value === null || typeof value !== "object") return null;
            const query: Record<string, string> = {};
            for (const [key, item] of Object.entries(value)) {
                if (typeof item !== "string") return null;
                query[key] = item;
            }
            out.query = Object.freeze(query);
        }
        return Object.freeze(out) as Endpoint;
    } catch {
        return null;
    }
}

/** The path below `/_matrix/client/`, as segments (identifiers not yet encoded). */
function segments(e: Endpoint): readonly string[] {
    switch (e.name) {
        case "versions":
            return ["versions"];
        case "capabilities":
            return ["v3", "capabilities"];
        case "login":
            return ["v3", "login"];
        case "refresh":
            return ["v3", "refresh"];
        case "logout":
            return ["v3", "logout"];
        case "keys-upload":
            return ["v3", "keys", "upload"];
        case "keys-query":
            return ["v3", "keys", "query"];
        case "keys-claim":
            return ["v3", "keys", "claim"];
        case "send-to-device":
            return ["v3", "sendToDevice", e.eventType, e.txnId];
        case "signatures-upload":
            return ["v3", "keys", "signatures", "upload"];
        case "device-signing-upload":
            return ["v3", "keys", "device_signing", "upload"];
        case "room-send":
            // The type says so; this holds it at run time too.
            if (e.eventType !== "m.room.encrypted") throw new TypeError("only encrypted room events are sent");
            return ["v3", "rooms", e.roomId, "send", e.eventType, e.txnId];
        case "sync":
            return ["v3", "sync"];
        case "filter-upload":
            return ["v3", "user", e.userId, "filter"];
        case "create-room":
            return ["v3", "createRoom"];
        case "invite":
            return ["v3", "rooms", e.roomId, "invite"];
        case "join":
            return ["v3", "join", e.roomId];
        case "leave":
            return ["v3", "rooms", e.roomId, "leave"];
        case "forget":
            return ["v3", "rooms", e.roomId, "forget"];
        case "messages":
            return ["v3", "rooms", e.roomId, "messages"];
        case "members":
            return ["v3", "rooms", e.roomId, "members"];
        case "room-encryption-state":
            return ["v3", "rooms", e.roomId, "state", "m.room.encryption"];
        case "agent-grant-state": {
            // Pinned to `x.agent.grant` and a valid Matrix user id as state key.
            const stateKey = e.stateKey;
            if (!isUserId(stateKey)) throw new TypeError("agent grant state key must be a user id");
            return ["v3", "rooms", e.roomId, "state", "x.agent.grant", stateKey];
        }
        case "read-markers":
            return ["v3", "rooms", e.roomId, "read_markers"];
        case "account-data-put": {
            if (!ALLOWED_ACCOUNT_DATA_TYPES.has(e.dataType)) {
                throw new TypeError("not an allowed account data type");
            }
            return ["v3", "user", e.userId, "account_data", e.dataType];
        }
        case "profile":
            return ["v3", "profile", e.userId];
        case "devices":
            return ["v3", "devices"];
        default: {
            const unknown: never = e;
            throw new TypeError(`not an allowed endpoint: ${String((unknown as { name?: unknown }).name)}`);
        }
    }
}

function encodeSegment(segment: string): string {
    // encodeURIComponent leaves "." alone, so "." and ".." would be resolved
    // by the URL parser; and it throws on a lone surrogate.
    if (segment === "" || segment === "." || segment === "..") throw new TypeError("not a path segment");
    return encodeURIComponent(segment);
}

/**
 * The full URL for an endpoint. Throws (before any request) on an unknown
 * endpoint or an identifier that cannot be a path segment; callers validate
 * identifiers first, so a throw here is a bug.
 */
export function endpointUrl(base: HomeserverBase, e: Endpoint, senderUserId?: string): string {
    const segs = segments(e);
    if (e.name === "agent-grant-state" && senderUserId !== undefined && segs[5] !== senderUserId) {
        throw new TypeError("agent grant state key must match sender user id");
    }
    if (e.name === "account-data-put" && senderUserId !== undefined && segs[2] !== senderUserId) {
        throw new TypeError("account data user id must match sender user id");
    }
    const path = segs.map(encodeSegment).join("/");
    const query = "query" in e ? new URLSearchParams(Object.entries(e.query)).toString() : "";
    const url = `${base}/_matrix/client/${path}${query ? `?${query}` : ""}`;
    // A belt over the braces: the parsed URL is the one built.
    if (new URL(url).href !== url) throw new TypeError("the URL would be rewritten");
    return url;
}

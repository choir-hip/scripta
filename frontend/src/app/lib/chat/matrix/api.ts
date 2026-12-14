// The client-server calls the chat client makes itself (design A.5), as
// typed functions. Each validates its arguments before any request, and
// parses the answer defensively: unknown fields are ignored, a missing or
// malformed required field is `bad-response`, and malformed entries of a
// list are skipped. Login, refresh and logout are the session's.

import type { RequestEndpoint } from "./endpoints";
import { own, type JsonObject } from "./http";
import { failure, invalid, ok, type Failure, type KnownErrcode, type Result } from "./result";
import type { Answer, MatrixSession } from "./session";
import { isCount, isDeviceId, isDisplayText, isEventId, isEventType, isRoomId, isToken, isTxnId, isUserId, MAX_ID } from "./validate";

export interface CallOptions {
    readonly signal?: AbortSignal;
}

/** The largest event content sent (the spec's 65,536-byte event limit, less the envelope). */
export const MAX_CONTENT = 60_000;
const MAX_FILTER = 16_384;
const MAX_INVITES = 100;
const MAX_DIRECT_USERS = 1_000;
const MAX_DIRECT_ROOMS = 100;
const MAX_IGNORED_USERS = 1_000;
export const MAX_AGENT_GRANT_AGENTS = 8;

const badResponse = (answer: Answer): Failure => failure("bad-response", false, { status: answer.status });

async function call<T>(
    session: MatrixSession,
    endpoint: RequestEndpoint,
    body: unknown,
    options: CallOptions | undefined,
    parse: (json: JsonObject) => T | null,
): Promise<Result<T>> {
    const r = await session.request(endpoint, body === null ? null : JSON.stringify(body), options?.signal);
    if (!r.ok) return r;
    const value = parse(r.value.json);
    return value === null ? badResponse(r.value) : ok(value);
}

const objects = (value: unknown): JsonObject[] | null =>
    Array.isArray(value) ? value.filter((x): x is JsonObject => x !== null && typeof x === "object" && !Array.isArray(x)) : null;

const optionalText = (value: unknown, max: number): string | null => (isDisplayText(value, max) ? value : null);

/**
 * A plain object's JSON text when it serialises within `max` UTF-16 units,
 * else null. (JSON.stringify escapes lone surrogates, so the text is
 * well-formed.)
 */
function serialised(value: unknown, max: number): string | null {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    let text: string;
    try {
        text = JSON.stringify(value);
    } catch {
        return null;
    }
    return text.length <= max ? text : null;
}

/**
 * The caller's arguments, read once into a plain object (a getter could
 * answer differently on a second read); null when they cannot be read.
 * Every call validates and uses this copy only.
 */
function plain<T extends object>(args: T): T | null {
    try {
        return { ...args };
    } catch {
        return null;
    }
}

function ownUser(session: MatrixSession): string | Failure {
    return session.userId ?? failure("not-signed-in", false);
}

// ── Start-up ────────────────────────────────────────────────────────────

/** `GET /_matrix/client/versions`: the spec versions the homeserver speaks. */
export function getVersions(session: MatrixSession, options?: CallOptions) {
    return call(session, { name: "versions" }, null, options, (json) => {
        const versions = own(json, "versions");
        return Array.isArray(versions) ? { versions: versions.filter((v): v is string => isDisplayText(v, 64)) } : null;
    });
}

/** `GET /v3/capabilities`: the default room version, if stated. */
export function getCapabilities(session: MatrixSession, options?: CallOptions) {
    return call(session, { name: "capabilities" }, null, options, (json) => {
        const capabilities = own(json, "capabilities");
        if (capabilities === null || typeof capabilities !== "object" || Array.isArray(capabilities)) return null;
        const versions = own(capabilities as JsonObject, "m.room_versions");
        const fallback = versions !== null && typeof versions === "object" ? own(versions as JsonObject, "default") : undefined;
        return { defaultRoomVersion: optionalText(fallback, 64) };
    });
}

// ── Sync ────────────────────────────────────────────────────────────────

export interface SyncArgs {
    readonly since: string | null;
    readonly filterId: string | null;
    /** The long poll, in ms: 0 to 60,000. */
    readonly timeoutMs: number;
    readonly fullState?: boolean;
}

/**
 * One `GET /v3/sync` (no loop: C2 owns it). Presence is always offline. The
 * response is the parsed object, for the sync loop to read; only
 * `next_batch` is checked here.
 *
 * A 400 on a sync that carried a `since` is `since-refused` (start over
 * with an initial sync) only under an errcode for which that is the remedy:
 * `M_UNKNOWN` (Synapse's answer to a malformed `since`) and `M_UNKNOWN_POS`
 * (the position code, which the servers in use do not send). Any other 400
 * stays `refused`: it may be about another parameter (the filter), which
 * starting over would not fix. Some servers answer an unknown `since` with
 * 200 and a full initial sync (Tuwunel), which this call cannot tell from an
 * incremental one.
 */
/** The 400 errcodes that name the `since` position (the remedy: an initial sync). */
const SINCE_ERRCODES: ReadonlySet<KnownErrcode | null> = new Set(["M_UNKNOWN", "M_UNKNOWN_POS"]);

export function sync(session: MatrixSession, args: SyncArgs, options?: CallOptions): Promise<Result<{ nextBatch: string; response: JsonObject }>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    if (a.since !== null && !isToken(a.since)) return Promise.resolve(invalid("since"));
    if (a.filterId !== null && !isToken(a.filterId)) return Promise.resolve(invalid("filterId"));
    if (!isCount(a.timeoutMs, 60_000)) return Promise.resolve(invalid("timeoutMs"));
    const query: Record<string, string> = { timeout: String(a.timeoutMs), set_presence: "offline" };
    if (a.since !== null) query.since = a.since;
    if (a.filterId !== null) query.filter = a.filterId;
    if (a.fullState) query.full_state = "true";
    return call(session, { name: "sync", query }, null, options, (json) => {
        const nextBatch = own(json, "next_batch");
        return isToken(nextBatch) ? { nextBatch, response: json } : null;
    }).then((r) =>
        !r.ok && a.since !== null && r.status === 400 && r.code === "refused" && SINCE_ERRCODES.has(r.errcode)
            ? failure("since-refused", false, { status: r.status, errcode: r.errcode })
            : r,
    );
}

/** `POST /v3/user/{own id}/filter`. The filter is the sync loop's (design A.6). */
export function uploadFilter(session: MatrixSession, filter: JsonObject, options?: CallOptions): Promise<Result<{ filterId: string }>> {
    const user = ownUser(session);
    if (typeof user !== "string") return Promise.resolve(user);
    const text = serialised(filter, MAX_FILTER);
    if (text === null) return Promise.resolve(invalid("filter"));
    return call(session, { name: "filter-upload", userId: user }, JSON.parse(text) as unknown, options, (json) => {
        const filterId = own(json, "filter_id");
        return isToken(filterId) && filterId.length <= MAX_ID ? { filterId } : null;
    });
}

// ── Rooms ───────────────────────────────────────────────────────────────

export type CreateRoomArgs =
    | { readonly kind: "direct"; readonly invite: string; readonly algorithm: string }
    /** Group names are visible to the servers (design H11); DMs are unnamed. */
    | { readonly kind: "group"; readonly invite: readonly string[]; readonly name: string | null; readonly algorithm: string };

/**
 * `POST /v3/createRoom`: private, invite-only, encrypted from the first
 * event with `algorithm`, history visible to joined members only, no guests
 * (design A.5).
 */
export function createRoom(session: MatrixSession, args: CreateRoomArgs, options?: CallOptions): Promise<Result<{ roomId: string }>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    if (!isEventType(a.algorithm)) return Promise.resolve(invalid("algorithm"));
    const invite = a.kind === "direct" ? [a.invite] : [...a.invite];
    if (invite.length > MAX_INVITES || !invite.every(isUserId) || new Set(invite).size !== invite.length) {
        return Promise.resolve(invalid("invite"));
    }
    const state = (type: string, content: JsonObject) => ({ type, state_key: "", content });
    const body: Record<string, unknown> = {
        preset: "private_chat",
        visibility: "private",
        is_direct: a.kind === "direct",
        invite,
        initial_state: [
            state("m.room.encryption", { algorithm: a.algorithm }),
            state("m.room.history_visibility", { history_visibility: "joined" }),
            state("m.room.guest_access", { guest_access: "forbidden" }),
            state("m.room.join_rules", { join_rule: "invite" }),
        ],
        // Matrix merges power_level_content_override at the top level: providing
        // `events` replaces the preset's stock events map, so keep all 8 stock
        // entries alongside the two agent state types (S6 §B.4).
        power_level_content_override: {
            events: {
                "m.room.name": 50,
                "m.room.power_levels": 100,
                "m.room.history_visibility": 100,
                "m.room.canonical_alias": 50,
                "m.room.avatar": 50,
                "m.room.tombstone": 100,
                "m.room.server_acl": 100,
                "m.room.encryption": 100,
                "x.agent.grant": a.kind === "direct" ? 0 : 50,
                "x.agent.principal": 0,
            },
        },
    };
    if (a.kind === "group" && a.name !== null) {
        if (!isDisplayText(a.name, MAX_ID)) return Promise.resolve(invalid("name"));
        body.name = a.name;
    }
    return call(session, { name: "create-room" }, body, options, (json) => {
        const roomId = own(json, "room_id");
        return isRoomId(roomId) ? { roomId } : null;
    });
}

/** `POST /v3/rooms/{roomId}/invite`. */
export function invite(session: MatrixSession, args: { roomId: string; userId: string }, options?: CallOptions): Promise<Result<null>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    if (!isUserId(a.userId)) return Promise.resolve(invalid("userId"));
    return roomOnly(session, { name: "invite", roomId: a.roomId }, { user_id: a.userId }, options);
}

/** `POST /v3/join/{roomId}`: room ids only (no aliases). */
export function join(session: MatrixSession, args: { roomId: string }, options?: CallOptions): Promise<Result<{ roomId: string }>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    if (!isRoomId(a.roomId)) return Promise.resolve(invalid("roomId"));
    return call(session, { name: "join", roomId: a.roomId }, {}, options, (json) => (own(json, "room_id") === a.roomId ? { roomId: a.roomId } : null));
}

/** `POST /v3/rooms/{roomId}/leave`. */
export function leave(session: MatrixSession, args: { roomId: string }, options?: CallOptions): Promise<Result<null>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    return roomOnly(session, { name: "leave", roomId: a.roomId }, {}, options);
}

/** `POST /v3/rooms/{roomId}/forget`. */
export function forget(session: MatrixSession, args: { roomId: string }, options?: CallOptions): Promise<Result<null>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    return roomOnly(session, { name: "forget", roomId: a.roomId }, {}, options);
}

/** A room call whose answer is `{}`: any JSON object is success. */
function roomOnly(session: MatrixSession, endpoint: RequestEndpoint & { roomId: string }, body: JsonObject, options?: CallOptions): Promise<Result<null>> {
    if (!isRoomId(endpoint.roomId)) return Promise.resolve(invalid("roomId"));
    return call(session, endpoint, body, options, () => true).then((r) => (r.ok ? ok(null) : r));
}

/**
 * `PUT /v3/rooms/{roomId}/send/m.room.encrypted/{txnId}`. Only encrypted
 * events: the content is what `encryptRoomEvent` returned. The caller keeps
 * `txnId` with the pending message and reuses it on every retry, so a
 * retried send is one event.
 */
export function sendEncrypted(
    session: MatrixSession,
    args: { roomId: string; txnId: string; content: JsonObject },
    options?: CallOptions,
): Promise<Result<{ eventId: string }>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    if (!isRoomId(a.roomId)) return Promise.resolve(invalid("roomId"));
    if (!isTxnId(a.txnId)) return Promise.resolve(invalid("txnId"));
    const text = serialised(a.content, MAX_CONTENT);
    if (text === null) return Promise.resolve(invalid("content"));
    return call(session, { name: "room-send", roomId: a.roomId, eventType: "m.room.encrypted", txnId: a.txnId }, JSON.parse(text) as unknown, options, (json) => {
        const eventId = own(json, "event_id");
        return isEventId(eventId) ? { eventId } : null;
    });
}

/** A transaction id for a new message: random, unique per device. */
export function newTxnId(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return `m${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export interface MessagesArgs {
    readonly roomId: string;
    readonly from: string | null;
    readonly dir: "b" | "f";
    /** 1 to 100. */
    readonly limit: number;
}

/** `GET /v3/rooms/{roomId}/messages`: one page of the timeline (backfill). */
export function messages(
    session: MatrixSession,
    args: MessagesArgs,
    options?: CallOptions,
): Promise<Result<{ chunk: JsonObject[]; start: string; end: string | null; state: JsonObject[] }>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    if (!isRoomId(a.roomId)) return Promise.resolve(invalid("roomId"));
    if (a.from !== null && !isToken(a.from)) return Promise.resolve(invalid("from"));
    if (a.dir !== "b" && a.dir !== "f") return Promise.resolve(invalid("dir"));
    if (!isCount(a.limit, 100) || a.limit === 0) return Promise.resolve(invalid("limit"));
    const query: Record<string, string> = { dir: a.dir, limit: String(a.limit) };
    if (a.from !== null) query.from = a.from;
    return call(session, { name: "messages", roomId: a.roomId, query }, null, options, (json) => {
        const chunk = objects(own(json, "chunk"));
        const start = own(json, "start");
        const end = own(json, "end");
        if (chunk === null || !isToken(start) || (end !== undefined && !isToken(end))) return null;
        return { chunk, start, end: end ?? null, state: objects(own(json, "state")) ?? [] };
    });
}

export type Membership = "join" | "invite" | "leave" | "ban" | "knock";
const MEMBERSHIPS: readonly Membership[] = ["join", "invite", "leave", "ban", "knock"];
const isMembership = (value: unknown): value is Membership => MEMBERSHIPS.includes(value as Membership);

export interface Member {
    readonly userId: string;
    readonly membership: Membership;
    readonly displayName: string | null;
}

/**
 * `GET /v3/rooms/{roomId}/members`, filtered by membership. The member
 * list a send goes to is `membership: "join"` (design A.5: history is
 * visible to joined members only, so invited members get no keys).
 * `at` (a sync token) asks for the membership as of that point in the sync
 * stream, so a client can apply only the sync changes after it on top.
 * Entries that are not well-formed member events are skipped.
 */
export function members(
    session: MatrixSession,
    args: { roomId: string; at?: string; membership?: Membership; notMembership?: Membership },
    options?: CallOptions,
): Promise<Result<{ members: Member[] }>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    if (!isRoomId(a.roomId)) return Promise.resolve(invalid("roomId"));
    if (a.membership !== undefined && !isMembership(a.membership)) return Promise.resolve(invalid("membership"));
    if (a.notMembership !== undefined && !isMembership(a.notMembership)) return Promise.resolve(invalid("notMembership"));
    if (a.at !== undefined && !isToken(a.at)) return Promise.resolve(invalid("at"));
    const query: Record<string, string> = {};
    if (a.at !== undefined) query.at = a.at;
    if (a.membership !== undefined) query.membership = a.membership;
    if (a.notMembership !== undefined) query.not_membership = a.notMembership;
    return call(session, { name: "members", roomId: a.roomId, query }, null, options, (json) => {
        const chunk = objects(own(json, "chunk"));
        if (chunk === null) return null;
        const seen = new Set<string>();
        const list: Member[] = [];
        for (const event of chunk) {
            const userId = own(event, "state_key");
            const content = own(event, "content");
            if (own(event, "type") !== "m.room.member" || !isUserId(userId) || seen.has(userId)) continue;
            if (content === null || typeof content !== "object" || Array.isArray(content)) continue;
            const membership = own(content as JsonObject, "membership");
            if (!isMembership(membership)) continue;
            if (a.membership !== undefined && membership !== a.membership) continue;
            seen.add(userId);
            list.push({ userId, membership, displayName: optionalText(own(content as JsonObject, "displayname"), 256) });
        }
        return { members: list };
    });
}

/**
 * `GET /v3/rooms/{roomId}/state/m.room.encryption`: the room's encryption
 * settings, for `setRoomEncryption`. `not-found` when the room has none.
 */
export function roomEncryption(
    session: MatrixSession,
    args: { roomId: string },
    options?: CallOptions,
): Promise<Result<{ algorithm: string; rotation_period_ms?: number; rotation_period_msgs?: number }>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    if (!isRoomId(a.roomId)) return Promise.resolve(invalid("roomId"));
    return call(session, { name: "room-encryption-state", roomId: a.roomId }, null, options, (json) => {
        const algorithm = own(json, "algorithm");
        if (!isEventType(algorithm)) return null;
        const out: { algorithm: string; rotation_period_ms?: number; rotation_period_msgs?: number } = { algorithm };
        const ms = own(json, "rotation_period_ms");
        const msgs = own(json, "rotation_period_msgs");
        if (isCount(ms, Number.MAX_SAFE_INTEGER)) out.rotation_period_ms = ms;
        if (isCount(msgs, Number.MAX_SAFE_INTEGER)) out.rotation_period_msgs = msgs;
        return out;
    });
}

export interface SetAgentGrantArgs {
    readonly roomId: string;
    readonly agents: readonly string[];
}

/**
 * `PUT /v3/rooms/{roomId}/state/x.agent.grant/{own id}`: writes the
 * signed-in owner's agent grant state event (S6 B.4). Pinned to
 * `x.agent.grant` and the session's own user id as state key.
 */
export function setAgentGrant(
    session: MatrixSession,
    args: SetAgentGrantArgs,
    options?: CallOptions,
): Promise<Result<{ eventId: string }>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    if (!isRoomId(a.roomId)) return Promise.resolve(invalid("roomId"));
    let agents: unknown[];
    try {
        if (!Array.isArray(a.agents) || a.agents.length > MAX_AGENT_GRANT_AGENTS) return Promise.resolve(invalid("agents"));
        agents = [...a.agents];
    } catch {
        return Promise.resolve(invalid("agents"));
    }
    if (agents.length > MAX_AGENT_GRANT_AGENTS || !agents.every(isUserId) || new Set(agents).size !== agents.length) {
        return Promise.resolve(invalid("agents"));
    }
    const user = ownUser(session);
    if (typeof user !== "string") return Promise.resolve(user);
    return call(session, { name: "agent-grant-state", roomId: a.roomId, stateKey: user }, { v: 1, agents }, options, (json) => {
        const eventId = own(json, "event_id");
        return isEventId(eventId) ? { eventId } : null;
    });
}

// ── Read state and account data ─────────────────────────────────────────

/**
 * `POST /v3/rooms/{roomId}/read_markers` with the fully-read marker and a
 * private read receipt only (design H6: no public receipts).
 */
export function setReadMarkers(
    session: MatrixSession,
    args: { roomId: string; fullyRead: string | null; readPrivate: string | null },
    options?: CallOptions,
): Promise<Result<null>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    const body: Record<string, string> = {};
    if (a.fullyRead !== null) {
        if (!isEventId(a.fullyRead)) return Promise.resolve(invalid("fullyRead"));
        body["m.fully_read"] = a.fullyRead;
    }
    if (a.readPrivate !== null) {
        if (!isEventId(a.readPrivate)) return Promise.resolve(invalid("readPrivate"));
        body["m.read.private"] = a.readPrivate;
    }
    if (Object.keys(body).length === 0) return Promise.resolve(invalid("markers"));
    return roomOnly(session, { name: "read-markers", roomId: a.roomId }, body, options);
}

/** `PUT /v3/user/{own id}/account_data/m.direct`: which rooms are DMs with whom. */
export function setDirectRooms(
    session: MatrixSession,
    content: Readonly<Record<string, readonly string[]>>,
    options?: CallOptions,
): Promise<Result<null>> {
    const user = ownUser(session);
    if (typeof user !== "string") return Promise.resolve(user);
    // Each list copied once: the checks and the body read the copies only.
    let entries: Array<readonly [string, unknown]>;
    try {
        entries = Object.entries(content).map(([userId, rooms]) => [userId, Array.isArray(rooms) ? [...(rooms as unknown[])] : rooms] as const);
    } catch {
        return Promise.resolve(invalid("content"));
    }
    if (
        entries.length > MAX_DIRECT_USERS ||
        !entries.every(([userId, rooms]) => isUserId(userId) && Array.isArray(rooms) && rooms.length <= MAX_DIRECT_ROOMS && rooms.every(isRoomId))
    ) {
        return Promise.resolve(invalid("content"));
    }
    const body: Record<string, string[]> = {};
    for (const [userId, rooms] of entries) body[userId] = rooms as string[];
    return call(session, { name: "account-data-put", userId: user, dataType: "m.direct" }, body, options, () => true).then((r) => (r.ok ? ok(null) : r));
}

/** `PUT /v3/user/{own id}/account_data/m.ignored_user_list`: Matrix ignored-user list for the caller. */
export function setIgnoredUsers(
    session: MatrixSession,
    userIds: readonly string[],
    options?: CallOptions,
): Promise<Result<null>> {
    const user = ownUser(session);
    if (typeof user !== "string") return Promise.resolve(user);
    let copied: unknown[];
    try {
        if (!Array.isArray(userIds) || userIds.length > MAX_IGNORED_USERS) return Promise.resolve(invalid("userIds"));
        copied = [...userIds];
    } catch {
        return Promise.resolve(invalid("userIds"));
    }
    if (!copied.every(isUserId)) return Promise.resolve(invalid("userIds"));
    const ignoredUsers: Record<string, Record<string, never>> = {};
    for (const target of copied) ignoredUsers[target] = {};
    return call(
        session,
        { name: "account-data-put", userId: user, dataType: "m.ignored_user_list" },
        { ignored_users: ignoredUsers },
        options,
        () => true,
    ).then((r) => (r.ok ? ok(null) : r));
}

// ── People and devices ──────────────────────────────────────────────────

/** `GET /v3/profile/{userId}`: confirms an exact user id exists (another home's included). `not-found` when it does not. */
export function profile(session: MatrixSession, args: { userId: string }, options?: CallOptions): Promise<Result<{ displayName: string | null }>> {
    const a = plain(args);
    if (a === null) return Promise.resolve(invalid("args"));
    if (!isUserId(a.userId)) return Promise.resolve(invalid("userId"));
    return call(session, { name: "profile", userId: a.userId }, null, options, (json) => ({ displayName: optionalText(own(json, "displayname"), 256) }));
}

export interface OwnDevice {
    readonly deviceId: string;
    readonly displayName: string | null;
    readonly lastSeenTs: number | null;
}

/** `GET /v3/devices`: this account's devices, with names and last activity. Removal goes through the backend. */
export function devices(session: MatrixSession, options?: CallOptions): Promise<Result<{ devices: OwnDevice[] }>> {
    return call(session, { name: "devices" }, null, options, (json) => {
        const list = objects(own(json, "devices"));
        if (list === null) return null;
        const out: OwnDevice[] = [];
        for (const d of list) {
            const deviceId = own(d, "device_id");
            if (!isDeviceId(deviceId)) continue;
            const ts = own(d, "last_seen_ts");
            out.push({ deviceId, displayName: optionalText(own(d, "display_name"), 256), lastSeenTs: isCount(ts, Number.MAX_SAFE_INTEGER) ? ts : null });
        }
        return { devices: out };
    });
}

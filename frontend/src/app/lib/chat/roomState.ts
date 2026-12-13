// The room state reducer: a sync response (or a /messages page) in, the
// rooms' records out. Pure: no I/O, no crypto. Everything the server sends
// is read defensively: own properties only, identifiers through the
// transport's validators, display text bounded, numbers checked, and a bound
// on everything kept. An entry that fails a check is skipped; a malformed
// section is read as absent. The records hold no plaintext: an encrypted
// event is kept whole (ciphertext and metadata), any other message event
// only by its id, sender and time.

import type { ArtifactEmbedRuntime } from "@mike/contracts";
import type { RoomEncryptionContent } from "./cryptoPortTypes";
import { own, type JsonObject } from "./matrix/http";
import { isCount, isDisplayText, isEventId, isEventType, isRoomId, isToken, isTxnId, isUserId } from "./matrix/validate";
import type { InviteState, Membership, RoomAgentAttribution, RoomAgentState } from "./model";

export const AGENT_GRANT_EVENT_TYPE = "x.agent.grant" as const;
export const AGENT_PRINCIPAL_EVENT_TYPE = "x.agent.principal" as const;
export const MAX_AGENT_GRANT_AGENTS = 8;

export const LIMITS = {
    /** Joined rooms kept. Left rooms are not kept: they go as they leave. */
    rooms: 2_000,
    /** Invites kept, apart from the joined rooms' bound: an invite is never crowded out by joined rooms. */
    invites: 500,
    /** Members kept per room: the crypto port's bound on one member list. */
    members: 10_000,
    /** Timeline events kept per room in the store (the sync window). */
    window: 200,
    /** Events read from one room's timeline in one response. */
    eventsPerChunk: 200,
    /** State events read for one room in one response. */
    statePerRoom: 20_000,
    /** An event kept whole is at most this long as JSON (the spec's 64 KiB event limit). */
    eventJson: 65_536,
    heroes: 5,
    directUsers: 1_000,
    directRooms: 100,
    powerUsers: 10_000,
    displayText: 256,
    name: 255,
    topic: 1_000,
} as const;

/** An event in a room's window, as stored. Never plaintext content. */
export type StoredEvent =
    /** `m.room.encrypted`: the whole event as received (ciphertext), for `decryptRoomEvent`. */
    | (EventBase & { readonly k: "encrypted"; readonly raw: JsonObject; readonly sessionId: string | null })
    /** Any other message-like event: its content is never kept (design H5: hidden). */
    | (EventBase & { readonly k: "plaintext" })
    | (EventBase & { readonly k: "member"; readonly userId: string; readonly membership: Membership })
    | (EventBase & { readonly k: "redacted" })
    | (EventBase & { readonly k: "other"; readonly type: string });

interface EventBase {
    readonly eventId: string;
    readonly sender: string;
    readonly ts: number | null;
    /** `unsigned.transaction_id`: set on our own events, to match a local echo. */
    readonly txnId: string | null;
    /** The pagination token before this event, when it was the first of a chunk. */
    readonly before: string | null;
}

export interface StoredMember {
    readonly m: Membership;
    readonly n: string | null;
}

export interface StoredEncryption {
    readonly status: "none" | "pending" | "hybrid" | "unsupported";
    readonly algorithm: string | null;
    /** The last `m.room.encryption` content seen, checked, for `setRoomEncryption`. */
    readonly content: RoomEncryptionContent | null;
}

export interface StoredAgentPrincipal {
    readonly owner: string;
    readonly runtime: ArtifactEmbedRuntime;
}

export interface RoomRecord {
    readonly roomId: string;
    readonly membership: Membership;
    readonly encryption: StoredEncryption;
    readonly name: string | null;
    readonly topic: string | null;
    readonly historyVisibility: string | null;
    readonly members: Readonly<Record<string, StoredMember>>;
    readonly agentGrants: Readonly<Record<string, readonly string[]>>;
    readonly agentPrincipals: Readonly<Record<string, StoredAgentPrincipal>>;
    readonly power: { readonly users: Readonly<Record<string, number>>; readonly usersDefault: number } | null;
    readonly heroes: readonly string[];
    readonly joinedCount: number | null;
    readonly invitedCount: number | null;
    readonly invite: InviteState | null;
    readonly window: readonly StoredEvent[];
    /** The token before the window when the window is empty. */
    readonly emptyBefore: string | null;
    readonly notifications: number | null;
    readonly highlights: number | null;
    readonly fullyRead: string | null;
    readonly readPrivate: string | null;
}

export interface ReduceInput {
    readonly rooms: ReadonlyMap<string, RoomRecord>;
    readonly direct: ReadonlyMap<string, string>;
    readonly ownUserId: string;
    /** An initial sync (`since: null`): every room's window is replaced, and rooms it does not name are forgotten. */
    readonly initial: boolean;
}

export interface Reduced {
    readonly rooms: Map<string, RoomRecord>;
    readonly direct: Map<string, string>;
    readonly directChanged: boolean;
    readonly changed: Set<string>;
    readonly removed: Set<string>;
    /** Rooms whose window was replaced (a gap, or an initial sync): their older pages are void. */
    readonly reset: Set<string>;
    /** Every `m.room.encryption` content in this response, in order, per room. */
    readonly encryption: ReadonlyArray<{ readonly roomId: string; readonly content: unknown }>;
    /** Joined rooms not kept, at `LIMITS.rooms`. */
    readonly skippedRooms: readonly string[];
    /** Invites not kept, at `LIMITS.invites`. */
    readonly skippedInvites: readonly string[];
    /**
     * Membership changes this response carried, per room (state and
     * timeline member events): the recipients cache applies these, never a
     * room's whole stored member list, which may be older than its own.
     */
    readonly memberChanges: ReadonlyMap<string, Readonly<Record<string, StoredMember>>>;
}

export const MEMBERSHIPS: readonly Membership[] = ["join", "invite", "leave", "ban", "knock"];
export const isMembership = (value: unknown): value is Membership => MEMBERSHIPS.includes(value as Membership);

export const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);

const objectAt = (o: JsonObject, key: string): JsonObject | null => {
    const v = own(o, key);
    return isObject(v) ? v : null;
};

/** The objects of a list field, at most `max` of them (the last ones). */
function listAt(o: JsonObject | null, key: string, max: number): JsonObject[] {
    const v = o === null ? undefined : own(o, key);
    if (!Array.isArray(v)) return [];
    return v.slice(Math.max(0, v.length - max)).filter(isObject);
}

const text = (value: unknown, max: number): string | null => (isDisplayText(value, max) ? value : null);

export function emptyRoom(roomId: string, membership: Membership): RoomRecord {
    return {
        roomId,
        membership,
        encryption: { status: "none", algorithm: null, content: null },
        name: null,
        topic: null,
        historyVisibility: null,
        members: {},
        agentGrants: {},
        agentPrincipals: {},
        power: null,
        heroes: [],
        joinedCount: null,
        invitedCount: null,
        invite: null,
        window: [],
        emptyBefore: null,
        notifications: null,
        highlights: null,
        fullyRead: null,
        readPrivate: null,
    };
}

/** A checked `m.room.encryption` content, or null when it names no algorithm the port could take. */
export function encryptionContent(content: unknown): RoomEncryptionContent | null {
    if (!isObject(content)) return null;
    const algorithm = own(content, "algorithm");
    if (!isEventType(algorithm)) return null;
    const out: { algorithm: string; rotation_period_ms?: number; rotation_period_msgs?: number } = { algorithm };
    const ms = own(content, "rotation_period_ms");
    const msgs = own(content, "rotation_period_msgs");
    if (isCount(ms, Number.MAX_SAFE_INTEGER)) out.rotation_period_ms = ms;
    if (isCount(msgs, Number.MAX_SAFE_INTEGER)) out.rotation_period_msgs = msgs;
    return out;
}

/** A mutable working copy of one room while a response is applied. */
interface Draft {
    roomId: string;
    membership: Membership;
    encryption: StoredEncryption;
    name: string | null;
    topic: string | null;
    historyVisibility: string | null;
    members: Record<string, StoredMember>;
    memberCount: number;
    agentGrants: Record<string, readonly string[]>;
    agentPrincipals: Record<string, StoredAgentPrincipal>;
    /** Membership changes seen in this response (not stored). */
    memberChanges: Record<string, StoredMember>;
    power: RoomRecord["power"];
    heroes: readonly string[];
    joinedCount: number | null;
    invitedCount: number | null;
    invite: InviteState | null;
    window: StoredEvent[];
    emptyBefore: string | null;
    notifications: number | null;
    highlights: number | null;
    fullyRead: string | null;
    readPrivate: string | null;
}

function draftOf(r: RoomRecord): Draft {
    return {
        ...r,
        members: { ...r.members },
        memberCount: Object.keys(r.members).length,
        agentGrants: { ...r.agentGrants },
        agentPrincipals: { ...r.agentPrincipals },
        memberChanges: {},
        window: [...r.window],
    };
}

function recordOf(d: Draft): RoomRecord {
    return {
        roomId: d.roomId,
        membership: d.membership,
        encryption: d.encryption,
        name: d.name,
        topic: d.topic,
        historyVisibility: d.historyVisibility,
        members: d.members,
        agentGrants: d.agentGrants,
        agentPrincipals: d.agentPrincipals,
        power: d.power,
        heroes: d.heroes,
        joinedCount: d.joinedCount,
        invitedCount: d.invitedCount,
        invite: d.invite,
        window: d.window,
        emptyBefore: d.emptyBefore,
        notifications: d.notifications,
        highlights: d.highlights,
        fullyRead: d.fullyRead,
        readPrivate: d.readPrivate,
    };
}

/**
 * Applies a sync response to the rooms. Returns new records for the rooms
 * it changed; the input is not modified.
 */
export function reduceSync(input: ReduceInput, response: JsonObject): Reduced {
    const rooms = new Map(input.rooms);
    const changed = new Set<string>();
    const removed = new Set<string>();
    const reset = new Set<string>();
    const encryption: Array<{ roomId: string; content: unknown }> = [];
    const seen = new Set<string>();
    const skippedRooms: string[] = [];
    const skippedInvites: string[] = [];
    const memberChanges = new Map<string, Record<string, StoredMember>>();
    // The rooms counted against each bound. An initial sync replaces every room: only what it names counts.
    const joinedRooms = new Set<string>();
    const invites = new Set<string>();
    if (!input.initial) for (const r of rooms.values()) (r.membership === "invite" ? invites : joinedRooms).add(r.roomId);
    const forget = (roomId: string) => {
        rooms.delete(roomId);
        removed.add(roomId);
        changed.delete(roomId);
        invites.delete(roomId);
        joinedRooms.delete(roomId);
    };

    const roomsSection = objectAt(response, "rooms");
    // Leaves first: a room that goes frees its place for a room this same response adds.
    const sections: Array<[Membership, string]> = [
        ["leave", "leave"],
        ["join", "join"],
        ["invite", "invite"],
    ];
    for (const [membership, key] of sections) {
        const section = roomsSection === null ? null : objectAt(roomsSection, key);
        if (section === null) continue;
        for (const roomId of Object.keys(section)) {
            const data = own(section, roomId);
            if (!isRoomId(roomId) || !isObject(data) || seen.has(roomId)) continue;
            // A room named as joined or invited too (a malformed answer): the joined or invited entry wins.
            if (membership === "leave" && [own(roomsSection as JsonObject, "join"), own(roomsSection as JsonObject, "invite")].some((x) => isObject(x) && isObject(own(x, roomId)))) continue;
            seen.add(roomId);
            const before = rooms.get(roomId);
            if (membership === "leave") {
                // Left, kicked, banned, or an invite rejected: the room goes now (its record, window and queue).
                if (before !== undefined) forget(roomId);
                continue;
            }
            const isInvite = membership === "invite";
            const counted = joinedRooms.has(roomId) || invites.has(roomId);
            if (!counted && (isInvite ? invites.size >= LIMITS.invites : joinedRooms.size >= LIMITS.rooms)) {
                // A room already counted always updates; another one past its bound is not kept, and the client says so.
                (isInvite ? skippedInvites : skippedRooms).push(roomId);
                if (before !== undefined) forget(roomId);
                continue;
            }
            joinedRooms.delete(roomId);
            invites.delete(roomId);
            (isInvite ? invites : joinedRooms).add(roomId);
            const draft = draftOf(before ?? emptyRoom(roomId, membership));
            draft.membership = membership;
            if (membership === "invite") {
                applyInvite(draft, data, input.ownUserId);
            } else {
                draft.invite = null;
                const replaced = applyJoinedOrLeft(draft, data, input, encryption);
                if (replaced) reset.add(roomId);
            }
            if (Object.keys(draft.memberChanges).length > 0) memberChanges.set(roomId, draft.memberChanges);
            rooms.set(roomId, recordOf(draft));
            changed.add(roomId);
            // Our own leave or ban in the joined section's state: gone as well.
            const now = draft.membership as Membership; // applyState may have changed it
            if (now === "leave" || now === "ban") forget(roomId);
        }
    }

    if (input.initial) {
        for (const roomId of input.rooms.keys()) {
            if (!seen.has(roomId)) {
                rooms.delete(roomId);
                removed.add(roomId);
            }
        }
    }

    const { direct, directChanged } = readDirect(response, input.direct);
    return { rooms, direct, directChanged, changed, removed, reset, encryption, skippedRooms, skippedInvites, memberChanges };
}

function applyInvite(d: Draft, data: JsonObject, ownUserId: string): void {
    const events = listAt(objectAt(data, "invite_state"), "events", LIMITS.statePerRoom);
    let inviter: string | null = null;
    let isDirect = false;
    const names = new Map<string, string | null>();
    for (const e of events) {
        if (own(e, "type") !== "m.room.member") continue;
        const stateKey = own(e, "state_key");
        const content = objectAt(e, "content");
        if (!isUserId(stateKey) || content === null) continue;
        names.set(stateKey, text(own(content, "displayname"), LIMITS.displayText));
        if (stateKey === ownUserId && own(content, "membership") === "invite") {
            const sender = own(e, "sender");
            inviter = isUserId(sender) ? sender : null;
            isDirect = own(content, "is_direct") === true;
        }
    }
    d.invite = { inviter, inviterDisplayName: inviter === null ? null : (names.get(inviter) ?? null), isDirect };
}

/** Applies a joined or left room's sections. Returns whether the window was replaced. */
function applyJoinedOrLeft(d: Draft, data: JsonObject, input: ReduceInput, encryption: Array<{ roomId: string; content: unknown }>): boolean {
    for (const e of listAt(objectAt(data, "state"), "events", LIMITS.statePerRoom)) applyState(d, e, input.ownUserId, encryption);

    const summary = objectAt(data, "summary");
    if (summary !== null) {
        const heroes = own(summary, "m.heroes");
        if (Array.isArray(heroes)) d.heroes = heroes.filter(isUserId).slice(0, LIMITS.heroes);
        const joined = own(summary, "m.joined_member_count");
        const invited = own(summary, "m.invited_member_count");
        if (isCount(joined, Number.MAX_SAFE_INTEGER)) d.joinedCount = joined;
        if (isCount(invited, Number.MAX_SAFE_INTEGER)) d.invitedCount = invited;
    }

    const unread = objectAt(data, "unread_notifications");
    if (unread !== null) {
        const n = own(unread, "notification_count");
        const h = own(unread, "highlight_count");
        d.notifications = isCount(n, Number.MAX_SAFE_INTEGER) ? n : null;
        d.highlights = isCount(h, Number.MAX_SAFE_INTEGER) ? h : null;
    }

    for (const e of listAt(objectAt(data, "account_data"), "events", 100)) {
        const content = objectAt(e, "content");
        const id = content === null ? undefined : own(content, "event_id");
        if (own(e, "type") === "m.fully_read" && isEventId(id)) d.fullyRead = id;
    }

    for (const e of listAt(objectAt(data, "ephemeral"), "events", 100)) {
        if (own(e, "type") !== "m.receipt") continue;
        const content = objectAt(e, "content");
        if (content === null) continue;
        for (const eventId of Object.keys(content)) {
            const byType = own(content, eventId);
            const priv = isObject(byType) ? own(byType, "m.read.private") : undefined;
            if (isEventId(eventId) && isObject(priv) && isObject(own(priv, input.ownUserId))) d.readPrivate = eventId;
        }
    }

    const timeline = objectAt(data, "timeline");
    const prevBatch = timeline === null ? undefined : own(timeline, "prev_batch");
    const limited = input.initial || (timeline !== null && own(timeline, "limited") === true);
    const chunk = readTimeline(d, listAt(timeline, "events", LIMITS.eventsPerChunk), input.ownUserId, encryption, isToken(prevBatch) ? prevBatch : null);
    if (limited) {
        d.window = chunk;
        d.emptyBefore = isToken(prevBatch) ? prevBatch : null;
    } else {
        const known = new Set(d.window.map((e) => e.eventId));
        for (const e of chunk) if (!known.has(e.eventId)) d.window.push(e);
    }
    d.window = trimWindow(d.window);
    return limited;
}

/**
 * The window bounded to the newest `LIMITS.window` events, never fewer.
 * Paging back must leave no gap, so the first event kept carries the
 * nearest pagination token at or after the cut (paging back from a later
 * chunk's token re-reads events already kept, which are skipped, and then
 * the ones cut). With no such token, the first event carries none: older
 * events are then out of reach, and the window is still kept.
 */
export function trimWindow(window: StoredEvent[]): StoredEvent[] {
    if (window.length <= LIMITS.window) return window;
    const kept = window.slice(window.length - LIMITS.window);
    const token = kept.find((e) => e.before !== null)?.before ?? null;
    return kept[0].before === token ? kept : [{ ...kept[0], before: token }, ...kept.slice(1)];
}

function applyState(d: Draft, e: JsonObject, ownUserId: string, encryption: Array<{ roomId: string; content: unknown }>): void {
    const type = own(e, "type");
    const stateKey = own(e, "state_key");
    const content = objectAt(e, "content") ?? {};
    if (typeof stateKey !== "string") return;
    switch (type) {
        case "m.room.encryption":
            if (stateKey !== "") return;
            encryption.push({ roomId: d.roomId, content });
            d.encryption = nextEncryption(d.encryption, content);
            return;
        case "m.room.member": {
            if (!isUserId(stateKey)) return;
            const membership = own(content, "membership");
            if (!isMembership(membership)) return;
            const change = { m: membership, n: text(own(content, "displayname"), LIMITS.displayText) };
            d.memberChanges[stateKey] = change;
            if (d.members[stateKey] === undefined) {
                if (d.memberCount >= LIMITS.members) return;
                d.memberCount += 1;
            }
            d.members[stateKey] = change;
            if (stateKey === ownUserId && d.membership !== "invite") {
                if (membership === "ban" || membership === "leave") d.membership = membership;
            }
            return;
        }
        case "m.room.name":
            if (stateKey === "") d.name = text(own(content, "name"), LIMITS.name);
            return;
        case "m.room.topic":
            if (stateKey === "") d.topic = text(own(content, "topic"), LIMITS.topic);
            return;
        case "m.room.history_visibility":
            if (stateKey === "") d.historyVisibility = text(own(content, "history_visibility"), 64);
            return;
        case "m.room.power_levels": {
            if (stateKey !== "") return;
            const users = objectAt(content, "users");
            const out: Record<string, number> = {};
            let n = 0;
            for (const userId of users === null ? [] : Object.keys(users)) {
                const level = own(users as JsonObject, userId);
                if (n >= LIMITS.powerUsers || !isUserId(userId) || typeof level !== "number" || !Number.isSafeInteger(level)) continue;
                out[userId] = level;
                n += 1;
            }
            const def = own(content, "users_default");
            d.power = { users: out, usersDefault: typeof def === "number" && Number.isSafeInteger(def) ? def : 0 };
            return;
        }
        case AGENT_GRANT_EVENT_TYPE: {
            if (!isUserId(stateKey)) return;
            const sender = own(e, "sender");
            if (!isUserId(sender) || sender !== stateKey) return;
            const rawContent = own(e, "content");
            if (!isObject(rawContent) || own(rawContent, "v") !== 1) return;
            const agentsRaw = own(rawContent, "agents");
            if (!Array.isArray(agentsRaw) || agentsRaw.length > MAX_AGENT_GRANT_AGENTS) return;
            const agents: string[] = [];
            const seenAgents = new Set<string>();
            for (const a of agentsRaw) {
                if (!isUserId(a) || seenAgents.has(a)) return;
                seenAgents.add(a);
                agents.push(a);
            }
            if (agents.length === 0) {
                delete d.agentGrants[stateKey];
                return;
            }
            if (own(d.agentGrants as JsonObject, stateKey) === undefined && Object.keys(d.agentGrants).length >= LIMITS.members) return;
            d.agentGrants[stateKey] = agents;
            return;
        }
        case AGENT_PRINCIPAL_EVENT_TYPE: {
            if (!isUserId(stateKey)) return;
            const sender = own(e, "sender");
            if (!isUserId(sender) || sender !== stateKey) return;
            const rawContent = own(e, "content");
            if (!isObject(rawContent) || own(rawContent, "v") !== 1) return;
            const owner = own(rawContent, "owner");
            const runtime = own(rawContent, "runtime");
            if (!isUserId(owner) || (runtime !== "private-agent" && runtime !== "computer")) return;
            if (own(d.agentPrincipals as JsonObject, stateKey) === undefined && Object.keys(d.agentPrincipals).length >= LIMITS.members) return;
            d.agentPrincipals[stateKey] = { owner, runtime };
            return;
        }
        default:
            return;
    }
}

/**
 * The room's encryption after a new `m.room.encryption` content. Once
 * unsupported, always unsupported; content that names no valid algorithm
 * is unsupported at once; a change of algorithm waits for the port's answer
 * (which is `unsupported`: the port marks such a room for good). The same
 * algorithm again keeps a settled state; it is still fed to the port.
 */
export function nextEncryption(current: StoredEncryption, raw: unknown): StoredEncryption {
    if (current.status === "unsupported") return current;
    const content = encryptionContent(raw);
    if (content === null) {
        const algorithm = isObject(raw) ? own(raw, "algorithm") : undefined;
        return { status: "unsupported", algorithm: isDisplayText(algorithm, 255) ? algorithm : null, content: current.content };
    }
    const same = current.status === "hybrid" && current.algorithm === content.algorithm;
    return { status: same ? "hybrid" : "pending", algorithm: content.algorithm, content };
}

/** Reads one chunk of timeline events (sync order), applying their state and redactions. */
function readTimeline(
    d: Draft,
    events: readonly JsonObject[],
    ownUserId: string,
    encryption: Array<{ roomId: string; content: unknown }>,
    before: string | null,
): StoredEvent[] {
    const out: StoredEvent[] = [];
    const ids = new Set<string>();
    for (const e of events) {
        const stored = storedEvent(e, out.length === 0 ? before : null);
        if (stored === null) continue;
        if (typeof own(e, "state_key") === "string") applyState(d, e, ownUserId, encryption);
        if (stored === "redaction") {
            const content = objectAt(e, "content");
            const target = own(e, "redacts") ?? (content === null ? undefined : own(content, "redacts"));
            if (isEventId(target)) {
                d.window = d.window.map((x) => (x.eventId === target ? redact(x) : x));
                for (let i = 0; i < out.length; i += 1) if (out[i].eventId === target) out[i] = redact(out[i]);
            }
            continue;
        }
        if (ids.has(stored.eventId)) continue;
        ids.add(stored.eventId);
        out.push(stored);
    }
    return out;
}

const redact = (e: StoredEvent): StoredEvent => ({ k: "redacted", eventId: e.eventId, sender: e.sender, ts: e.ts, txnId: e.txnId, before: e.before });

/**
 * One timeline event as stored, "redaction" for a redaction (applied, not
 * kept), or null when it is not a well-formed event. State events other
 * than membership are applied and not kept in the window.
 */
export function storedEvent(e: JsonObject, before: string | null): StoredEvent | "redaction" | null {
    const eventId = own(e, "event_id");
    const type = own(e, "type");
    const sender = own(e, "sender");
    if (!isEventId(eventId) || !isEventType(type) || !isUserId(sender)) return null;
    const tsRaw = own(e, "origin_server_ts");
    const unsigned = objectAt(e, "unsigned");
    const txnRaw = unsigned === null ? undefined : own(unsigned, "transaction_id");
    const base: EventBase = {
        eventId,
        sender,
        ts: isCount(tsRaw, Number.MAX_SAFE_INTEGER) ? tsRaw : null,
        txnId: isTxnId(txnRaw) ? txnRaw : null,
        before,
    };
    const content = objectAt(e, "content");
    const stateKey = own(e, "state_key");
    if (type === "m.room.redaction") return "redaction";
    if (unsigned !== null && own(unsigned, "redacted_because") !== undefined) return { ...base, k: "redacted" };
    if (typeof stateKey === "string") {
        if (type !== "m.room.member" || !isUserId(stateKey)) return { ...base, k: "other", type };
        const membership = content === null ? undefined : own(content, "membership");
        return isMembership(membership) ? { ...base, k: "member", userId: stateKey, membership } : { ...base, k: "other", type };
    }
    if (type === "m.room.encrypted") {
        if (content === null || Object.keys(content).length === 0) return { ...base, k: "redacted" };
        let json: string;
        try {
            json = JSON.stringify(e);
        } catch {
            return null;
        }
        if (json.length > LIMITS.eventJson) return { ...base, k: "other", type };
        const sessionId = own(content, "session_id");
        return { ...base, k: "encrypted", raw: JSON.parse(json) as JsonObject, sessionId: isDisplayText(sessionId, 255) ? sessionId : null };
    }
    if (type === "m.room.message" || type === "m.sticker") return { ...base, k: "plaintext" };
    return { ...base, k: "other", type };
}

/** Events of one `/messages` page (newest first, `dir: "b"`), as stored, oldest first; `before` on the oldest. */
export function readPage(chunk: readonly JsonObject[], end: string | null): StoredEvent[] {
    const out: StoredEvent[] = [];
    const ids = new Set<string>();
    for (const e of chunk.slice(0, LIMITS.eventsPerChunk)) {
        const stored = storedEvent(e, null);
        if (stored === null || stored === "redaction" || ids.has(stored.eventId)) continue;
        ids.add(stored.eventId);
        out.unshift(stored);
    }
    if (out.length > 0) out[0] = { ...out[0], before: end };
    return out;
}

function readDirect(response: JsonObject, current: ReadonlyMap<string, string>): { direct: Map<string, string>; directChanged: boolean } {
    let content: JsonObject | null = null;
    for (const e of listAt(objectAt(response, "account_data"), "events", 100)) {
        if (own(e, "type") === "m.direct") content = objectAt(e, "content");
    }
    if (content === null) return { direct: new Map(current), directChanged: false };
    const direct = new Map<string, string>();
    for (const userId of Object.keys(content).slice(0, LIMITS.directUsers)) {
        const list = own(content, userId);
        if (!isUserId(userId) || !Array.isArray(list)) continue;
        for (const roomId of list.slice(0, LIMITS.directRooms)) if (isRoomId(roomId) && !direct.has(roomId)) direct.set(roomId, userId);
    }
    return { direct, directChanged: true };
}

/**
 * The users a room's messages are encrypted for (`prepareRoom` and the
 * port's `EncryptInput.members`): the JOINED members only, whatever the
 * room's history visibility says. An invited member gets no key until they
 * join, and then reads from the point they joined (the mission's default
 * policy: no prior history for new members; unaccepted invites are
 * refused). The room's `historyVisibility` stays in its state for the UI to
 * show. Honouring `invited` or `shared` (keys to invited members) is an
 * owner decision, not taken (README).
 */
export function recipients(members: Readonly<Record<string, StoredMember>>): string[] {
    return Object.keys(members).filter((u) => members[u].m === "join");
}

export function emptyRoomAgentState(): RoomAgentState {
    return { grants: {}, principals: {}, knownAgents: [], agents: {} };
}

/**
 * Derives typed room agent state from `x.agent.grant`, `x.agent.principal`,
 * and current room membership. An agent has a confirmed owner ONLY when
 * `x.agent.grant[owner]` lists the agent, `x.agent.principal[agent]` names
 * that owner, AND `owner` is a currently joined member of the room.
 */
export function deriveRoomAgentState(
    agentGrants: Readonly<Record<string, readonly string[]>>,
    agentPrincipals: Readonly<Record<string, StoredAgentPrincipal>>,
    members: Readonly<Record<string, StoredMember>>,
): RoomAgentState {
    const knownSet = new Set<string>();
    for (const agentId of Object.keys(agentPrincipals)) knownSet.add(agentId);
    for (const list of Object.values(agentGrants)) {
        for (const agentId of list) knownSet.add(agentId);
    }
    const knownAgents = [...knownSet];
    const agents: Record<string, RoomAgentAttribution> = {};
    for (const agentId of knownAgents) {
        const principal = own(agentPrincipals as JsonObject, agentId) as StoredAgentPrincipal | undefined;
        if (principal !== undefined) {
            const owner = principal.owner;
            const grantList = own(agentGrants as JsonObject, owner) as readonly string[] | undefined;
            const ownerJoined = (own(members as JsonObject, owner) as StoredMember | undefined)?.m === "join";
            const ownerConfirmed = grantList !== undefined && grantList.includes(agentId) && ownerJoined;
            agents[agentId] = {
                agentUserId: agentId,
                ownerUserId: owner,
                runtime: principal.runtime,
                ownerConfirmed,
            };
        } else {
            agents[agentId] = {
                agentUserId: agentId,
                ownerUserId: null,
                runtime: null,
                ownerConfirmed: false,
            };
        }
    }
    return {
        grants: agentGrants,
        principals: agentPrincipals,
        knownAgents,
        agents,
    };
}

export function roomAgentState(room: Pick<RoomRecord, "agentGrants" | "agentPrincipals" | "members">): RoomAgentState {
    return deriveRoomAgentState(room.agentGrants, room.agentPrincipals, room.members);
}

export function isConfirmedAgentOwner(agentState: RoomAgentState, agentUserId: string, ownerUserId: string): boolean {
    const attr = own(agentState.agents as JsonObject, agentUserId) as RoomAgentAttribution | undefined;
    return attr !== undefined && attr.ownerConfirmed && attr.ownerUserId === ownerUserId;
}

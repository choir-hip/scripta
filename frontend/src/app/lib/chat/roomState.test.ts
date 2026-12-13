// The room-state reducer against well-formed and hostile sync bodies: every
// field read defensively, every list bounded, nothing auto-joined, no
// plaintext kept.

import { describe, expect, it } from "vitest";
import type { JsonObject } from "./matrix/http";
import {
    AGENT_GRANT_EVENT_TYPE,
    AGENT_PRINCIPAL_EVENT_TYPE,
    deriveRoomAgentState,
    emptyRoom,
    emptyRoomAgentState,
    encryptionContent,
    isConfirmedAgentOwner,
    isMembership,
    LIMITS,
    MAX_AGENT_GRANT_AGENTS,
    nextEncryption,
    readPage,
    recipients,
    reduceSync,
    roomAgentState,
    storedEvent,
    trimWindow,
    type RoomRecord,
    type StoredEvent,
} from "./roomState";

const ME = "@me:hs.example";
const BOB = "@bob:hs.example";
const R = "!r:hs.example";

let n = 0;
const id = () => `$x${++n}:hs.example`;
const ev = (over: Record<string, unknown> = {}) => ({ type: "m.room.encrypted", event_id: id(), sender: BOB, origin_server_ts: 5, content: { algorithm: "a", ciphertext: "c", session_id: "s" }, ...over });
const st = (type: string, content: unknown, stateKey: unknown = "", over: Record<string, unknown> = {}) => ({ type, state_key: stateKey, sender: BOB, event_id: id(), content, ...over });

function reduce(rooms: Record<string, unknown>, opts: { before?: Map<string, RoomRecord>; initial?: boolean; extra?: Record<string, unknown>; direct?: Map<string, string> } = {}) {
    return reduceSync({ rooms: opts.before ?? new Map(), direct: opts.direct ?? new Map(), ownUserId: ME, initial: opts.initial ?? false }, { next_batch: "n", rooms, ...opts.extra } as JsonObject);
}
const room = (r: ReturnType<typeof reduce>, roomId = R) => r.rooms.get(roomId) as RoomRecord;
const joinedRoom = (data: Record<string, unknown>) => ({ join: { [R]: data } });

describe("rooms and sections", () => {
    it("a body with no rooms, or sections of the wrong type, changes nothing", () => {
        for (const rooms of [undefined, 7, [], { join: [] }, { join: null, invite: "x" }]) {
            const r = reduceSync({ rooms: new Map(), direct: new Map(), ownUserId: ME, initial: false }, { rooms } as JsonObject);
            expect(r.changed.size).toBe(0);
        }
    });

    it("bad room ids, non-object entries, __proto__ and duplicates across sections are skipped", () => {
        const join = JSON.parse(`{"__proto__": {}, "not-a-room": {}, "${R}": {}, "!bad:hs": 5}`);
        const r = reduce({ join, leave: { [R]: {} }, invite: { [R]: {} } });
        expect([...r.changed]).toEqual([R, "!bad:hs"].filter((x) => r.rooms.has(x)));
        expect(room(r).membership).toBe("join");
        expect(r.rooms.has("not-a-room")).toBe(false);
    });

    it("an initial sync forgets rooms it does not name and replaces windows", () => {
        const first = reduce({ join: { [R]: { timeline: { events: [ev()] } }, "!b:hs.example": {} } });
        const again = reduce({ join: { [R]: { timeline: { events: [ev()] } } } }, { before: first.rooms, initial: true });
        expect([...again.removed]).toEqual(["!b:hs.example"]);
        expect(again.reset.has(R)).toBe(true);
        expect(room(again).window).toHaveLength(1);
    });

    it("an invite is never joined: the room stays an invite, with only the inviter's details", () => {
        const r = reduce({ invite: { [R]: { invite_state: { events: [
            st("m.room.member", { membership: "invite", is_direct: "yes" }, ME, { sender: "not-a-user" }),
            st("m.room.member", { membership: "join", displayname: 5 }, BOB),
            st("m.room.member", null, "@x:hs.example"),
            st("m.room.member", {}, "bad"),
            st("m.room.name", { name: "Ignored" }),
            "junk",
        ] } } } });
        expect(room(r).invite).toEqual({ inviter: null, inviterDisplayName: null, isDirect: false });
        expect(room(r).name).toBeNull();
        const r2 = reduce({ invite: { [R]: { invite_state: { events: [st("m.room.member", { membership: "invite", is_direct: true }, ME)] } } } });
        expect(room(r2).invite).toEqual({ inviter: BOB, inviterDisplayName: null, isDirect: true });
        const r3 = reduce({ invite: { [R]: {} } });
        expect(room(r3).invite).toEqual({ inviter: null, inviterDisplayName: null, isDirect: false });
        // Joining later (by the person, elsewhere) clears the invite.
        const joined = reduce({ join: { [R]: {} } }, { before: r2.rooms });
        expect(room(joined)).toMatchObject({ membership: "join", invite: null });
    });

    it("joined rooms past their bound are skipped and named; known rooms still update; invites keep their own room", () => {
        const before = new Map<string, RoomRecord>();
        for (let i = 0; i < LIMITS.rooms; i += 1) before.set(`!r${i}:hs.example`, emptyRoom(`!r${i}:hs.example`, "join"));
        const r = reduce({ join: { "!new:hs.example": {}, "!r0:hs.example": { state: { events: [st("m.room.name", { name: "N" })] } } }, invite: { "!inv:hs.example": {} } }, { before });
        expect(r.skippedRooms).toEqual(["!new:hs.example"]);
        expect(r.skippedInvites).toEqual([]);
        expect(room(r, "!r0:hs.example").name).toBe("N");
        expect(room(r, "!inv:hs.example").membership).toBe("invite");
    });

    it("invites past their own bound are skipped and named, never silently; accepting one frees its place", () => {
        const before = new Map<string, RoomRecord>();
        for (let i = 0; i < LIMITS.invites; i += 1) before.set(`!i${i}:hs.example`, emptyRoom(`!i${i}:hs.example`, "invite"));
        const r = reduce({ invite: { "!more:hs.example": {} } }, { before });
        expect(r.skippedInvites).toEqual(["!more:hs.example"]);
        // One accepted elsewhere (now joined): the next invite fits.
        const r2 = reduce({ join: { "!i0:hs.example": {} }, invite: { "!more:hs.example": {} } }, { before });
        expect(r2.skippedInvites).toEqual([]);
        expect(room(r2, "!more:hs.example").membership).toBe("invite");
        // A joined room turned back into an invite counts as an invite again.
        const joinedBefore = new Map([["!j:hs.example", emptyRoom("!j:hs.example", "join")]]);
        const r3 = reduce({ invite: { "!j:hs.example": {} } }, { before: joinedBefore });
        expect(room(r3, "!j:hs.example").membership).toBe("invite");
    });

    it("a room left (or an invite rejected) goes at once, and frees its place; a leave for an unknown room is ignored", () => {
        const before = new Map<string, RoomRecord>();
        for (let i = 0; i < LIMITS.rooms; i += 1) before.set(`!r${i}:hs.example`, emptyRoom(`!r${i}:hs.example`, "join"));
        before.set("!inv:hs.example", emptyRoom("!inv:hs.example", "invite"));
        const r = reduce({ leave: { "!r0:hs.example": { timeline: { events: [st("m.room.encryption", { algorithm: "x.a" })] } }, "!inv:hs.example": {}, "!unknown:hs.example": {} }, join: { "!new:hs.example": {} } }, { before });
        expect([...r.removed].sort()).toEqual(["!inv:hs.example", "!r0:hs.example"]);
        expect(r.rooms.has("!r0:hs.example")).toBe(false);
        expect(r.rooms.has("!unknown:hs.example")).toBe(false);
        expect(r.changed.has("!r0:hs.example")).toBe(false);
        expect(r.encryption).toEqual([]);
        // The left room's place goes to the new room in the same response.
        expect(r.skippedRooms).toEqual([]);
        expect(r.rooms.has("!new:hs.example")).toBe(true);
    });
});

describe("bounds on an initial sync", () => {
    it("count only the rooms it names: a full store does not crowd out what the server names now", () => {
        const before = new Map<string, RoomRecord>();
        for (let i = 0; i < LIMITS.rooms; i += 1) before.set(`!r${i}:hs.example`, emptyRoom(`!r${i}:hs.example`, "join"));
        const r = reduce({ join: { "!new:hs.example": {}, "!r1:hs.example": {} } }, { before, initial: true });
        expect(r.skippedRooms).toEqual([]);
        expect([...r.rooms.keys()].sort()).toEqual(["!new:hs.example", "!r1:hs.example"]);
    });

    it("a kept room past the bound of a new initial sync is skipped and removed, never left stale", () => {
        const before = new Map([["!last:hs.example", emptyRoom("!last:hs.example", "join")]]);
        const join: Record<string, unknown> = {};
        for (let i = 0; i < LIMITS.rooms; i += 1) join[`!r${i}:hs.example`] = {};
        join["!last:hs.example"] = {};
        const r = reduce({ join }, { before, initial: true });
        expect(r.skippedRooms).toEqual(["!last:hs.example"]);
        expect(r.rooms.has("!last:hs.example")).toBe(false);
        expect(r.removed.has("!last:hs.example")).toBe(true);
    });
});

describe("the inviter", () => {
    it("comes only from our own member event, whatever other member events say and in whichever order", () => {
        const CAROL = "@carol:hs.example";
        const ours = st("m.room.member", { membership: "invite" }, ME, { sender: BOB });
        const another = st("m.room.member", { membership: "invite" }, "@dave:hs.example", { sender: CAROL });
        const r = reduce({ invite: { [R]: { invite_state: { events: [ours, another] } } } });
        expect(room(r).invite?.inviter).toBe(BOB);
        const r2 = reduce({ invite: { [R]: { invite_state: { events: [another] } } } });
        expect(room(r2).invite?.inviter).toBeNull();
        // Our own event that is not an invite names nobody.
        const r3 = reduce({ invite: { [R]: { invite_state: { events: [st("m.room.member", { membership: "join" }, ME, { sender: CAROL })] } } } });
        expect(room(r3).invite?.inviter).toBeNull();
    });
});

describe("state", () => {
    it("name, topic and history visibility: bounded display text from the empty state key only", () => {
        const r = reduce(joinedRoom({ state: { events: [
            st("m.room.name", { name: "Team" }),
            st("m.room.name", { name: "Other" }, "x"),
            st("m.room.topic", { topic: "t".repeat(LIMITS.topic + 1) }),
            st("m.room.topic", { topic: "T" }, "x"),
            st("m.room.history_visibility", { history_visibility: "joined" }),
            st("m.room.history_visibility", { history_visibility: "shared" }, "x"),
            st("m.room.name", "not an object"),
            st("m.room.name", { name: "Never" }, 5),
            st("m.room.create", {}),
        ] } }));
        expect(room(r)).toMatchObject({ name: null, topic: null, historyVisibility: "joined" });
        const r2 = reduce(joinedRoom({ state: { events: [st("m.room.name", { name: "Team" }), st("m.room.topic", { topic: "T" })] } }));
        expect(room(r2)).toMatchObject({ name: "Team", topic: "T" });
    });

    it("members: valid ids and memberships only, display names bounded, capped in number", () => {
        const r = reduce(joinedRoom({ state: { events: [
            st("m.room.member", { membership: "join", displayname: "Bob" }, BOB),
            st("m.room.member", { membership: "join", displayname: "x".repeat(LIMITS.displayText + 1) }, "@long:hs.example"),
            st("m.room.member", { membership: "dancing" }, "@c:hs.example"),
            st("m.room.member", { membership: "join" }, "nobody"),
        ] } }));
        expect(room(r).members).toEqual({ [BOB]: { m: "join", n: "Bob" }, "@long:hs.example": { m: "join", n: null } });
    });

    it("the member cap: a new member past it is dropped, a known member still changes", () => {
        const members: Record<string, { m: "join"; n: null }> = {};
        for (let i = 0; i < LIMITS.members; i += 1) members[`@u${i}:hs.example`] = { m: "join", n: null };
        const before = new Map([[R, { ...emptyRoom(R, "join"), members }]]);
        const r = reduce(joinedRoom({ state: { events: [st("m.room.member", { membership: "join" }, "@new:hs.example"), st("m.room.member", { membership: "leave" }, "@u0:hs.example")] } }), { before });
        expect(room(r).members["@new:hs.example"]).toBeUndefined();
        expect(room(r).members["@u0:hs.example"]).toEqual({ m: "leave", n: null });
    });

    it("our own leave or ban in a joined room's state: the room goes", () => {
        for (const m of ["leave", "ban"] as const) {
            const before = new Map([[R, emptyRoom(R, "join")]]);
            const r = reduce(joinedRoom({ state: { events: [st("m.room.member", { membership: m }, ME)] } }), { before });
            expect(r.rooms.has(R)).toBe(false);
            expect([...r.removed]).toEqual([R]);
        }
        const r = reduce(joinedRoom({ state: { events: [st("m.room.member", { membership: "invite" }, ME)] } }));
        expect(room(r).membership).toBe("join");
    });

    it("power levels: safe integers for valid users only; the default; a cap on entries", () => {
        const users: Record<string, unknown> = { [BOB]: 50, "@f:hs.example": 1.5, "@s:hs.example": "100", bad: 10, "@big:hs.example": 2 ** 60 };
        const r = reduce(joinedRoom({ state: { events: [st("m.room.power_levels", { users, users_default: "x" }), st("m.room.power_levels", { users: {} }, "x")] } }));
        expect(room(r).power).toEqual({ users: { [BOB]: 50 }, usersDefault: 0 });
        const r2 = reduce(joinedRoom({ state: { events: [st("m.room.power_levels", { users: [], users_default: 10 })] } }));
        expect(room(r2).power).toEqual({ users: {}, usersDefault: 10 });
        const many: Record<string, number> = {};
        for (let i = 0; i <= LIMITS.powerUsers; i += 1) many[`@u${i}:hs.example`] = 1;
        const r3 = reduce(joinedRoom({ state: { events: [st("m.room.power_levels", { users: many })] } }));
        expect(Object.keys((room(r3).power as { users: object }).users)).toHaveLength(LIMITS.powerUsers);
    });

    it("summary: heroes bounded and checked, counts only when they are counts", () => {
        const r = reduce(joinedRoom({ summary: { "m.heroes": [BOB, "bad", "@a:hs.example", "@b:hs.example", "@c:hs.example", "@d:hs.example", "@e:hs.example"], "m.joined_member_count": 3, "m.invited_member_count": -1 } }));
        expect(room(r)).toMatchObject({ heroes: [BOB, "@a:hs.example", "@b:hs.example", "@c:hs.example", "@d:hs.example"], joinedCount: 3, invitedCount: null });
        const r2 = reduce(joinedRoom({ summary: { "m.heroes": "x", "m.joined_member_count": "3", "m.invited_member_count": 2 } }));
        expect(room(r2)).toMatchObject({ heroes: [], joinedCount: null, invitedCount: 2 });
    });

    it("unread counts are hints: kept only when they are counts", () => {
        const r = reduce(joinedRoom({ unread_notifications: { notification_count: 4, highlight_count: 1 } }));
        expect(room(r)).toMatchObject({ notifications: 4, highlights: 1 });
        const r2 = reduce(joinedRoom({ unread_notifications: { notification_count: -4, highlight_count: 1e400 } }));
        expect(room(r2)).toMatchObject({ notifications: null, highlights: null });
    });

    it("the fully-read marker and our own private receipt", () => {
        const target = id();
        const r = reduce(joinedRoom({
            account_data: { events: [{ type: "m.fully_read", content: { event_id: target } }, { type: "m.fully_read", content: { event_id: "bad" } }, { type: "m.fully_read" }, { type: "m.tag", content: { event_id: id() } }] },
            ephemeral: { events: [
                { type: "m.typing", content: {} },
                { type: "m.receipt" },
                { type: "m.receipt", content: { [target]: { "m.read.private": { [ME]: { ts: 1 } } }, "bad-id": { "m.read.private": { [ME]: {} } }, [id()]: { "m.read.private": { [BOB]: {} } }, [id()]: { "m.read": { [ME]: {} } }, [id()]: 7 } },
            ] },
        }));
        expect(room(r)).toMatchObject({ fullyRead: target, readPrivate: target });
    });
});

describe("encryption", () => {
    const none = emptyRoom(R, "join").encryption;

    it("content is checked; rotation settings kept only when they are counts", () => {
        expect(encryptionContent({ algorithm: "x.algo", rotation_period_ms: 10, rotation_period_msgs: 5 })).toEqual({ algorithm: "x.algo", rotation_period_ms: 10, rotation_period_msgs: 5 });
        expect(encryptionContent({ algorithm: "x.algo", rotation_period_ms: -1, rotation_period_msgs: "5" })).toEqual({ algorithm: "x.algo" });
        expect(encryptionContent({ algorithm: 5 })).toBeNull();
        expect(encryptionContent("x")).toBeNull();
    });

    it("pending until the port answers; the same algorithm keeps a settled room; unsupported is for good", () => {
        const pending = nextEncryption(none, { algorithm: "x.algo" });
        expect(pending).toEqual({ status: "pending", algorithm: "x.algo", content: { algorithm: "x.algo" } });
        const hybrid = { ...pending, status: "hybrid" as const };
        expect(nextEncryption(hybrid, { algorithm: "x.algo" }).status).toBe("hybrid");
        expect(nextEncryption(hybrid, { algorithm: "m.megolm.v1.aes-sha2" }).status).toBe("pending");
        expect(nextEncryption(hybrid, { algorithm: 7 })).toEqual({ status: "unsupported", algorithm: null, content: hybrid.content });
        expect(nextEncryption(hybrid, "x")).toEqual({ status: "unsupported", algorithm: null, content: hybrid.content });
        expect(nextEncryption(hybrid, { algorithm: "has space" })).toEqual({ status: "unsupported", algorithm: "has space", content: hybrid.content });
        const unsupported = { status: "unsupported" as const, algorithm: "old", content: null };
        expect(nextEncryption(unsupported, { algorithm: "x.algo" })).toBe(unsupported);
    });

    it("every m.room.encryption in state and timeline is handed on, in order; a non-empty state key is not", () => {
        const r = reduce(joinedRoom({ state: { events: [st("m.room.encryption", { algorithm: "a.one" }), st("m.room.encryption", { algorithm: "x" }, "k")] }, timeline: { events: [st("m.room.encryption", "not an object")] } }));
        expect(r.encryption).toEqual([{ roomId: R, content: { algorithm: "a.one" } }, { roomId: R, content: {} }]);
        expect(room(r).encryption.status).toBe("unsupported");
    });
});

describe("timeline", () => {
    it("events are appended without duplicates; a gap replaces the window and keeps the token", () => {
        const a = ev();
        const b = ev();
        const r1 = reduce(joinedRoom({ timeline: { events: [a], prev_batch: "p1" } }));
        expect(room(r1).window.map((e) => [e.eventId, e.before])).toEqual([[a.event_id, "p1"]]);
        const r2 = reduce(joinedRoom({ timeline: { events: [a, b, b] } }), { before: r1.rooms });
        expect(room(r2).window.map((e) => e.eventId)).toEqual([a.event_id, b.event_id]);
        const r3 = reduce(joinedRoom({ timeline: { events: [], limited: true, prev_batch: "p9" } }), { before: r2.rooms });
        expect(room(r3)).toMatchObject({ window: [], emptyBefore: "p9" });
        expect(r3.reset.has(R)).toBe(true);
        const r4 = reduce(joinedRoom({ timeline: { events: [], limited: true, prev_batch: 5 } }), { before: r2.rooms });
        expect(room(r4).emptyBefore).toBeNull();
        const r6 = reduce(joinedRoom({ timeline: { events: [{ event_id: "bad" }, ev()] } }), { before: r2.rooms });
        expect(room(r6).window).toHaveLength(3);
        const r5 = reduce(joinedRoom({ timeline: "nonsense" }), { before: r2.rooms });
        expect(room(r5).window).toHaveLength(2);
    });

    it("redactions: by top-level or content redacts, in the window and in the same chunk; the ciphertext is dropped", () => {
        const a = ev();
        const b = ev();
        const r1 = reduce(joinedRoom({ timeline: { events: [a] } }));
        const r2 = reduce(joinedRoom({ timeline: { events: [
            b,
            { type: "m.room.redaction", event_id: id(), sender: BOB, redacts: a.event_id, content: {} },
            { type: "m.room.redaction", event_id: id(), sender: BOB, content: { redacts: b.event_id } },
            { type: "m.room.redaction", event_id: id(), sender: BOB, content: { redacts: "bad" } },
            { type: "m.room.redaction", event_id: id(), sender: BOB },
        ] } }), { before: r1.rooms });
        expect(room(r2).window.map((e) => e.k)).toEqual(["redacted", "redacted"]);
        expect(JSON.stringify(room(r2))).not.toContain('"ciphertext"');
    });

    it("the window keeps the newest events, never fewer than the bound, with the nearest token at or after the cut", () => {
        const make = (i: number, before: string | null): StoredEvent => ({ k: "plaintext", eventId: `$w${i}:hs`, sender: BOB, ts: 1, txnId: null, before });
        const small = [make(0, null)];
        expect(trimWindow(small)).toBe(small);
        // A token after the cut: the first kept event carries it (paging back re-reads kept events, then the cut ones: no gap).
        const big = Array.from({ length: LIMITS.window + 10 }, (_, i) => make(i, i === 15 ? "tok" : null));
        const cut = trimWindow(big);
        expect(cut).toHaveLength(LIMITS.window);
        expect(cut[0]).toMatchObject({ eventId: "$w10:hs", before: "tok" });
        expect(cut.find((e) => e.eventId === "$w15:hs")?.before).toBe("tok");
        // Exactly at the cut: unchanged.
        const at = Array.from({ length: LIMITS.window + 3 }, (_, i) => make(i, i === 3 ? "t3" : null));
        expect(trimWindow(at)[0]).toBe(at[3]);
        // No token at all after the cut: the window is still kept whole, with no older paging.
        const noToken = Array.from({ length: LIMITS.window + 1 }, (_, i) => make(i, i === 0 ? "old" : null));
        const kept = trimWindow(noToken);
        expect(kept).toHaveLength(LIMITS.window);
        expect(kept[0].before).toBeNull();
    });

    it("150 events, then 100 more without prev_batch: the window holds the newest 200, never nothing", () => {
        const first = reduce(joinedRoom({ timeline: { events: Array.from({ length: 150 }, () => ev()), prev_batch: "p0", limited: true } }));
        const second = reduce(joinedRoom({ timeline: { events: Array.from({ length: 100 }, () => ev()) } }), { before: first.rooms });
        expect(room(second).window).toHaveLength(LIMITS.window);
    });

    it("membership changes of this response are reported per room (state and timeline), past the member cap too", () => {
        const members: Record<string, { m: "join"; n: null }> = {};
        for (let i = 0; i < LIMITS.members; i += 1) members[`@u${i}:hs.example`] = { m: "join", n: null };
        const before = new Map([[R, { ...emptyRoom(R, "join"), members }]]);
        const r = reduce(joinedRoom({ state: { events: [st("m.room.member", { membership: "join" }, "@new:hs.example")] }, timeline: { events: [{ ...st("m.room.member", { membership: "leave" }, "@u1:hs.example"), origin_server_ts: 1 }] } }), { before });
        expect(r.memberChanges.get(R)).toEqual({ "@new:hs.example": { m: "join", n: null }, "@u1:hs.example": { m: "leave", n: null } });
        expect(reduce(joinedRoom({})).memberChanges.size).toBe(0);
    });

    it("a timeline longer than the chunk bound keeps its last events", () => {
        const events = Array.from({ length: LIMITS.eventsPerChunk + 3 }, () => ev());
        const r = reduce(joinedRoom({ timeline: { events } }));
        expect(room(r).window[0].eventId).toBe(events[3].event_id);
    });
});

describe("storedEvent: hostile bodies", () => {
    it("events without a valid id, type or sender are dropped", () => {
        for (const bad of [{ event_id: "x" }, { type: 5 }, { sender: "bob" }, { type: "" }]) expect(storedEvent(ev(bad) as JsonObject, null)).toBeNull();
    });

    it("ids, timestamps and transaction ids are checked", () => {
        expect(storedEvent(ev({ origin_server_ts: -1, unsigned: { transaction_id: 5 } }) as JsonObject, "b")).toMatchObject({ ts: null, txnId: null, before: "b" });
        expect(storedEvent(ev({ unsigned: { transaction_id: "t1" } }) as JsonObject, null)).toMatchObject({ ts: 5, txnId: "t1" });
    });

    it("plaintext messages keep no content", () => {
        for (const type of ["m.room.message", "m.sticker"]) {
            const s = storedEvent(ev({ type, content: { body: "SECRET" } }) as JsonObject, null);
            expect(s).toMatchObject({ k: "plaintext" });
            expect(JSON.stringify(s)).not.toContain("SECRET");
        }
    });

    it("redacted, state, membership and other events", () => {
        expect(storedEvent(ev({ unsigned: { redacted_because: {} } }) as JsonObject, null)).toMatchObject({ k: "redacted" });
        expect(storedEvent(ev({ type: "m.room.topic", state_key: "" }) as JsonObject, null)).toMatchObject({ k: "other", type: "m.room.topic" });
        expect(storedEvent(ev({ type: "m.room.member", state_key: "bad" }) as JsonObject, null)).toMatchObject({ k: "other" });
        expect(storedEvent(ev({ type: "m.room.member", state_key: BOB, content: { membership: "nope" } }) as JsonObject, null)).toMatchObject({ k: "other" });
        expect(storedEvent(ev({ type: "m.room.member", state_key: BOB, content: null }) as JsonObject, null)).toMatchObject({ k: "other" });
        expect(storedEvent(ev({ type: "m.room.member", state_key: BOB, content: { membership: "join" } }) as JsonObject, null)).toMatchObject({ k: "member", userId: BOB, membership: "join" });
        expect(storedEvent(ev({ type: "m.reaction" }) as JsonObject, null)).toMatchObject({ k: "other", type: "m.reaction" });
    });

    it("encrypted events: empty content is redacted; oversized is not kept whole; a cycle is dropped; the session id is checked", () => {
        expect(storedEvent(ev({ content: {} }) as JsonObject, null)).toMatchObject({ k: "redacted" });
        expect(storedEvent(ev({ content: null }) as JsonObject, null)).toMatchObject({ k: "redacted" });
        expect(storedEvent(ev({ content: { ciphertext: "x".repeat(LIMITS.eventJson) } }) as JsonObject, null)).toMatchObject({ k: "other", type: "m.room.encrypted" });
        const cyclic = ev() as Record<string, unknown>;
        (cyclic.content as Record<string, unknown>).self = cyclic;
        expect(storedEvent(cyclic as JsonObject, null)).toBeNull();
        expect(storedEvent(ev({ content: { ciphertext: "c", session_id: 5 } }) as JsonObject, null)).toMatchObject({ k: "encrypted", sessionId: null });
        const kept = storedEvent(ev() as JsonObject, null) as Extract<StoredEvent, { k: "encrypted" }>;
        expect(kept.sessionId).toBe("s");
    });

    it("lone surrogates and huge nesting do not break the reducer", () => {
        let deep: unknown = {};
        for (let i = 0; i < 5_000; i += 1) deep = { d: deep };
        const r = reduce(joinedRoom({ state: { events: [st("m.room.name", { name: "a\uD800" }), st("m.room.topic", deep)] }, timeline: { events: [ev({ content: { ciphertext: "c", nested: { d: 1 } } })] } }));
        expect(room(r).name).toBeNull();
        expect(room(r).window).toHaveLength(1);
    });
});

describe("pages, m.direct and recipients", () => {
    it("a /messages page: newest-first in, oldest-first out, the end token on the oldest, duplicates and redactions skipped", () => {
        const a = ev();
        const b = ev();
        const page = readPage([b, a, a, { type: "m.room.redaction", event_id: id(), sender: BOB }, { junk: true }] as JsonObject[], "end");
        expect(page.map((e) => [e.eventId, e.before])).toEqual([[a.event_id, "end"], [b.event_id, null]]);
        expect(readPage([], "end")).toEqual([]);
    });

    it("m.direct: the last event wins; bad users, rooms and lists are skipped; bounded", () => {
        const r = reduce({}, { extra: { account_data: { events: [
            { type: "m.direct", content: { [BOB]: ["!old:hs.example"] } },
            { type: "m.push_rules", content: {} },
            { type: "m.direct", content: { [BOB]: [R, "bad", R], "@c:hs.example": [R, "!c:hs.example"], nobody: [R], "@d:hs.example": "!d:hs.example" } },
        ] } } });
        expect(r.directChanged).toBe(true);
        expect([...r.direct]).toEqual([[R, BOB], ["!c:hs.example", "@c:hs.example"]]);
        const none = reduce({}, { direct: new Map([[R, BOB]]) });
        expect(none.directChanged).toBe(false);
        expect([...none.direct]).toEqual([[R, BOB]]);
    });

    it("recipients: joined members only (never invited, left, banned or knocking)", () => {
        const members = { [ME]: { m: "join", n: null }, [BOB]: { m: "invite", n: null }, "@l:hs.example": { m: "leave", n: null }, "@b:hs.example": { m: "ban", n: null }, "@k:hs.example": { m: "knock", n: null }, "@j:hs.example": { m: "join", n: null } } as const;
        expect(recipients(members)).toEqual([ME, "@j:hs.example"]);
    });

    it("isMembership", () => {
        expect(["join", "invite", "leave", "ban", "knock"].every(isMembership)).toBe(true);
        expect(isMembership("joined")).toBe(false);
    });
});

describe("x.agent.grant and x.agent.principal state reducer", () => {
    const AGENT = "@aaaaaaaaaaaaaaaaaaaaa:hs.example";
    const AGENT2 = "@abbbbbbbbbbbbbbbbbbbb:hs.example";

    it("parses valid grants and principals, enforces sender === state_key, and computes ownerConfirmed", () => {
        const r1 = reduce(
            joinedRoom({
                state: {
                    events: [
                        st("m.room.member", { membership: "join" }, BOB),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: [AGENT] }, BOB, { sender: BOB }),
                        st(AGENT_PRINCIPAL_EVENT_TYPE, { v: 1, owner: BOB, runtime: "private-agent" }, AGENT, { sender: AGENT }),
                    ],
                },
            }),
        );
        const rec1 = room(r1);
        expect(rec1.agentGrants).toEqual({ [BOB]: [AGENT] });
        expect(rec1.agentPrincipals).toEqual({ [AGENT]: { owner: BOB, runtime: "private-agent" } });
        const state1 = roomAgentState(rec1);
        expect(state1.knownAgents).toEqual([AGENT]);
        expect(state1.agents[AGENT]).toEqual({
            agentUserId: AGENT,
            ownerUserId: BOB,
            runtime: "private-agent",
            ownerConfirmed: true,
        });
        expect(isConfirmedAgentOwner(state1, AGENT, BOB)).toBe(true);
        expect(isConfirmedAgentOwner(state1, AGENT, ME)).toBe(false);

        // Owner leaves -> ownerConfirmed becomes false.
        const r2 = reduce(
            joinedRoom({ timeline: { events: [{ ...st("m.room.member", { membership: "leave" }, BOB), origin_server_ts: 10 }] } }),
            { before: r1.rooms },
        );
        expect(isConfirmedAgentOwner(roomAgentState(room(r2)), AGENT, BOB)).toBe(false);

        // Owner rejoins, then revokes grant via empty agents array -> grant deleted and ownerConfirmed false.
        const r3 = reduce(
            joinedRoom({
                state: {
                    events: [
                        st("m.room.member", { membership: "join" }, BOB),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: [] }, BOB, { sender: BOB }),
                    ],
                },
            }),
            { before: r2.rooms },
        );
        expect(room(r3).agentGrants).toEqual({});
        expect(isConfirmedAgentOwner(roomAgentState(room(r3)), AGENT, BOB)).toBe(false);
    });

    it("handles grant-only and computer runtime principals", () => {
        const r = reduce(
            joinedRoom({
                state: {
                    events: [
                        st("m.room.member", { membership: "join" }, ME),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: [AGENT, AGENT2] }, ME, { sender: ME }),
                        st(AGENT_PRINCIPAL_EVENT_TYPE, { v: 1, owner: ME, runtime: "computer" }, AGENT2, { sender: AGENT2 }),
                    ],
                },
            }),
        );
        const state = roomAgentState(room(r));
        expect(state.agents[AGENT]).toEqual({
            agentUserId: AGENT,
            ownerUserId: null,
            runtime: null,
            ownerConfirmed: false,
        });
        expect(state.agents[AGENT2]).toEqual({
            agentUserId: AGENT2,
            ownerUserId: ME,
            runtime: "computer",
            ownerConfirmed: true,
        });
    });

    it("ignores spoofed state_key !== sender and malformed x.agent.grant / x.agent.principal events", () => {
        const tooMany = Array.from({ length: MAX_AGENT_GRANT_AGENTS + 1 }, (_, i) => `@a${String(i).padStart(20, "a")}:hs.example`);
        const r = reduce(
            joinedRoom({
                state: {
                    events: [
                        // Spoofed senders / bad state keys
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: [AGENT] }, ME, { sender: BOB }),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: [AGENT] }, "not-a-user", { sender: "not-a-user" }),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: [AGENT] }, BOB, { sender: "not-a-user" }),
                        // Malformed grant contents
                        st(AGENT_GRANT_EVENT_TYPE, null, BOB, { sender: BOB }),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 2, agents: [AGENT] }, BOB, { sender: BOB }),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: "not-array" }, BOB, { sender: BOB }),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: tooMany }, BOB, { sender: BOB }),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: ["bad-id"] }, BOB, { sender: BOB }),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: [AGENT, AGENT] }, BOB, { sender: BOB }),
                        // Spoofed / malformed principal events
                        st(AGENT_PRINCIPAL_EVENT_TYPE, { v: 1, owner: BOB, runtime: "private-agent" }, AGENT, { sender: BOB }),
                        st(AGENT_PRINCIPAL_EVENT_TYPE, { v: 1, owner: BOB, runtime: "private-agent" }, "not-a-user", { sender: "not-a-user" }),
                        st(AGENT_PRINCIPAL_EVENT_TYPE, { v: 1, owner: BOB, runtime: "private-agent" }, AGENT, { sender: "not-a-user" }),
                        st(AGENT_PRINCIPAL_EVENT_TYPE, "bad", AGENT, { sender: AGENT }),
                        st(AGENT_PRINCIPAL_EVENT_TYPE, { v: 2, owner: BOB, runtime: "private-agent" }, AGENT, { sender: AGENT }),
                        st(AGENT_PRINCIPAL_EVENT_TYPE, { v: 1, owner: "bad", runtime: "private-agent" }, AGENT, { sender: AGENT }),
                        st(AGENT_PRINCIPAL_EVENT_TYPE, { v: 1, owner: BOB, runtime: "browser" }, AGENT, { sender: AGENT }),
                    ],
                },
            }),
        );
        expect(room(r).agentGrants).toEqual({});
        expect(room(r).agentPrincipals).toEqual({});
        expect(deriveRoomAgentState({}, {}, {})).toEqual(emptyRoomAgentState());
    });

    it("enforces member cap on new agentGrants and agentPrincipals while allowing updates to existing keys", () => {
        const agentGrants: Record<string, readonly string[]> = {};
        const agentPrincipals: Record<string, { readonly owner: string; readonly runtime: "private-agent" }> = {};
        for (let i = 0; i < LIMITS.members; i += 1) {
            agentGrants[`@u${i}:hs.example`] = [AGENT];
            agentPrincipals[`@ag${i}:hs.example`] = { owner: BOB, runtime: "private-agent" };
        }
        const before = new Map([[R, { ...emptyRoom(R, "join"), agentGrants, agentPrincipals }]]);
        const r = reduce(
            joinedRoom({
                state: {
                    events: [
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: [AGENT] }, "@newowner:hs.example", { sender: "@newowner:hs.example" }),
                        st(AGENT_GRANT_EVENT_TYPE, { v: 1, agents: [AGENT2] }, "@u0:hs.example", { sender: "@u0:hs.example" }),
                        st(AGENT_PRINCIPAL_EVENT_TYPE, { v: 1, owner: BOB, runtime: "computer" }, "@newagent:hs.example", { sender: "@newagent:hs.example" }),
                        st(AGENT_PRINCIPAL_EVENT_TYPE, { v: 1, owner: ME, runtime: "computer" }, "@ag0:hs.example", { sender: "@ag0:hs.example" }),
                    ],
                },
            }),
            { before },
        );
        expect(room(r).agentGrants["@newowner:hs.example"]).toBeUndefined();
        expect(room(r).agentGrants["@u0:hs.example"]).toEqual([AGENT2]);
        expect(room(r).agentPrincipals["@newagent:hs.example"]).toBeUndefined();
        expect(room(r).agentPrincipals["@ag0:hs.example"]).toEqual({ owner: ME, runtime: "computer" });
    });
});

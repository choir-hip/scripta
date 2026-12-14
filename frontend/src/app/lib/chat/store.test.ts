// @vitest-environment node
// The client store: both implementations against one contract, the checks on
// what is read back (anything damaged or from another schema forces an
// initial sync), and IndexedDB's failures mapped to typed codes.

import { describe, expect, it } from "vitest";
import { FakeIndexedDb } from "@/__tests__/support/fakeIndexedDb";
import { emptyRoom, type RoomRecord } from "./roomState";
import {
    checkOutbox,
    checkRoom,
    checkSnapshot,
    clientStoreName,
    DEFAULT_FILTER_LIMIT,
    emptyMeta,
    IndexedDbClientStore,
    MemoryClientStore,
    STORE_SCHEMA_VERSION,
    type ClientStore,
    type Meta,
    type OutboxRecord,
} from "./store";

const USER = "@alice:hs.example";
const R1 = "!one:hs.example";
const R2 = "!two:hs.example";

const room = (roomId: string, over: Partial<RoomRecord> = {}): RoomRecord => ({
    ...emptyRoom(roomId, "join"),
    encryption: { status: "hybrid", algorithm: "x.algo", content: { algorithm: "x.algo" } },
    members: { [USER]: { m: "join", n: "Alice" } },
    power: { users: { [USER]: 100 }, usersDefault: 0 },
    window: [{ k: "encrypted", eventId: "$e:hs.example", sender: USER, ts: 1, txnId: "t1", before: "p0", raw: { type: "m.room.encrypted", content: { ciphertext: "opaque" } }, sessionId: "s" }],
    invite: null,
    ...over,
});
const meta = (over: Partial<Meta> = {}): Meta => ({ ...emptyMeta(), since: "s1", filterId: "f1", direct: [[R1, USER]], ...over });
const outbox = (txnId: string, seq: number): OutboxRecord => ({ txnId, roomId: R1, seq, content: { algorithm: "x", ciphertext: `c-${txnId}` } });

const implementations: Array<[string, () => { store: ClientStore; idb: FakeIndexedDb | null }]> = [
    ["memory", () => ({ store: new MemoryClientStore(), idb: null })],
    [
        "IndexedDB",
        () => {
            const idb = new FakeIndexedDb();
            return { store: new IndexedDbClientStore(USER, idb.asFactory()), idb };
        },
    ],
];

describe.each(implementations)("%s store", (_name, make) => {
    it("starts empty", async () => {
        const { store } = make();
        expect(await store.load()).toEqual({ ok: true, value: { meta: emptyMeta(), rooms: [], outbox: [] } });
    });

    it("keeps the position with the rooms of the same sync; removes; replaces all on an initial sync", async () => {
        const { store } = make();
        expect(await store.commit({ meta: meta(), put: [room(R1), room(R2)], remove: [], replaceAll: false })).toEqual({ ok: true, value: null });
        let loaded = await store.load();
        expect(loaded.ok && loaded.value.meta).toEqual(meta());
        expect(loaded.ok && loaded.value.rooms.map((r) => r.roomId).sort()).toEqual([R2, R1].sort());
        await store.commit({ meta: meta({ since: "s2" }), put: [], remove: [R2], replaceAll: false });
        loaded = await store.load();
        expect(loaded.ok && loaded.value.rooms.map((r) => r.roomId)).toEqual([R1]);
        await store.commit({ meta: meta({ since: "s3" }), put: [room(R2)], remove: [], replaceAll: true });
        loaded = await store.load();
        expect(loaded.ok && [loaded.value.meta.since, loaded.value.rooms.map((r) => r.roomId)]).toEqual(["s3", [R2]]);
    });

    it("the outbox: put, read back, delete", async () => {
        const { store } = make();
        await store.putOutbox(outbox("t2", 2));
        await store.putOutbox(outbox("t1", 1));
        let loaded = await store.load();
        expect(loaded.ok && loaded.value.outbox.map((o) => o.txnId).sort()).toEqual(["t1", "t2"]);
        await store.deleteOutbox("t1");
        loaded = await store.load();
        expect(loaded.ok && loaded.value.outbox).toEqual([outbox("t2", 2)]);
    });

    it("outbox preserves replyTo across put and load", async () => {
        const { store } = make();
        const pinned: OutboxRecord = { ...outbox("t-pin", 1), replyTo: { eventId: "$e1:hs", pinnedVersion: 7 } };
        const unpinned: OutboxRecord = { ...outbox("t-unpin", 2), replyTo: { eventId: "$e2:hs", pinnedVersion: null } };
        await store.putOutbox(pinned);
        await store.putOutbox(unpinned);
        const loaded = await store.load();
        expect(loaded.ok && [...loaded.value.outbox].sort((a, b) => a.seq - b.seq)).toEqual([pinned, unpinned]);
    });

    it("values are copied: a change after writing does not reach the store", async () => {
        const { store } = make();
        const r = room(R1) as { name: string | null };
        await store.commit({ meta: meta(), put: [r as RoomRecord], remove: [], replaceAll: false });
        r.name = "changed";
        const loaded = await store.load();
        expect(loaded.ok && loaded.value.rooms[0].name).toBeNull();
    });

    it("destroy deletes everything", async () => {
        const { store } = make();
        await store.commit({ meta: meta(), put: [room(R1)], remove: [], replaceAll: false });
        await store.putOutbox(outbox("t1", 1));
        expect(await store.destroy()).toEqual({ ok: true, value: null });
        if (store instanceof MemoryClientStore) {
            expect(store.destroyed).toBe(true);
            expect(await store.load()).toEqual({ ok: true, value: { meta: emptyMeta(), rooms: [], outbox: [] } });
        } else {
            expect(await store.load()).toEqual({ ok: false, code: "deleted" });
            expect(await store.reopen()).toEqual({ ok: false, code: "deleted" });
        }
    });
});

describe("what is read back is checked", () => {
    it("a damaged room record drops the position (an initial sync follows); the outbox is kept", () => {
        const good = room(R1);
        const snap = checkSnapshot(meta({ filterLimit: 5 }), [good, { ...good, roomId: "bad" }], [outbox("t1", 1), { txnId: 5 }]);
        expect(snap).toEqual({ meta: { ...emptyMeta(), filterLimit: 5 }, rooms: [], outbox: [outbox("t1", 1)] });
    });

    it("another schema version, or a damaged meta record, is read as empty", () => {
        for (const m of [{ ...meta(), schema: STORE_SCHEMA_VERSION + 1 }, "x", { ...meta(), since: 5 }, { ...meta(), filterId: 5 }, { ...meta(), filterLimit: 0 }, { ...meta(), filterLimit: 1000 }, { ...meta(), direct: [[R1]] }, { ...meta(), direct: "x" }, { ...meta(), direct: [["bad", USER]] }]) {
            expect(checkSnapshot(m, [room(R1)], []).meta).toEqual({ ...emptyMeta(), filterLimit: DEFAULT_FILTER_LIMIT });
            expect(checkSnapshot(m, [room(R1)], []).rooms).toEqual([]);
        }
        expect(checkSnapshot(meta({ since: null, filterId: null }), [], []).meta.since).toBeNull();
    });

    it("v1 -> v2 upgrade: schema 1 snapshot with rooms missing agentGrants/agentPrincipals resets rooms and since while preserving valid outbox", () => {
        const v1Meta = { schema: 1, since: "s-v1", filterId: "f-v1", filterLimit: 15, direct: [[R1, USER]] };
        const v1Room = JSON.parse(JSON.stringify(room(R1))) as Record<string, unknown>;
        delete v1Room.agentGrants;
        delete v1Room.agentPrincipals;
        expect(checkRoom(v1Room)).toBeNull();

        const keptOutbox = outbox("t-keep", 1);
        const snap = checkSnapshot(v1Meta, [v1Room], [keptOutbox]);
        expect(snap).toEqual({
            meta: { ...emptyMeta(), schema: STORE_SCHEMA_VERSION, since: null, filterLimit: DEFAULT_FILTER_LIMIT },
            rooms: [],
            outbox: [keptOutbox],
        });
    });

    it.each<[string, (r: Record<string, unknown>) => void]>([
        ["not an object", () => undefined],
        ["room id", (r) => (r.roomId = "x")],
        ["membership", (r) => (r.membership = "joined")],
        ["encryption", (r) => (r.encryption = "hybrid")],
        ["encryption status", (r) => (r.encryption = { status: "maybe", algorithm: null, content: null })],
        ["encryption algorithm", (r) => (r.encryption = { status: "hybrid", algorithm: 5, content: null })],
        ["encryption content", (r) => (r.encryption = { status: "hybrid", algorithm: "a", content: { algorithm: 5 } })],
        ["encryption content type", (r) => (r.encryption = { status: "hybrid", algorithm: "a", content: "a" })],
        ["members", (r) => (r.members = [])],
        ["member id", (r) => (r.members = { bad: { m: "join", n: null } })],
        ["member record", (r) => (r.members = { [USER]: "join" })],
        ["member membership", (r) => (r.members = { [USER]: { m: "x", n: null } })],
        ["agentGrants", (r) => (r.agentGrants = [])],
        ["agentGrants owner", (r) => (r.agentGrants = { bad: ["@a:hs"] })],
        ["agentGrants list", (r) => (r.agentGrants = { [USER]: "bad" })],
        ["agentGrants length", (r) => (r.agentGrants = { [USER]: Array.from({ length: 9 }, (_, i) => `@a${i}:hs`) })],
        ["agentGrants entry", (r) => (r.agentGrants = { [USER]: ["bad"] })],
        ["agentGrants duplicates", (r) => (r.agentGrants = { [USER]: ["@a:hs", "@a:hs"] })],
        ["agentPrincipals", (r) => (r.agentPrincipals = [])],
        ["agentPrincipals key", (r) => (r.agentPrincipals = { bad: { owner: USER, runtime: "private-agent" } })],
        ["agentPrincipals record", (r) => (r.agentPrincipals = { ["@a:hs"]: "bad" })],
        ["agentPrincipals owner", (r) => (r.agentPrincipals = { ["@a:hs"]: { owner: "bad", runtime: "private-agent" } })],
        ["agentPrincipals runtime", (r) => (r.agentPrincipals = { ["@a:hs"]: { owner: USER, runtime: "vm" } })],
        ["window", (r) => (r.window = {})],
        ["window bound", (r) => (r.window = Array.from({ length: 201 }, (_, i) => ({ k: "plaintext", eventId: `$${i}:hs`, sender: USER, ts: null, txnId: null, before: null })))],
        ["heroes", (r) => (r.heroes = ["bad"])],
        ["heroes type", (r) => (r.heroes = null)],
        ["name", (r) => (r.name = 5)],
        ["count", (r) => (r.notifications = -1)],
        ["power", (r) => (r.power = { users: {}, usersDefault: 1.5 })],
        ["power users", (r) => (r.power = { users: { [USER]: "100" }, usersDefault: 0 })],
        ["power users type", (r) => (r.power = { users: [], usersDefault: 0 })],
        ["power type", (r) => (r.power = 5)],
        ["invite", (r) => (r.invite = { inviter: "bad", inviterDisplayName: null, isDirect: false })],
        ["invite name", (r) => (r.invite = { inviter: null, inviterDisplayName: 5, isDirect: false })],
        ["invite direct", (r) => (r.invite = { inviter: null, inviterDisplayName: null, isDirect: "yes" })],
        ["invite type", (r) => (r.invite = "x")],
    ])("a room record with a bad %s is refused", (_what, damage) => {
        const r = JSON.parse(JSON.stringify(room(R1))) as Record<string, unknown>;
        damage(r);
        expect(checkRoom(_what === "not an object" ? "room" : r)).toBeNull();
    });

    it("good room records pass, with every optional field set or null", () => {
        expect(checkRoom(room(R1))).not.toBeNull();
        expect(checkRoom(room(R1, {
            agentGrants: { [USER]: ["@aaaaaaaaaaaaaaaaaaaaa:hs.example"] },
            agentPrincipals: { "@aaaaaaaaaaaaaaaaaaaaa:hs.example": { owner: USER, runtime: "computer" } },
            power: null,
            invite: { inviter: USER, inviterDisplayName: "A", isDirect: true },
            encryption: { status: "none", algorithm: null, content: null },
        }))).not.toBeNull();
        expect(checkRoom(room(R1, { invite: { inviter: null, inviterDisplayName: null, isDirect: false } }))).not.toBeNull();
    });

    it.each<[string, Record<string, unknown>]>([
        ["kind", { k: "secret" }],
        ["event id", { eventId: "x" }],
        ["sender", { sender: "x" }],
        ["timestamp", { ts: -5 }],
        ["transaction id", { txnId: 5 }],
        ["token", { before: 5 }],
        ["encrypted raw", { k: "encrypted", raw: "x" }],
        ["session id", { k: "encrypted", raw: {}, sessionId: 5 }],
        ["member user", { k: "member", userId: "x", membership: "join" }],
        ["member membership", { k: "member", userId: USER, membership: "x" }],
        ["other type", { k: "other", type: 5 }],
    ])("a window event with a bad %s is refused", (_what, over) => {
        const event = { k: "plaintext", eventId: "$e:hs", sender: USER, ts: 1, txnId: null, before: null, ...over };
        expect(checkRoom(room(R1, { window: [event as never] }))).toBeNull();
        expect(checkRoom(room(R1, { window: ["x" as never] }))).toBeNull();
    });

    it("every kind of window event passes when well-formed", () => {
        const base = { eventId: "$e:hs", sender: USER, ts: null, txnId: null, before: null };
        const window = [
            { ...base, k: "plaintext" },
            { ...base, eventId: "$f:hs", k: "redacted" },
            { ...base, eventId: "$g:hs", k: "member", userId: USER, membership: "join" },
            { ...base, eventId: "$h:hs", k: "other", type: "m.room.topic" },
            { ...base, eventId: "$i:hs", k: "encrypted", raw: {}, sessionId: null },
        ];
        expect(checkRoom(room(R1, { window: window as never }))).not.toBeNull();
    });

    it("outbox records", () => {
        expect(checkOutbox(outbox("t", 1))).toEqual(outbox("t", 1));
        const pinnedOutbox = { ...outbox("t", 1), replyTo: { eventId: "$e1:hs", pinnedVersion: 7 } };
        const unpinnedOutbox = { ...outbox("t", 2), replyTo: { eventId: "$e2:hs", pinnedVersion: null } };
        expect(checkOutbox(pinnedOutbox)).toEqual(pinnedOutbox);
        expect(checkOutbox(unpinnedOutbox)).toEqual(unpinnedOutbox);
        for (const bad of [
            "x",
            { ...outbox("t", 1), txnId: "" },
            { ...outbox("t", 1), roomId: "x" },
            { ...outbox("t", 1), seq: -1 },
            { ...outbox("t", 1), content: "c" },
            { ...outbox("t", 1), replyTo: "bad" },
            { ...outbox("t", 1), replyTo: { eventId: "bad", pinnedVersion: 7 } },
            { ...outbox("t", 1), replyTo: { eventId: "$e1:hs", pinnedVersion: 0 } },
            { ...outbox("t", 1), replyTo: { eventId: "$e1:hs", pinnedVersion: 1.5 } },
        ]) {
            expect(checkOutbox(bad)).toBeNull();
        }
    });
});

describe("IndexedDB", () => {
    const make = () => {
        const idb = new FakeIndexedDb();
        return { idb, store: new IndexedDbClientStore(USER, idb.asFactory()) };
    };

    it("a database of its own per account, with no product name in it", async () => {
        const { idb, store } = make();
        await store.load();
        expect(idb.opened).toEqual([clientStoreName(USER)]);
        expect(clientStoreName(USER)).toBe("chat-client:%40alice%3Ahs.example");
        await store.load();
        expect(idb.opened).toHaveLength(1);
    });

    it("ciphertext only: the stored records hold the encrypted event and the outbox content as given", async () => {
        const { idb, store } = make();
        await store.commit({ meta: meta(), put: [room(R1)], remove: [], replaceAll: false });
        await store.putOutbox(outbox("t1", 1));
        expect(idb.records(clientStoreName(USER), "rooms")).toEqual([room(R1)]);
        expect(idb.records(clientStoreName(USER), "outbox")).toEqual([outbox("t1", 1)]);
    });

    it("a commit that fails changes nothing: neither the position nor the rooms", async () => {
        const { idb, store } = make();
        await store.commit({ meta: meta(), put: [room(R1)], remove: [], replaceAll: false });
        idb.failNextCommit = "failed";
        expect(await store.commit({ meta: meta({ since: "s2" }), put: [room(R2)], remove: [R1], replaceAll: false })).toEqual({ ok: false, code: "failed" });
        const loaded = await store.load();
        expect(loaded.ok && [loaded.value.meta.since, loaded.value.rooms.map((r) => r.roomId)]).toEqual(["s1", [R1]]);
        idb.failNextCommit = "quota";
        expect(await store.putOutbox(outbox("t1", 1))).toEqual({ ok: false, code: "quota" });
    });

    it("an exception opening a transaction maps to a code", async () => {
        const { idb, store } = make();
        await store.load();
        idb.throwOnTransaction = "QuotaExceededError";
        expect(await store.deleteOutbox("t")).toEqual({ ok: false, code: "quota" });
        idb.throwOnTransaction = "InvalidStateError";
        expect(await store.deleteOutbox("t")).toEqual({ ok: false, code: "failed" });
    });

    it("no IndexedDB, an open error, or a blocked open: unavailable", async () => {
        for (const outcome of ["throw", "error", "blocked"] as const) {
            const { idb, store } = make();
            idb.openOutcome = outcome;
            expect(await store.load()).toEqual({ ok: false, code: "unavailable" });
        }
    });

    it("another tab's upgrade or the browser closing the connection: closed from then on", async () => {
        for (const how of ["upgrade", "closeAll"] as const) {
            const { idb, store } = make();
            await store.load();
            if (how === "upgrade") idb.upgradeElsewhere(clientStoreName(USER));
            else idb.closeAll();
            expect(await store.load()).toEqual({ ok: false, code: "closed" });
            expect(await store.putOutbox(outbox("t", 1))).toEqual({ ok: false, code: "closed" });
        }
    });

    it("closed while the open was in flight, or inside a transaction", async () => {
        const { idb, store } = make();
        const loading = store.load();
        queueMicrotask(() => queueMicrotask(() => idb.closeAll()));
        const first = await loading;
        expect(first.ok || first.code === "closed").toBe(true);

        const b = make();
        await b.store.load();
        const db = [...b.idb.connections][0];
        db.closed = true; // the browser closed it; the close event has not arrived yet
        b.idb.throwOnTransaction = null;
        const r = await b.store.putOutbox(outbox("t", 1));
        expect(r).toEqual({ ok: false, code: "failed" });
        db.onclose?.call(db, new Event("close"));
        expect(await b.store.putOutbox(outbox("t", 1))).toEqual({ ok: false, code: "closed" });
    });

    it("an abort after the connection closed reads as closed", async () => {
        const { idb, store } = make();
        await store.load();
        idb.failNextCommit = "failed";
        const writing = store.putOutbox(outbox("t", 1));
        idb.closeAll();
        expect(await writing).toEqual({ ok: false, code: "closed" });
    });

    it("an exception inside a closed connection's transaction reads as closed", async () => {
        const { idb, store } = make();
        await store.load();
        idb.throwOnTransaction = "InvalidStateError";
        const writing = store.putOutbox(outbox("t", 1));
        idb.closeAll();
        expect(await writing).toEqual({ ok: false, code: "closed" });
    });

    it("read-write transactions run one after another, in the order made; one store's commit never undoes another's", async () => {
        const { store } = make();
        await store.load();
        // Overlapping scopes, made in this order without waiting: the delete runs after the put.
        await Promise.all([store.putOutbox(outbox("t1", 1)), store.deleteOutbox("t1")]);
        let loaded = await store.load();
        expect(loaded.ok && loaded.value.outbox).toEqual([]);
        await Promise.all([store.deleteOutbox("t2"), store.putOutbox(outbox("t2", 2))]);
        loaded = await store.load();
        expect(loaded.ok && loaded.value.outbox).toEqual([outbox("t2", 2)]);
        // A commit (meta and rooms) and an outbox write at once: both land.
        await Promise.all([store.commit({ meta: meta({ since: "s9" }), put: [room(R1)], remove: [], replaceAll: false }), store.putOutbox(outbox("t3", 3))]);
        loaded = await store.load();
        expect(loaded.ok && [loaded.value.meta.since, loaded.value.outbox.map((o) => o.txnId)]).toEqual(["s9", ["t2", "t3"]]);
    });

    it("closed (another tab's upgrade, the browser) is not deleted (another tab's sign-out): reopen() works only after closed", async () => {
        const name = clientStoreName(USER);
        const upgraded = make();
        await upgraded.store.commit({ meta: meta(), put: [room(R1)], remove: [], replaceAll: false });
        upgraded.idb.upgradeElsewhere(name);
        expect(await upgraded.store.load()).toEqual({ ok: false, code: "closed" });
        expect(await upgraded.store.reopen()).toEqual({ ok: true, value: null });
        const back = await upgraded.store.load();
        expect(back.ok && back.value.meta.since).toBe("s1");
        // Reopening an open store closes its connection and opens a new one at once (and checks it).
        const before = [...upgraded.idb.connections];
        expect(await upgraded.store.reopen()).toEqual({ ok: true, value: null });
        expect(upgraded.idb.connections.size).toBe(1);
        expect(before.every((c) => !upgraded.idb.connections.has(c))).toBe(true);
        expect((await upgraded.store.load()).ok).toBe(true);

        const deleted = make();
        await deleted.store.commit({ meta: meta(), put: [room(R1)], remove: [], replaceAll: false });
        deleted.idb.deleteElsewhere(name);
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
        expect(await deleted.store.load()).toEqual({ ok: false, code: "deleted" });
        expect(await deleted.store.putOutbox(outbox("t", 1))).toEqual({ ok: false, code: "deleted" });
        expect(await deleted.store.reopen()).toEqual({ ok: false, code: "deleted" });
        expect(await deleted.store.load()).toEqual({ ok: false, code: "deleted" });
        expect(deleted.idb.databases.has(name)).toBe(false);

        const memory = new MemoryClientStore();
        expect(await memory.reopen()).toEqual({ ok: true, value: null });
        await memory.destroy();
        expect(await memory.reopen()).toEqual({ ok: false, code: "deleted" });
    });

    it("a deletion this connection never saw (it was already closed): reopen() finds another database and answers deleted, writing nothing", async () => {
        const name = clientStoreName(USER);
        const { idb, store } = make();
        await store.commit({ meta: meta(), put: [room(R1)], remove: [], replaceAll: false });
        idb.closeAll();
        expect(await store.load()).toEqual({ ok: false, code: "closed" });
        // Another tab signs out: no connection here to tell.
        idb.deleteElsewhere(name);
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
        expect(idb.databases.has(name)).toBe(false);
        expect(await store.reopen()).toEqual({ ok: false, code: "deleted" });
        // The open made a new, empty database: nothing was written to it.
        expect(idb.records(name, "meta")).toEqual([]);
        expect(await store.load()).toEqual({ ok: false, code: "deleted" });
        expect(await store.putOutbox(outbox("t", 1))).toEqual({ ok: false, code: "deleted" });
        expect(idb.records(name, "outbox")).toEqual([]);
    });

    it("the instance id: a database from an earlier page is adopted; one without the id on a reopen was replaced", async () => {
        const name = clientStoreName(USER);
        const { idb, store } = make();
        await store.commit({ meta: meta(), put: [], remove: [], replaceAll: false });
        // A later page (a new store object) adopts the database and its id; its reopen finds the same one.
        const later = new IndexedDbClientStore(USER, idb.asFactory());
        expect((await later.load()).ok).toBe(true);
        idb.closeAll();
        expect(await later.reopen()).toEqual({ ok: true, value: null });
        // The id gone (a database written before ids, or replaced and refilled): replaced.
        idb.databases.get(name)?.stores.get("meta")?.delete("instance");
        idb.closeAll();
        expect(await later.reopen()).toEqual({ ok: false, code: "deleted" });
    });

    it("the instance id: a second tab's first open adopts the id already there, never writes its own; both tabs' reopens find the same database", async () => {
        const name = clientStoreName(USER);
        const { idb, store: tabA } = make();
        expect((await tabA.load()).ok).toBe(true);
        const id = idb.records(name, "meta").find((r) => typeof r === "string");
        expect(typeof id).toBe("string");
        const tabB = new IndexedDbClientStore(USER, idb.asFactory());
        expect((await tabB.load()).ok).toBe(true);
        expect(idb.databases.get(name)?.stores.get("meta")?.get("instance")).toBe(id);
        idb.closeAll();
        expect(await tabA.reopen()).toEqual({ ok: true, value: null });
        expect(await tabB.reopen()).toEqual({ ok: true, value: null });
    });

    it("another tab's upgrade while a write is in flight: the write still lands (as IndexedDB finishes it); later calls answer closed", async () => {
        const { idb, store } = make();
        await store.load();
        const writing = store.putOutbox(outbox("t1", 1));
        // Once its transaction exists (not finished: requests run on later microtasks).
        while (!idb.databases.get(clientStoreName(USER))?.queue.length) await Promise.resolve();
        idb.upgradeElsewhere(clientStoreName(USER));
        expect(await writing).toEqual({ ok: true, value: null });
        expect(idb.records(clientStoreName(USER), "outbox")).toEqual([outbox("t1", 1)]);
        expect(await store.putOutbox(outbox("t2", 2))).toEqual({ ok: false, code: "closed" });
    });

    it("the instance check failing at open (an exception, an abort): failed, and the next call opens again", async () => {
        const { idb, store } = make();
        idb.throwOnTransaction = "InvalidStateError";
        expect(await store.load()).toEqual({ ok: false, code: "failed" });
        idb.throwOnTransaction = null;
        idb.failNextCommit = "failed";
        expect(await store.load()).toEqual({ ok: false, code: "failed" });
        expect((await store.load()).ok).toBe(true);
    });

    it("a blocked open answers unavailable; the connection that opens later is closed at once; the next call opens again", async () => {
        const name = clientStoreName(USER);
        const { idb, store } = make();
        // Another tab holds the database open: this open is blocked.
        const other = new IndexedDbClientStore(USER, idb.asFactory());
        await other.load();
        idb.openOutcome = "blocked";
        expect(await store.load()).toEqual({ ok: false, code: "unavailable" });
        idb.openOutcome = "ok";
        // The other tab closes: the blocked open now succeeds, and the store closes it (never leaked).
        for (const c of [...idb.connections]) c.close();
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
        expect([...idb.connections].filter((c) => c.name === name)).toHaveLength(0);
        expect((await store.load()).ok).toBe(true);
        expect(idb.connections.size).toBe(1);
    });

    it("destroy: deleted; before any open; and its failures", async () => {
        const { idb, store } = make();
        await store.commit({ meta: meta(), put: [room(R1)], remove: [], replaceAll: false });
        expect(await store.destroy()).toEqual({ ok: true, value: null });
        expect(idb.databases.has(clientStoreName(USER))).toBe(false);
        expect(idb.connections.size).toBe(0);
        const fresh = make();
        expect(await fresh.store.destroy()).toEqual({ ok: true, value: null });
        for (const [outcome, code] of [["throw", "unavailable"], ["error", "failed"], ["blocked", "unavailable"]] as const) {
            const f = make();
            f.idb.deleteOutcome = outcome;
            expect(await f.store.destroy()).toEqual({ ok: false, code });
        }
        const failedOpen = make();
        failedOpen.idb.openOutcome = "error";
        await failedOpen.store.load();
        expect(await failedOpen.store.destroy()).toEqual({ ok: true, value: null });
    });
});

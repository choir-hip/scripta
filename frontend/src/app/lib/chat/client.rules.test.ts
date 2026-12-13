// @vitest-environment node
// One test per rule the review named, each written to fail on the rule's
// mutation: restart and self-stops, rooms that go mid-send, the no-progress
// wait, room and invite bounds, unsent text and the store's reopen, unread
// counts, what survives a reload, the backoff and the start-over ladder, the
// retry set, and the recipients kept current from sync.

import { afterAll, describe, expect, it } from "vitest";
import { SAMPLE_ERRORS } from "@/__tests__/support/chatPortDouble";
import {
    BOB,
    CAROL,
    encrypted,
    encryptionEvent,
    harness,
    initialRoom,
    InspectableIdbStore,
    installPlaintextScan,
    joined,
    memberEvent,
    ROOM,
    ROOM2,
    roomPath,
    started,
    syncBody,
    USER,
    type Harness,
} from "@/__tests__/support/chatHarness";
import { assertFileInvariants, type Reply } from "@/__tests__/support/matrixFakeHomeserver";
import { ChatClient } from "./client";
import type { EventState } from "./model";
import { LIMITS } from "./roomState";
import { clientStoreName } from "./store";

afterAll(assertFileInvariants);
installPlaintextScan();

const DAVE = "@dave:hs.example";
const own = (h: Harness, roomId = ROOM): EventState[] => (h.client.timeline(roomId)?.entries ?? []).filter((e) => e.key.startsWith("local:")).map((e) => e.state);
const sends = (h: Harness) => h.hs.seen.filter((s) => s.method === "PUT");
const sessions = (h: Harness) => h.events.filter((e) => e.type === "session");
const membersPath = `${roomPath(ROOM)}/members`;
const membersReply = (...users: Array<[string, string]>) => ({ json: { chunk: users.map(([u, m]) => memberEvent(u, m)) } });
const sessionOf = (e: { content: unknown }) => (e.content as { session_id: string }).session_id;

function sendOk(h: Harness, text: string, roomId = ROOM): string {
    const r = h.client.sendText(roomId, text);
    if (!r.ok) throw new Error(`refused: ${r.code}`);
    return r.key;
}

// ---------------------------------------------------------------- item 2: restart and self-stops

describe("start() after a stop the loop made itself", () => {
    it("waits for the old loop: an old receiveSync in flight, a self-stop, then start() never gets sync-in-flight", async () => {
        const h = await harness();
        await started(h);
        const release = h.port.hold("receiveSync");
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.port.callsOf("receiveSync").length === 2, "the old sync held in the port");
        // A self-stop while it is in flight: the module stops under the send path.
        h.port.errors.prepareRoom = [SAMPLE_ERRORS["module-stopped"]];
        sendOk(h, "during the held sync");
        await h.until(() => h.client.status().phase === "stopped", "stopped by itself");
        // The same sync again for the new loop (the port answers it from its store).
        h.syncs.push(syncBody("s2", {}));
        const starting = h.client.start();
        await h.idle();
        // Not started yet: the old receiveSync has not settled.
        expect(h.port.callsOf("receiveSync")).toHaveLength(2);
        release();
        expect(await starting).toEqual({ ok: true });
        await h.until(() => h.port.callsOf("receiveSync").length === 3 && h.client.status().phase === "live", "the new loop's sync");
        expect(h.logs.filter((l) => l.event === "receive-sync-failed")).toEqual([]);
        expect(h.port.violations).toEqual([]);
        await h.client.stop();
    });

    it("stop() while start() waits for the old loop: the start ends there, and no loop runs", async () => {
        const h = await harness();
        await started(h);
        const release = h.port.hold("receiveSync");
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.port.callsOf("receiveSync").length === 2, "held");
        h.port.errors.prepareRoom = [SAMPLE_ERRORS["module-stopped"]];
        sendOk(h, "x");
        await h.until(() => h.client.status().phase === "stopped", "stopped by itself");
        const starting = h.client.start();
        expect(await h.client.start()).toEqual({ ok: false, code: "already-running" });
        const stopping = h.client.stop();
        release();
        expect(await starting).toEqual({ ok: false, code: "cancelled" });
        await stopping;
        await h.idle();
        expect(h.port.callsOf("receiveSync")).toHaveLength(2);
        expect(h.client.status()).toMatchObject({ phase: "stopped", stopReason: "stopped" });
    });

    it("an unexpected exception in the loop or in detached work stops it with a typed signal, never an unhandled rejection", async () => {
        const h = await harness();
        await started(h);
        h.port.takeEvents = async () => {
            throw new Error("a bug");
        };
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(h.client.status().stopReason).toBe("internal");
        expect(sessions(h).at(-1)).toEqual({ type: "session", signal: { kind: "sync-stopped", reason: "internal", code: "exception" } });
        expect(h.logs).toContainEqual({ event: "unexpected-exception", code: null, count: null });

        // Detached work (an outbox delete nobody awaits) that rejects.
        const store = new InspectableIdbStore();
        store.deleteOutbox = () => Promise.reject(new Error("a bug"));
        const h2 = await harness({ store });
        await started(h2);
        h2.port.errors.prepareRoom = [SAMPLE_ERRORS.internal];
        const key = sendOk(h2, "x");
        await h2.until(() => own(h2)[0]?.s === "failed", "failed");
        expect(h2.client.discardSend(ROOM, key)).toBe(true);
        await h2.until(() => h2.client.status().phase === "stopped", "stopped");
        expect(sessions(h2).at(-1)).toEqual({ type: "session", signal: { kind: "sync-stopped", reason: "internal", code: "exception" } });
    });
});

// ---------------------------------------------------------------- item 3: the room goes mid-send

describe("a room forgotten while its message is on the way", () => {
    it("left while the member list is out: the message fails with room-gone, nothing is encrypted or sent", async () => {
        let answer: () => void = () => undefined;
        const h = await harness({ members: () => new Promise((r) => (answer = () => r(membersReply([USER, "join"], [BOB, "join"])))) });
        await started(h);
        const key = sendOk(h, "to a room about to go");
        await h.until(() => h.hs.to(membersPath).length === 1, "members asked");
        h.syncs.push(syncBody("s2", { leave: { [ROOM]: joined({ state: [memberEvent(USER, "leave")] }) } }));
        await h.until(() => h.client.room(ROOM) === null, "left");
        answer();
        await h.until(() => h.events.some((e) => e.type === "send-state" && e.key === key) && h.port.callsOf("prepareRoom").length === 0 && h.client.status().unsentAtRisk === 1, "settled");
        await h.idle();
        expect(h.port.callsOf("prepareRoom")).toHaveLength(0);
        expect(sends(h)).toHaveLength(0);
        // Back in the room (joined again elsewhere): the failed message shows, and can be retried or discarded.
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ state: [encryptionEvent(), memberEvent(USER, "join")] }) } }));
        await h.until(() => h.client.room(ROOM) !== null && own(h).length === 1, "back");
        expect(own(h)).toEqual([{ s: "failed", failure: { code: "room-gone" }, text: "to a room about to go" }]);
        expect(h.client.discardSend(ROOM, key)).toBe(true);
        expect(h.client.status().unsentAtRisk).toBe(0);
        await h.client.stop();
    });

    it("left while the request is out: sent all the same, and done (no room to show it in)", async () => {
        let answer: () => void = () => undefined;
        const h = await harness();
        await started(h);
        h.sends.push(() => new Promise((r) => (answer = () => r({ json: { event_id: "$late:hs.example" } }))));
        sendOk(h, "in flight as we leave");
        await h.until(() => sends(h).length === 1, "in flight");
        h.syncs.push(syncBody("s2", { leave: { [ROOM]: joined({ state: [memberEvent(USER, "leave")] }) } }));
        await h.until(() => h.client.room(ROOM) === null, "left");
        answer();
        await h.until(() => h.store.outbox.size === 0, "outbox emptied");
        expect(h.client.timeline(ROOM)).toBeNull();
        expect(h.client.status()).toMatchObject({ phase: "live", unsentAtRisk: 0 });
        await h.client.stop();
    });

    it("forgotten by an initial sync while the port encrypts: room-gone when re-read after the members", async () => {
        const h = await harness();
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent(), memberEvent(USER, "join")] }), [ROOM2]: joined({ state: [encryptionEvent()] }) } }));
        // A message to ROOM2 first, held at prepareRoom; one to ROOM queued behind its own member list.
        let answer: () => void = () => undefined;
        h.hs.once("GET", membersPath, () => new Promise((r) => (answer = () => r(membersReply([USER, "join"])))));
        const key = sendOk(h, "forgotten room");
        await h.until(() => h.hs.to(membersPath).length === 1, "members asked");
        h.port.errors.receiveSync = [SAMPLE_ERRORS["sync-out-of-order"]];
        h.syncs.push(syncBody("s2", {}), syncBody("s3", { join: { [ROOM2]: joined({ state: [encryptionEvent()] }) } }));
        await h.until(() => h.client.room(ROOM) === null, "forgotten");
        answer();
        await h.until(() => h.events.some((e) => e.type === "send-state" && e.key === key) && h.client.status().unsentAtRisk === 1 && h.hs.to(membersPath).length === 1, "failed");
        await h.idle();
        expect(h.port.callsOf("prepareRoom")).toHaveLength(0);
        await h.client.stop();
    });
});

// ---------------------------------------------------------------- item 5: no progress

describe("a sync that made no progress", () => {
    it("waits before asking again (1 s, doubling while it repeats); progress resets the wait", async () => {
        const h = await harness();
        await started(h);
        const count = () => h.syncRequests().length;
        const waits = () => h.logs.filter((l) => l.event === "sync-no-progress").length;
        const waitsFor = async (ms: number) => {
            const k = waits() + 1;
            await h.until(() => waits() === k, "waiting");
            await h.idle();
            const n = count();
            h.clock.advance(ms - 1);
            await h.idle();
            expect(count()).toBe(n);
            h.clock.advance(1);
            await h.until(() => count() === n + 1, `asked again after ${ms} ms`);
        };
        h.syncs.push(syncBody("s1", {}));
        await waitsFor(1_000);
        h.syncs.push(syncBody("s1", {}));
        await waitsFor(2_000);
        h.syncs.push(syncBody("s1", {}));
        await waitsFor(4_000);
        expect(h.logs.filter((l) => l.event === "sync-no-progress").map((l) => l.count)).toEqual([1, 2, 3]);
        expect(h.syncRequests().map((r) => r.since)).toEqual([null, "s1", "s1", "s1", "s1"]);
        // Progress (an answer with something in it): asked again at once; the next no-progress waits 1 s again.
        const before = count();
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(DAVE, "join")] }) } }));
        await h.until(() => count() === before + 1, "asked at once after progress");
        h.syncs.push(syncBody("s2", {}));
        await waitsFor(1_000);
        // An empty answer with a new token is no progress either: it waits, and the wait goes on doubling.
        h.syncs.push(syncBody("s3", {}));
        await waitsFor(2_000);
        h.syncs.push(syncBody("s4", {}));
        await waitsFor(4_000);
        await h.client.stop();
    });

    it("the wait is capped by the long-poll timeout", async () => {
        const h = await harness({ tuning: { idleMinMs: 20_000 } });
        await started(h);
        h.syncs.push(syncBody("s1", {}), syncBody("s1", {}));
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 1, "first wait");
        h.clock.advance(20_000);
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 2, "second wait");
        await h.idle();
        const n = h.syncRequests().length;
        h.clock.advance(30_000);
        await h.until(() => h.syncRequests().length === n + 1, "asked after the poll timeout, not 40 s");
        await h.client.stop();
    });
});

// ---------------------------------------------------------------- item 6: room bounds

describe("rooms and invites past their bounds", () => {
    it("an invite is never crowded out by joined rooms; what is past a bound is in the status until it is kept or an initial sync", async () => {
        const h = await harness();
        const join: Record<string, unknown> = {};
        for (let i = 0; i <= LIMITS.rooms; i += 1) join[`!r${i}:hs.example`] = joined();
        const inviteOf = () => ({ invite_state: { events: [{ type: "m.room.member", state_key: USER, sender: BOB, content: { membership: "invite" } }] } });
        await started(h, syncBody("s1", { join, invite: { [ROOM2]: inviteOf() } }));
        expect(h.client.room(ROOM2)?.membership).toBe("invite");
        expect(h.client.room(`!r${LIMITS.rooms}:hs.example`)).toBeNull();
        expect(h.client.status()).toMatchObject({ roomsNotShown: 1, invitesNotShown: 0 });

        const invite: Record<string, unknown> = {};
        for (let i = 0; i < LIMITS.invites; i += 1) invite[`!i${i}:hs.example`] = inviteOf();
        h.syncs.push(syncBody("s2", { invite }));
        await h.until(() => h.client.status().invitesNotShown === 1, "an invite past its bound counted");
        expect(h.client.status().roomsNotShown).toBe(1);

        // A room left goes at once, which makes room: the one not shown is kept when named again.
        h.syncs.push(syncBody("s3", { leave: { "!r0:hs.example": joined({ state: [memberEvent(USER, "leave")] }) } }));
        await h.until(() => h.client.room("!r0:hs.example") === null, "left room pruned");
        h.syncs.push(syncBody("s4", { join: { [`!r${LIMITS.rooms}:hs.example`]: joined() } }));
        await h.until(() => h.client.room(`!r${LIMITS.rooms}:hs.example`) !== null, "kept now");
        expect(h.client.status()).toMatchObject({ roomsNotShown: 0, invitesNotShown: 1 });

        // An initial sync counts afresh.
        h.port.errors.receiveSync = [SAMPLE_ERRORS["sync-out-of-order"]];
        h.syncs.push(syncBody("s5", {}), initialRoom("s6"));
        await h.until(() => h.syncRequests().some((r) => r.since === "s6"), "after the initial sync");
        expect(h.client.status()).toMatchObject({ roomsNotShown: 0, invitesNotShown: 0 });
        await h.client.stop();
    });
});

// ---------------------------------------------------------------- item 7: unsent text, and reopening the store

describe("unsent messages", () => {
    it("the status counts what a reload would lose: queued messages not in the outbox yet", async () => {
        const h = await harness();
        await started(h);
        expect(h.client.status().unsentAtRisk).toBe(0);
        const release = h.port.hold("prepareRoom");
        sendOk(h, "first unsent");
        sendOk(h, "second unsent");
        expect(h.client.status().unsentAtRisk).toBe(2);
        release();
        await h.until(() => own(h).every((s) => s.s === "sent"), "both sent");
        expect(h.client.status().unsentAtRisk).toBe(0);

        // A failed message keeps its text in memory: still at risk until discarded.
        h.port.errors.prepareRoom = [SAMPLE_ERRORS.internal];
        const key = sendOk(h, "fails at once");
        await h.until(() => own(h).at(-1)?.s === "failed", "failed");
        expect(h.client.status().unsentAtRisk).toBe(1);
        h.client.discardSend(ROOM, key);
        expect(h.client.status().unsentAtRisk).toBe(0);

        // destroy() drops queued text.
        const held = h.port.hold("prepareRoom");
        sendOk(h, "dropped with the account");
        expect(h.client.status().unsentAtRisk).toBe(1);
        const destroying = h.client.destroy();
        held();
        await destroying;
        expect(h.client.status().unsentAtRisk).toBe(0);
    });

    it("a store closed under the client (another tab's upgrade): reopen() and start() the same client, and its queue goes out", async () => {
        const store = new InspectableIdbStore();
        const h = await harness({ store });
        await started(h);
        const release = h.port.hold("encryptRoomEvent");
        const key = sendOk(h, "survives the reopen");
        await h.until(() => h.port.callsOf("encryptRoomEvent").length === 1, "encrypting");
        store.idb.upgradeElsewhere(clientStoreName(USER));
        release();
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(sessions(h).at(-1)).toEqual({ type: "session", signal: { kind: "client-store-unavailable", code: "closed" } });
        // Encrypted, but not in the outbox: still at risk, and shown as waiting.
        expect(h.client.status().unsentAtRisk).toBe(1);
        expect(sends(h)).toHaveLength(0);

        expect(await store.reopen()).toEqual({ ok: true, value: null });
        h.syncs.push(syncBody("s2", {}));
        expect(await h.client.start()).toEqual({ ok: true });
        // Counted afresh at the start: still not in the outbox.
        expect(h.client.status().unsentAtRisk).toBe(1);
        await h.until(() => own(h)[0]?.s === "sent", "sent after the reopen");
        expect(h.client.timeline(ROOM)?.entries.find((e) => e.key === key)?.state).toEqual({ s: "sent", text: "survives the reopen" });
        // Encrypted once: the ciphertext kept in memory went to the outbox, then to the server.
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(1);
        expect(h.client.status().unsentAtRisk).toBe(0);
        await h.client.stop();
    });

    it("a store deleted by another tab (a sign-out there): deleted, and reopen() refuses", async () => {
        const store = new InspectableIdbStore();
        const h = await harness({ store });
        await started(h);
        store.idb.deleteElsewhere(clientStoreName(USER));
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(sessions(h).at(-1)).toEqual({ type: "session", signal: { kind: "client-store-unavailable", code: "deleted" } });
        expect(await store.reopen()).toEqual({ ok: false, code: "deleted" });
    });
});

// ---------------------------------------------------------------- item 9: rules each with a test

describe("unread counts", () => {
    it("count decrypted human messages after the fully-read marker, never our own", async () => {
        const h = await harness();
        const bob = (body: string) => encrypted(h.port, { sender: BOB, body });
        const b0 = bob("before the marker");
        const b1 = bob("the marker");
        const b2 = bob("after one");
        const mine = encrypted(h.port, { sender: USER, body: "mine after" });
        const b3 = bob("after two");
        h.port.deliverKey(ROOM, sessionOf(b0));
        const marker = (id: string) => ({ account_data: { events: [{ type: "m.fully_read", content: { event_id: id } }] } });
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent()], timeline: [b0, b1, b2, mine, b3], extra: marker(b1.event_id) }) } }));
        expect(h.client.room(ROOM)?.unread.local).toBe(2);
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ extra: marker(b3.event_id) }) } }));
        await h.until(() => h.client.room(ROOM)?.unread.local === 0, "read up to the last");
        await h.client.stop();
    });

    it("no marker: every decrypted human message from others counts", async () => {
        const h = await harness();
        const a = encrypted(h.port, { sender: BOB, body: "one of theirs" });
        const b = encrypted(h.port, { sender: BOB, body: "two of theirs" });
        h.port.deliverKey(ROOM, sessionOf(a));
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent()], timeline: [a, encrypted(h.port, { sender: USER, body: "my own" }), b] }) } }));
        expect(h.client.room(ROOM)?.unread.local).toBe(2);
        await h.client.stop();
    });
});

describe("what a reload keeps", () => {
    it("m.direct is stored with the sync: a DM is still a DM after a reload", async () => {
        const store = new InspectableIdbStore();
        const h = await harness({ store });
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent()] }) } }, { account_data: { events: [{ type: "m.direct", content: { [BOB]: [ROOM] } }] } }));
        expect(h.client.room(ROOM)?.directWith).toBe(BOB);
        await h.client.stop();
        const next = new ChatClient({ session: h.session, crypto: h.port, store, clock: h.clock });
        h.syncs.push(syncBody("s2", {}));
        await next.start();
        await h.until(() => next.status().phase === "live", "live");
        expect(next.room(ROOM)?.directWith).toBe(BOB);
        await next.stop();
    });

    it("an initial sync replaces every stored room record, also one the client could not read (never a start-over on every load)", async () => {
        const store = new InspectableIdbStore();
        const h = await harness({ store });
        await started(h);
        await h.client.stop();
        // A damaged record (deliberately not a RoomRecord): read back, it drops the position.
        const loaded = await store.load();
        if (!loaded.ok) throw new Error("store unreadable");
        expect((await store.commit({ meta: loaded.value.meta, put: [{ roomId: ROOM2, damaged: true } as never], remove: [], replaceAll: false })).ok).toBe(true);
        h.syncs.push(initialRoom("s2"));
        await h.client.start();
        await h.until(() => h.syncRequests().some((r) => r.since === "s2"), "after the initial sync");
        expect(h.syncRequests().at(-2)?.since).toBeNull();
        expect([...store.rooms.keys()]).toEqual([ROOM]);
        await h.client.stop();
        // The next load keeps the position: no initial sync again.
        h.syncs.push(syncBody("s3", {}));
        await h.client.start();
        await h.through(() => h.syncRequests().some((r) => r.since === "s3"), "incremental", [1000]);
        expect(h.syncRequests().at(-2)?.since).toBe("s2");
        await h.client.stop();
    });

    it("an initial sync replaces the stored rooms: a forgotten room does not come back after a reload", async () => {
        const store = new InspectableIdbStore();
        const h = await harness({ store });
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent()] }), [ROOM2]: joined({ state: [encryptionEvent()] }) } }));
        h.port.errors.receiveSync = [SAMPLE_ERRORS["sync-out-of-order"]];
        h.syncs.push(syncBody("s2", {}), syncBody("s3", { join: { [ROOM]: joined({ state: [encryptionEvent()] }) } }));
        await h.until(() => h.syncRequests().some((r) => r.since === "s3"), "after the initial sync");
        await h.client.stop();
        const next = new ChatClient({ session: h.session, crypto: h.port, store, clock: h.clock });
        h.syncs.push(syncBody("s4", {}));
        await next.start();
        await h.until(() => next.status().phase === "live", "live");
        expect(next.rooms().map((r) => r.roomId)).toEqual([ROOM]);
        await next.stop();
    });
});

describe("backoff, reachability and the start-over ladder", () => {
    it("server errors count toward \"can't reach the server\"; a success resets the count and the backoff", async () => {
        const h = await harness();
        await started(h);
        for (let i = 1; i <= 5; i += 1) {
            h.syncs.push({ status: 500, json: {} });
            await h.until(() => h.client.status().backoff?.failures === i, `failure ${i}`);
            expect(h.client.status()).toMatchObject({ phase: "backing-off", cannotReach: i >= 5, backoff: { reason: "server" } });
            h.clock.advance(60_000);
        }
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.client.status().phase === "live", "live");
        expect(h.client.status().cannotReach).toBe(false);
        // One failure after the success: the first again (no "can't reach", the first delay).
        h.syncs.push({ status: 500, json: {} });
        await h.through(() => h.client.status().phase === "backing-off", "backing off again", [1000]);
        const s = h.client.status();
        expect(s.cannotReach).toBe(false);
        expect(s.backoff?.failures).toBe(1);
        expect((s.backoff?.retryAt ?? 0) - h.clock.now()).toBe(750);
        await h.client.stop();
    });

    it("the ladder resets on success: a later refusal starts over with the first rung, not a stop", async () => {
        const h = await harness();
        await started(h);
        const refused = { status: 400, json: { errcode: "M_INVALID_PARAM", error: "bad filter" } };
        h.syncs.push(refused, refused, initialRoom("s5"));
        await h.until(() => h.syncRequests().some((r) => r.since === "s5"), "polling from s5");
        h.syncs.push(refused, initialRoom("s6"));
        await h.until(() => h.syncRequests().some((r) => r.since === "s6"), "polling from s6");
        expect(h.client.status().phase).toBe("live");
        await h.client.stop();
    });

    it("a sync without the filter lasts the run only: a restart uses the filter again", async () => {
        const h = await harness();
        await started(h);
        const refused = { status: 400, json: { errcode: "M_INVALID_PARAM", error: "bad filter" } };
        h.syncs.push(refused, refused, initialRoom("s5"));
        await h.until(() => h.syncRequests().some((r) => r.since === "s5"), "polling from s5");
        expect(h.syncRequests().at(-1)?.filter).toBeNull();
        await h.client.stop();
        h.syncs.push(syncBody("s6", {}));
        await h.client.start();
        await h.through(() => h.syncRequests().some((r) => r.since === "s6"), "polling from s6", [1000]);
        expect(h.syncRequests().at(-2)).toMatchObject({ since: "s5", filter: "filter-1" });
        await h.client.stop();
    });

    it("content that may be lost is said only once the initial sync of the start-over is in", async () => {
        const h = await harness();
        await started(h);
        h.port.errors.receiveSync = [SAMPLE_ERRORS["sync-unprocessable"]];
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.syncRequests().length === 3, "the initial sync asked");
        await h.idle();
        expect(h.client.status().contentMayBeLost).toBe(false);
        h.syncs.push(initialRoom("s3"));
        await h.until(() => h.client.status().contentMayBeLost, "said after the initial sync");
        h.client.acknowledgeContentLoss();
        expect(h.client.status().contentMayBeLost).toBe(false);
        await h.client.stop();
    });

    it("\"held up\" counts module stops on the same sync: a stop on another sync starts the count again", async () => {
        const h = await harness();
        await started(h);
        const stopOn = async (bodies: unknown[], errors: Array<(typeof SAMPLE_ERRORS)[keyof typeof SAMPLE_ERRORS]>) => {
            h.port.errors.receiveSync = [...errors];
            for (const b of bodies) h.syncs.push(b as never);
            await h.until(() => h.client.status().phase === "stopped", "stopped");
        };
        await stopOn([syncBody("s2", {})], [SAMPLE_ERRORS["module-stopped"]]);
        expect(h.client.status().heldUp).toBe(false);
        await h.client.start();
        await stopOn([syncBody("s2", {})], [SAMPLE_ERRORS["module-stopped"]]);
        expect(h.client.status().heldUp).toBe(false);
        await h.client.start();
        // Out of order: an initial sync, which the module refuses: a stop on another sync (since null), counted 1.
        const onInitial = () => stopOn([syncBody("s2", {}), initialRoom("s3")], [SAMPLE_ERRORS["sync-out-of-order"], SAMPLE_ERRORS["module-stopped"]]);
        await onInitial();
        expect(h.client.status().heldUp).toBe(false);
        // The same (initial) sync twice more: held up.
        await h.client.start();
        await onInitial();
        expect(h.client.status().heldUp).toBe(false);
        await h.client.start();
        await onInitial();
        expect(h.client.status().heldUp).toBe(true);
    });

    it("after a start-over, members of pending and unsupported encrypted rooms are in the device-list changes too", async () => {
        const h = await harness();
        const ROOM3 = "!third:hs.example";
        h.port.errors.setRoomEncryption = [SAMPLE_ERRORS.internal];
        await started(h, syncBody("s1", { join: {
            [ROOM]: joined({ state: [encryptionEvent(), memberEvent("@pending:hs.example", "join")] }),
            [ROOM2]: joined({ state: [encryptionEvent("m.megolm.v1.aes-sha2"), memberEvent("@unsupported:hs.example", "invite")] }),
            [ROOM3]: joined({ state: [memberEvent("@plain:hs.example", "join")] }),
        } }));
        expect(h.client.room(ROOM)?.encryption.status).toBe("pending");
        expect(h.client.room(ROOM2)?.encryption.status).toBe("unsupported");
        h.port.errors.receiveSync = [SAMPLE_ERRORS["sync-out-of-order"]];
        h.syncs.push(syncBody("s2", {}), syncBody("s3", {}));
        await h.until(() => h.syncRequests().some((r) => r.since === "s3"), "after the start-over");
        const input = h.port.callsOf("receiveSync").find((c) => (c[0] as { since: string | null }).since === null && (c[0] as { nextBatch: string }).nextBatch === "s3")?.[0] as { deviceLists: { changed: string[] } };
        expect(input.deviceLists.changed).toEqual(expect.arrayContaining(["@pending:hs.example", "@unsupported:hs.example"]));
        expect(input.deviceLists.changed).not.toContain("@plain:hs.example");
        await h.client.stop();
    });
});

describe("the send path's rarer rules", () => {
    it("a queued message in a room whose encryption is pending waits (not encrypted under the old settings), until the port has decided", async () => {
        const h = await harness();
        await started(h);
        const release = h.port.hold("prepareRoom");
        sendOk(h, "first message");
        sendOk(h, "second message");
        await h.until(() => h.port.callsOf("prepareRoom").length === 1, "first held");
        // New settings the port cannot take yet: the room is pending.
        h.port.errors.setRoomEncryption = [SAMPLE_ERRORS.internal];
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [encryptionEvent("x.other.v1")] }) } }));
        await h.until(() => h.client.room(ROOM)?.encryption.status === "pending", "pending");
        release();
        await h.until(() => own(h)[0]?.s === "sent" && own(h)[1]?.s === "pending" && (own(h)[1] as { phase: string }).phase === "waiting", "second waiting");
        await h.idle();
        expect(h.port.callsOf("prepareRoom")).toHaveLength(1);
        expect(sends(h)).toHaveLength(1);
        // The next sync feeds the settings again; the port decides (here: a scheme it does not support); the message fails, never sent under the old settings.
        h.syncs.push(syncBody("s3", {}));
        await h.until(() => own(h)[1]?.s === "failed", "second failed");
        expect(own(h)[1]).toMatchObject({ failure: { code: "room-unsupported" } });
        expect(h.port.callsOf("prepareRoom")).toHaveLength(1);
        expect(sends(h)).toHaveLength(1);
        await h.client.stop();
    });

    it("destroy() drops queued text and the store: nothing to show, and no start on the deleted store", async () => {
        const h = await harness();
        await started(h);
        const held = h.port.hold("prepareRoom");
        sendOk(h, "queued before destroy");
        await h.until(() => h.port.callsOf("prepareRoom").length === 1, "held");
        const destroying = h.client.destroy();
        held();
        await destroying;
        expect(h.client.timeline(ROOM)).toBeNull();
        expect(h.client.status().unsentAtRisk).toBe(0);
        expect(await h.client.start()).toEqual({ ok: false, code: "client-store" });
        expect(sessions(h).at(-1)).toEqual({ type: "session", signal: { kind: "client-store-unavailable", code: "deleted" } });
    });
});

describe("the port's identity gate on the send path", () => {
    it("a member whose identity changed: the message fails naming them; after the acknowledgement a retry goes", async () => {
        const h = await harness();
        await started(h);
        h.port.changeIdentity(BOB);
        const key = sendOk(h, "waits for bob's identity");
        await h.until(() => own(h)[0]?.s === "failed", "failed");
        expect(own(h)[0]).toMatchObject({ failure: { code: "identity-needs-acknowledgement", users: [BOB] } });
        expect(sends(h)).toHaveLength(0);
        h.port.acknowledge(BOB);
        expect(h.client.retrySend(ROOM, key)).toBe(true);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        await h.client.stop();
    });
});

describe("the retry set stays bounded", () => {
    it("a room key arriving retries only what waits for it: a final verdict or an error is not retried", async () => {
        const h = await harness();
        const waiting = encrypted(h.port, { sender: BOB, body: "waits for its key" });
        const broken = encrypted(h.port, { sender: BOB, body: "an error" });
        h.port.errors.decryptRoomEvent = [SAMPLE_ERRORS.internal];
        // The first decryption (the broken one, listed first) answers an error.
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent()], timeline: [broken, waiting] }) } }));
        const stateOf = (id: string) => h.client.timeline(ROOM)?.entries.find((e) => e.eventId === id)?.state;
        expect(stateOf(broken.event_id)).toEqual({ s: "error" });
        expect(stateOf(waiting.event_id)).toMatchObject({ s: "undecryptable", retry: "waiting" });
        const calls = h.port.callsOf("decryptRoomEvent").length;
        h.port.deliverKey(ROOM, sessionOf(waiting));
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => stateOf(waiting.event_id)?.s === "decrypted", "the waiting one decrypted");
        expect(h.port.callsOf("decryptRoomEvent")).toHaveLength(calls + 1);
        expect(stateOf(broken.event_id)).toEqual({ s: "error" });
        await h.client.stop();
    });
});

// ---------------------------------------------------------------- item 13: recipients

describe("recipients: the member list once per run, then kept current from sync", () => {
    const sharedWith = (h: Harness, i: number) => h.port.callsOf("prepareRoom")[i]?.[1] as string[];

    it("a member who left does not get the next key; a member who joined does; one /members request", async () => {
        const h = await harness();
        await started(h);
        sendOk(h, "to bob, not invited carol");
        await h.until(() => own(h)[0]?.s === "sent", "first sent");
        expect([...sharedWith(h, 0)].sort()).toEqual([BOB, USER].sort());
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(BOB, "leave"), memberEvent(DAVE, "join")] }) } }));
        await h.until(() => h.client.members(ROOM).some((m) => m.userId === DAVE), "dave joined");
        sendOk(h, "to dave, not bob");
        await h.until(() => own(h).every((s) => s.s === "sent"), "second sent");
        expect([...sharedWith(h, 1)].sort()).toEqual([DAVE, USER].sort());
        expect(h.hs.to(membersPath)).toHaveLength(1);
        await h.client.stop();
    });

    it("a change arriving while /members is out is applied over its answer", async () => {
        let answer: () => void = () => undefined;
        const h = await harness({ members: () => new Promise((r) => (answer = () => r(membersReply([USER, "join"], [BOB, "join"])))) });
        await started(h);
        sendOk(h, "bob left meanwhile");
        await h.until(() => h.hs.to(membersPath).length === 1, "members asked");
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(BOB, "leave"), memberEvent(DAVE, "join")] }) } }));
        await h.until(() => h.client.members(ROOM).some((m) => m.userId === DAVE), "dave joined");
        answer();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect([...sharedWith(h, 0)].sort()).toEqual([DAVE, USER].sort());
        await h.client.stop();
    });

    it("a gap (a limited timeline) or a start-over fetches the list again, also when it was out at the time", async () => {
        let answers = 0;
        let answer: () => void = () => undefined;
        const h = await harness({
            members: () => {
                answers += 1;
                // The second answer is held, and the gap arrives while it is out.
                return answers === 2 ? new Promise((r) => (answer = () => r(membersReply([USER, "join"], [BOB, "join"])))) : membersReply([USER, "join"], [BOB, "join"], [CAROL, "invite"]);
            },
        });
        await started(h);
        sendOk(h, "fetches the list");
        await h.until(() => own(h)[0]?.s === "sent", "first sent");
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [], limited: true, prevBatch: "p9" }) } }));
        await h.until(() => h.syncRequests().some((r) => r.since === "s2"), "gap applied");
        sendOk(h, "after the gap");
        await h.until(() => h.hs.to(membersPath).length === 2, "fetched again");
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ timeline: [], limited: true, prevBatch: "p10" }) } }));
        await h.until(() => h.syncRequests().some((r) => r.since === "s3"), "a gap while it was out");
        answer();
        await h.until(() => own(h).every((s) => s.s === "sent"), "second sent");
        // The answer that was out during the gap is not trusted: asked a third time.
        expect(h.hs.to(membersPath)).toHaveLength(3);
        h.port.errors.receiveSync = [SAMPLE_ERRORS["sync-out-of-order"]];
        h.syncs.push(syncBody("s4", {}), initialRoom("s5"));
        await h.until(() => h.syncRequests().some((r) => r.since === "s5"), "after the start-over");
        sendOk(h, "after the start over");
        await h.until(() => own(h).every((s) => s.s === "sent"), "third sent");
        expect(h.hs.to(membersPath)).toHaveLength(4);
        await h.client.stop();
    });

    it("a member list that cannot be fetched is not cached: the retry asks again", async () => {
        let calls = 0;
        const h = await harness({ members: () => (++calls === 1 ? { status: 500, json: {} } : membersReply([USER, "join"], [BOB, "join"])) });
        await started(h);
        sendOk(h, "after a failed list");
        await h.until(() => (own(h)[0] as { phase?: string }).phase === "waiting", "first try failed");
        h.clock.advance(60_000);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(h.hs.to(membersPath)).toHaveLength(2);
        await h.client.stop();
    });
});

// ---------------------------------------------------------------- the remaining awaits and edges

describe("stop() and rooms going at the remaining awaits", () => {
    it("stop() while start() reads the store: the loop never starts", async () => {
        const store = new InspectableIdbStore();
        let releaseLoad: () => void = () => undefined;
        const hold = new Promise<void>((r) => (releaseLoad = r));
        const load = store.load.bind(store);
        store.load = async () => {
            await hold;
            return load();
        };
        const h = await harness({ store });
        const starting = h.client.start();
        await h.idle();
        expect(h.client.status().phase).toBe("connecting");
        const stopping = h.client.stop();
        releaseLoad();
        expect(await starting).toEqual({ ok: false, code: "cancelled" });
        await stopping;
        await h.idle();
        expect(h.syncRequests()).toHaveLength(0);
    });

    it("stop() during the no-progress wait ends it at once", async () => {
        const h = await harness();
        await started(h);
        h.syncs.push(syncBody("s1", {}));
        await h.until(() => h.logs.some((l) => l.event === "sync-no-progress"), "waiting");
        await h.idle();
        await h.client.stop();
        expect(h.clock.pending).toBe(0);
        expect(h.client.status()).toMatchObject({ phase: "stopped", stopReason: "stopped" });
    });

    it("a gap drops the older pages loaded before it, and their decrypted text with them", async () => {
        const h = await harness();
        const newest = encrypted(h.port, { sender: USER, body: "newest one" });
        const kept = encrypted(h.port, { sender: USER, body: "older and kept" });
        const dropped = encrypted(h.port, { sender: USER, body: "older and dropped" });
        await started(h, initialRoom("s1", [newest]));
        h.hs.once("GET", `${roomPath(ROOM)}/messages`, () => ({ json: { chunk: [kept, dropped], start: "p0", end: "p1" } }));
        expect(await h.client.loadOlder(ROOM)).toEqual({ ok: true, added: 2 });
        expect(h.client.timeline(ROOM)?.entries).toHaveLength(3);
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [kept], limited: true, prevBatch: "p5" }) } }));
        await h.until(() => h.client.timeline(ROOM)?.entries.length === 1, "the gap applied");
        expect(h.client.timeline(ROOM)?.entries[0]).toMatchObject({ eventId: kept.event_id, state: { s: "decrypted" } });
        await h.client.stop();
    });

    it("two copies the port could not record: the second copy is hidden by the client, whichever came later", async () => {
        const h = await harness();
        h.port.unverifiableFrom = 0;
        const first = encrypted(h.port, { sender: USER, body: "copied once" });
        const copy = { ...first, event_id: "$copy:hs.example", origin_server_ts: 1 };
        await started(h, initialRoom("s1", [first, copy]));
        const states = (h.client.timeline(ROOM)?.entries ?? []).map((e) => e.state.s);
        expect(states).toEqual(["decrypted", "replay-hidden"]);
        await h.client.stop();
    });

    it("a queued message whose room went before its turn fails with room-gone", async () => {
        const h = await harness();
        await started(h);
        let answer: () => void = () => undefined;
        h.sends.push(() => new Promise((r) => (answer = () => r({ json: { event_id: "$first:hs.example" } }))));
        sendOk(h, "first in flight");
        await h.until(() => sends(h).length === 1, "first in flight");
        sendOk(h, "second queued");
        h.syncs.push(syncBody("s2", { leave: { [ROOM]: joined() } }));
        await h.until(() => h.client.room(ROOM) === null, "left");
        answer();
        await h.until(() => h.store.outbox.size === 0, "first done");
        await h.idle();
        expect(sends(h)).toHaveLength(1);
        expect(h.port.callsOf("prepareRoom")).toHaveLength(1);
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ state: [encryptionEvent()] }) } }));
        await h.until(() => own(h).length === 1, "back");
        expect(own(h)).toEqual([{ s: "failed", failure: { code: "room-gone" }, text: "second queued" }]);
        await h.client.stop();
    });

    it("the encryption fed again for a message: the room gone before, or during, the feed", async () => {
        // Gone before: nothing to feed: room-gone.
        const h = await harness();
        await started(h);
        const release = h.port.hold("prepareRoom");
        h.port.errors.prepareRoom = [SAMPLE_ERRORS["room-not-encrypted"]];
        const key = sendOk(h, "room gone before the feed");
        await h.until(() => h.port.callsOf("prepareRoom").length === 1, "held");
        h.syncs.push(syncBody("s2", { leave: { [ROOM]: joined() } }));
        await h.until(() => h.client.room(ROOM) === null, "left");
        release();
        await h.until(() => h.logs.some((l) => l.event === "send-crypto-failed"), "refused");
        await h.idle();
        expect(h.port.callsOf("setRoomEncryption")).toHaveLength(1);
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ state: [encryptionEvent()] }) } }));
        await h.until(() => own(h).length === 1, "back");
        expect(own(h)[0]).toMatchObject({ s: "failed", failure: { code: "room-gone" } });
        expect(h.client.discardSend(ROOM, key)).toBe(true);
        await h.client.stop();

        // Gone during the feed, which answers unsupported: the message fails; no room is marked.
        const h2 = await harness();
        await started(h2);
        h2.port.errors.prepareRoom = [SAMPLE_ERRORS["room-not-encrypted"]];
        const feed = h2.port.hold("setRoomEncryption");
        sendOk(h2, "room gone during the feed");
        await h2.until(() => h2.port.callsOf("setRoomEncryption").length === 2, "feeding");
        h2.syncs.push(syncBody("s2", { leave: { [ROOM]: joined() } }));
        await h2.until(() => h2.client.room(ROOM) === null, "left");
        h2.port.rooms.set(ROOM, "unsupported");
        feed();
        await h2.until(() => h2.logs.filter((l) => l.event === "send-crypto-failed").length === 1 && h2.events.filter((e) => e.type === "send-state").length >= 3, "failed");
        await h2.idle();
        expect(h2.client.room(ROOM)).toBeNull();
        expect(sends(h2)).toHaveLength(0);
        await h2.client.stop();
    });
});

// ---------------------------------------------------------------- second review: keys and leavers

const ERIN = "@erin:hs.example";
/** The members request answers as the server would at `at` (a sync token: "s<n>"), or now without it. */
function membersServer(history: Array<{ at: number; user: string; m: string }>, now: () => number) {
    return (seen: { query: URLSearchParams }) => {
        const at = seen.query.get("at");
        const upTo = at === null ? now() : Number(at.slice(1));
        const last = new Map<string, string>();
        for (const e of history) if (e.at <= upTo) last.set(e.user, e.m);
        return { json: { chunk: [...last].map(([u, m]) => memberEvent(u, m)) } };
    };
}
const putBodies = (h: Harness) => sends(h).map((s) => JSON.parse(s.body as string) as Record<string, unknown>);

describe("a leave that lands while the room key is being shared wins", () => {
    const threeMembers = () => membersReply([USER, "join"], [BOB, "join"], [ERIN, "join"]);

    it("the recipients are checked again after prepareRoom: a leaver is dropped, the key rotated, and they never get it", async () => {
        const h = await harness({ members: threeMembers });
        await started(h);
        const release = h.port.hold("prepareRoom");
        sendOk(h, "after erin left");
        await h.until(() => h.port.callsOf("prepareRoom").length === 1, "key share held");
        expect(h.port.callsOf("prepareRoom")[0][1]).toEqual([USER, BOB, ERIN]);
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(ERIN, "leave")] }) } }));
        await h.until(() => h.client.members(ROOM).some((m) => m.userId === ERIN && m.membership === "leave"), "leave applied");
        h.port.markLeft(ROOM, ERIN);
        release();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(h.port.callsOf("prepareRoom").map((c) => c[1])).toEqual([[USER, BOB, ERIN], [USER, BOB]]);
        expect(h.port.holdersOf(putBodies(h)[0])).toEqual([USER, BOB]);
        expect(h.port.violations).toEqual([]);
        await h.client.stop();
    });

    it("control: nobody leaves during the share: one prepareRoom, and every member holds the key", async () => {
        const h = await harness({ members: threeMembers });
        await started(h);
        const release = h.port.hold("prepareRoom");
        sendOk(h, "nobody left");
        await h.until(() => h.port.callsOf("prepareRoom").length === 1, "key share held");
        h.syncs.push(syncBody("s2", {}));
        await h.through(() => h.syncRequests().some((r) => r.since === "s2"), "a sync applied meanwhile", [1000]);
        release();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(h.port.callsOf("prepareRoom")).toHaveLength(1);
        expect([...h.port.holdersOf(putBodies(h)[0])].sort()).toEqual([USER, BOB, ERIN].sort());
        await h.client.stop();
    });

    it("a join during the share: prepared again for the new member, who gets the key", async () => {
        const h = await harness();
        await started(h);
        const release = h.port.hold("prepareRoom");
        sendOk(h, "dave joined meanwhile");
        await h.until(() => h.port.callsOf("prepareRoom").length === 1, "key share held");
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(DAVE, "join")] }) } }));
        await h.until(() => h.client.members(ROOM).some((m) => m.userId === DAVE), "join applied");
        release();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(h.port.callsOf("prepareRoom").map((c) => c[1])).toEqual([[USER, BOB], [USER, BOB, DAVE]]);
        expect([...h.port.holdersOf(putBodies(h)[0])].sort()).toEqual([USER, BOB, DAVE].sort());
        await h.client.stop();
    });

    it("members changing at every share: bounded, then the message fails (recipients-changing), never encrypted; a retry goes", async () => {
        const h = await harness({ tuning: { recipientRounds: 2 } });
        await started(h);
        const prepare = h.port.prepareRoom.bind(h.port);
        let n = 0;
        h.port.prepareRoom = async (roomId, members) => {
            n += 1;
            const user = `@m${n}:hs.example`;
            h.syncs.push(syncBody(`c${n}`, { join: { [ROOM]: joined({ timeline: [memberEvent(user, "join")] }) } }));
            await h.until(() => h.client.members(ROOM).some((m) => m.userId === user), "the change applied");
            return prepare(roomId, members);
        };
        const key = sendOk(h, "members keep changing");
        await h.until(() => own(h)[0]?.s === "failed", "failed");
        expect(own(h)[0]).toMatchObject({ failure: { code: "recipients-changing" } });
        expect(n).toBe(2);
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(0);
        h.port.prepareRoom = prepare;
        expect(h.client.retrySend(ROOM, key)).toBe(true);
        await h.until(() => own(h)[0]?.s === "sent", "sent on retry");
        await h.client.stop();
    });

    it("the gap during the share: the list is fetched again before encrypting", async () => {
        const h = await harness();
        await started(h);
        const release = h.port.hold("prepareRoom");
        sendOk(h, "a gap meanwhile");
        await h.until(() => h.port.callsOf("prepareRoom").length === 1, "key share held");
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [], limited: true, prevBatch: "p7" }) } }));
        await h.until(() => h.syncRequests().some((r) => r.since === "s2"), "gap applied");
        release();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        // Fetched again; the same members: the share already made is still right (no second prepareRoom).
        expect(h.hs.to(membersPath)).toHaveLength(2);
        expect(h.port.callsOf("prepareRoom")).toHaveLength(1);
        await h.client.stop();
    });
});

describe("the member list and the sync stream agree: /members as of the applied token", () => {
    it("asks with at = the applied token; a join seen while it is out goes on top; the later leave rotates the key", async () => {
        let position = 1;
        const history = [{ at: 1, user: USER, m: "join" }, { at: 1, user: BOB, m: "join" }];
        const server = membersServer(history, () => position);
        let answer: () => void = () => undefined;
        const h = await harness({ members: (seen) => new Promise((r) => (answer = () => r(server(seen)))) });
        await started(h);
        sendOk(h, "before dave leaves");
        await h.until(() => h.hs.to(membersPath).length === 1, "members asked");
        expect(h.hs.to(membersPath)[0].query.get("at")).toBe("s1");
        // While it is out: Dave joins (applied), and leaves on the server (not applied yet).
        history.push({ at: 2, user: DAVE, m: "join" }, { at: 3, user: DAVE, m: "leave" });
        position = 3;
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(DAVE, "join")] }) } }));
        await h.until(() => h.client.members(ROOM).some((m) => m.userId === DAVE), "join applied");
        answer();
        await h.until(() => own(h)[0]?.s === "sent", "first sent");
        // As of the stream the client has applied, Dave is a member: he gets this one.
        expect([...h.port.holdersOf(putBodies(h)[0])].sort()).toEqual([USER, BOB, DAVE].sort());
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ timeline: [memberEvent(DAVE, "leave")] }) } }));
        await h.until(() => h.client.members(ROOM).some((m) => m.userId === DAVE && m.membership === "leave"), "leave applied");
        h.port.markLeft(ROOM, DAVE);
        sendOk(h, "after dave left");
        await h.until(() => own(h).every((s) => s.s === "sent"), "second sent");
        expect([...h.port.holdersOf(putBodies(h)[1])].sort()).toEqual([USER, BOB].sort());
        expect(h.port.violations).toEqual([]);
        expect(h.hs.to(membersPath)).toHaveLength(1);
        await h.client.stop();
    });

    it("the other order: a leave seen while it is out goes on top of the older answer", async () => {
        const history = [{ at: 1, user: USER, m: "join" }, { at: 1, user: BOB, m: "join" }, { at: 1, user: DAVE, m: "join" }];
        let position = 1;
        const server = membersServer(history, () => position);
        let answer: () => void = () => undefined;
        const h = await harness({ members: (seen) => new Promise((r) => (answer = () => r(server(seen)))) });
        await started(h);
        sendOk(h, "dave left meanwhile");
        await h.until(() => h.hs.to(membersPath).length === 1, "members asked");
        history.push({ at: 2, user: DAVE, m: "leave" });
        position = 2;
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(DAVE, "leave")] }) } }));
        await h.until(() => h.client.members(ROOM).some((m) => m.userId === DAVE && m.membership === "leave"), "leave applied");
        h.port.markLeft(ROOM, DAVE);
        answer();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect([...h.port.holdersOf(putBodies(h)[0])].sort()).toEqual([USER, BOB].sort());
        expect(h.port.violations).toEqual([]);
        await h.client.stop();
    });

    it("a server that refuses at: asked without it; an answer a sync overlapped is discarded and asked again after the next sync", async () => {
        let answer: () => void = () => undefined;
        const h = await harness({
            members: (seen) => {
                if (seen.query.get("at") !== null) return { status: 400, json: { errcode: "M_INVALID_PARAM", error: "at" } };
                return new Promise((r) => (answer = () => r(membersReply([USER, "join"], [BOB, "join"]))));
            },
        });
        await started(h);
        sendOk(h, "server without at");
        await h.until(() => h.hs.to(membersPath).length === 2, "asked again without at");
        expect(h.hs.to(membersPath).map((s) => s.query.get("at"))).toEqual(["s1", null]);
        expect(h.logs).toContainEqual({ event: "members-at-refused", code: "refused", count: null });
        // A sync applied while it is out: its answer's position is unknown: discarded.
        h.syncs.push(syncBody("s2", {}));
        await h.through(() => h.syncRequests().some((r) => r.since === "s2"), "a sync applied", [1000]);
        answer();
        await h.idle();
        expect(h.port.callsOf("prepareRoom")).toHaveLength(0);
        expect(h.hs.to(membersPath)).toHaveLength(2);
        // After the next sync: asked again (without at for the rest of the run); nothing overlaps: used.
        h.syncs.push(syncBody("s3", {}));
        await h.until(() => h.hs.to(membersPath).length === 3, "asked after the next sync");
        expect(h.hs.to(membersPath)[2].query.get("at")).toBeNull();
        answer();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        await h.client.stop();
    });

    it("a stop while waiting for the next sync (a server without at) ends the wait", async () => {
        let answer: () => void = () => undefined;
        const h = await harness({
            members: (seen) => (seen.query.get("at") !== null ? { status: 400, json: { errcode: "M_INVALID_PARAM" } } : new Promise((r) => (answer = () => r(membersReply([USER, "join"]))))),
        });
        await started(h);
        sendOk(h, "waits for the next sync");
        await h.until(() => h.hs.to(membersPath).length === 2, "asked without at");
        h.syncs.push(syncBody("s2", {}));
        await h.through(() => h.syncRequests().some((r) => r.since === "s2"), "a sync applied", [1000]);
        answer();
        await h.idle();
        await h.client.stop();
        expect(h.port.callsOf("prepareRoom")).toHaveLength(0);
        expect(h.hs.to(membersPath)).toHaveLength(2);
    });

    it("a gap at every share: the refetches are bounded too, then recipients-changing", async () => {
        const h = await harness({ tuning: { recipientRounds: 1 } });
        await started(h);
        const prepare = h.port.prepareRoom.bind(h.port);
        let n = 0;
        h.port.prepareRoom = async (roomId, members) => {
            n += 1;
            h.syncs.push(syncBody(`g${n}`, { join: { [ROOM]: joined({ timeline: [], limited: true, prevBatch: `p${n}` }) } }));
            await h.until(() => h.syncRequests().some((r) => r.since === `g${n}`), "the gap applied");
            return prepare(roomId, members);
        };
        sendOk(h, "gaps all the time");
        await h.until(() => own(h)[0]?.s === "failed", "failed");
        expect(own(h)[0]).toMatchObject({ failure: { code: "recipients-changing" } });
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(0);
        await h.client.stop();
    });

    it("a new run fetches the list again (nothing cached from the run before is trusted)", async () => {
        const h = await harness();
        await started(h);
        sendOk(h, "first run");
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        await h.client.stop();
        h.syncs.push(syncBody("s2", {}));
        await h.client.start();
        await h.through(() => h.syncRequests().some((r) => r.since === "s2"), "live", [1000]);
        sendOk(h, "second run");
        await h.until(() => own(h).every((s) => s.s === "sent"), "sent");
        expect(h.hs.to(membersPath).map((s) => s.query.get("at"))).toEqual(["s1", "s2"]);
        await h.client.stop();
    });
});

describe("an idle long poll is not \"no progress\"", () => {
    it("a poll that ran its full timeout is followed by the next request at once; an instant unchanged answer still waits", async () => {
        const h = await harness({ idlePolls: true });
        await started(h);
        for (let i = 0; i < 3; i += 1) {
            const n = h.syncRequests().length;
            h.clock.advance(30_000);
            await h.until(() => h.syncRequests().length === n + 1, `asked at once after idle poll ${i + 1}`);
        }
        expect(h.logs.filter((l) => l.event === "sync-no-progress")).toEqual([]);
        // A message after the idle polls arrives with the next answer, with no added delay.
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [encrypted(h.port, { sender: USER, body: "quiet room" })] }) } }));
        await h.until(() => h.client.timeline(ROOM)?.entries.length === 1, "delivered");
        // An answer back at once, unchanged and empty: no progress, a wait.
        const n = h.syncRequests().length;
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.logs.some((l) => l.event === "sync-no-progress"), "no progress");
        await h.idle();
        expect(h.syncRequests()).toHaveLength(n);
        await h.client.stop();
    });

    it("an answer just under half the timeout counts as quick; at half or more it does not", async () => {
        const h = await harness();
        await started(h);
        const answerAfter = (ms: number) => () => new Promise<ReturnType<typeof syncBody>>((r) => h.clock.setTimeout(() => r(syncBody("s1", {})), ms));
        h.syncs.push(answerAfter(14_999));
        await h.idle();
        h.clock.advance(14_999);
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 1, "quick: waits");
        h.clock.advance(1_000);
        await h.until(() => h.syncRequests().length === 3, "asked again");
        h.syncs.push(answerAfter(15_000));
        await h.idle();
        h.clock.advance(15_000);
        await h.until(() => h.syncRequests().length === 4, "not quick: asked at once");
        expect(h.logs.filter((l) => l.event === "sync-no-progress")).toHaveLength(1);
        await h.client.stop();
    });
});

describe("a message is encrypted once, whatever stops it", () => {
    type Point = "members" | "prepareRoom" | "encryptRoomEvent" | "putOutbox" | "put" | "self-stop at encryptRoomEvent";
    it.each<Point>(["members", "prepareRoom", "encryptRoomEvent", "putOutbox", "put", "self-stop at encryptRoomEvent"])("stopped while %s is out: one encrypt call, sent after the restart", async (point) => {
        let membersGate: (() => void) | null = null;
        const store = new InspectableIdbStore();
        let outboxGate: Promise<void> | null = null;
        let openOutbox: () => void = () => undefined;
        const put = store.putOutbox.bind(store);
        store.putOutbox = async (r) => {
            if (outboxGate !== null) await outboxGate;
            return put(r);
        };
        const h = await harness({
            store,
            members: () => (point === "members" && membersGate === null ? new Promise((r) => (membersGate = () => r(membersReply([USER, "join"], [BOB, "join"])))) : membersReply([USER, "join"], [BOB, "join"])),
        });
        await started(h);
        let release: () => void = () => undefined;
        if (point === "prepareRoom") release = h.port.hold("prepareRoom");
        if (point === "encryptRoomEvent" || point === "self-stop at encryptRoomEvent") release = h.port.hold("encryptRoomEvent");
        if (point === "putOutbox") outboxGate = new Promise((r) => (openOutbox = r));
        if (point === "put") h.sends.push(() => new Promise(() => undefined));
        sendOk(h, "encrypted exactly once");
        const reached = {
            members: () => h.hs.to(membersPath).length === 1,
            prepareRoom: () => h.port.callsOf("prepareRoom").length === 1,
            encryptRoomEvent: () => h.port.callsOf("encryptRoomEvent").length === 1,
            "self-stop at encryptRoomEvent": () => h.port.callsOf("encryptRoomEvent").length === 1,
            putOutbox: () => h.port.callsOf("encryptRoomEvent").length === 1 && h.writes.length > 1,
            put: () => sends(h).length === 1,
        }[point];
        await h.until(reached, `held at ${point}`);
        if (point === "self-stop at encryptRoomEvent") {
            h.port.errors.receiveSync = [SAMPLE_ERRORS["module-stopped"]];
            h.syncs.push(syncBody("s2", {}));
            await h.until(() => h.client.status().phase === "stopped", "stopped by itself");
            release();
        } else {
            const stopping = h.client.stop();
            release();
            openOutbox();
            outboxGate = null;
            (membersGate as (() => void) | null)?.();
            await stopping;
        }
        await h.idle();
        h.syncs.push(syncBody("s2", {}));
        expect(await h.client.start()).toEqual({ ok: true });
        await h.until(() => own(h)[0]?.s === "sent", "sent after the restart");
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(1);
        // Every request carried the one ciphertext, under the one transaction id.
        expect(new Set(sends(h).map((s) => s.body)).size).toBe(1);
        expect(new Set(sends(h).map((s) => s.path)).size).toBe(1);
        await h.client.stop();
    });
});

// ---------------------------------------------------------------- third review

describe("a leave applied while the port encrypts: the ciphertext is checked before it is stored", () => {
    const threeMembers = () => membersReply([USER, "join"], [BOB, "join"], [ERIN, "join"]);

    it("the leaver's ciphertext is discarded, never stored or sent; made again after a rotated share", async () => {
        const h = await harness({ members: threeMembers });
        await started(h);
        const release = h.port.hold("encryptRoomEvent");
        sendOk(h, "erin left while encrypting");
        await h.until(() => h.port.callsOf("encryptRoomEvent").length === 1, "encrypt held");
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(ERIN, "leave")] }) } }));
        await h.until(() => h.client.members(ROOM).some((m) => m.userId === ERIN && m.membership === "leave"), "leave applied");
        h.port.markLeft(ROOM, ERIN);
        release();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(h.logs).toContainEqual({ event: "ciphertext-discarded", code: null, count: null });
        expect(h.port.callsOf("prepareRoom").map((c) => c[1])).toEqual([[USER, BOB, ERIN], [USER, BOB]]);
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(2);
        expect(h.port.holdersOf(putBodies(h)[0])).toEqual([USER, BOB]);
        // Only the second ciphertext (a rotated key) reached the store.
        const [first, second] = h.port.encrypted.map((e) => e.sessionId);
        expect(first).not.toBe(second);
        expect(h.writes.some((w) => w.includes(first))).toBe(false);
        expect(h.writes.some((w) => w.includes(second))).toBe(true);
        expect(h.port.violations).toEqual([]);
        await h.client.stop();
    });

    it("control: nothing changes while the port encrypts: one encrypt, stored and sent as made", async () => {
        const h = await harness({ members: threeMembers });
        await started(h);
        const release = h.port.hold("encryptRoomEvent");
        sendOk(h, "nobody left");
        await h.until(() => h.port.callsOf("encryptRoomEvent").length === 1, "encrypt held");
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(BOB, "join")] }) } }));
        await h.until(() => h.syncRequests().some((r) => r.since === "s2"), "a sync applied meanwhile");
        release();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(1);
        expect(h.logs.some((l) => l.event === "ciphertext-discarded")).toBe(false);
        await h.client.stop();
    });

    it("a gap while the port encrypts: the list is fetched again and checked; the same members: stored as made", async () => {
        const h = await harness();
        await started(h);
        const release = h.port.hold("encryptRoomEvent");
        sendOk(h, "a gap while encrypting");
        await h.until(() => h.port.callsOf("encryptRoomEvent").length === 1, "encrypt held");
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [], limited: true, prevBatch: "p7" }) } }));
        await h.until(() => h.syncRequests().some((r) => r.since === "s2"), "gap applied");
        release();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(h.hs.to(membersPath)).toHaveLength(2);
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(1);
        await h.client.stop();
    });

    it("a leave at every encrypt: bounded (recipientRounds), then recipients-changing, nothing stored or sent", async () => {
        const h = await harness({ tuning: { recipientRounds: 2 } });
        await started(h);
        const encrypt = h.port.encryptRoomEvent.bind(h.port);
        let n = 0;
        h.port.encryptRoomEvent = async (input) => {
            n += 1;
            const user = `@j${n}:hs.example`;
            h.syncs.push(syncBody(`e${n}`, { join: { [ROOM]: joined({ timeline: [memberEvent(user, "join")] }) } }));
            await h.until(() => h.client.members(ROOM).some((m) => m.userId === user), "the change applied");
            return encrypt(input);
        };
        sendOk(h, "members change at every encrypt");
        await h.until(() => own(h)[0]?.s === "failed", "failed");
        expect(own(h)[0]).toMatchObject({ failure: { code: "recipients-changing" } });
        expect(n).toBe(2);
        expect(sends(h)).toHaveLength(0);
        expect(h.writes.some((w) => w.includes("ciphertext"))).toBe(false);
        await h.client.stop();
    });
});

describe("the check after encrypting, at its other turns", () => {
    const gapDuringEncrypt = async (h: Harness) => {
        const release = h.port.hold("encryptRoomEvent");
        sendOk(h, "checked after encrypting");
        await h.until(() => h.port.callsOf("encryptRoomEvent").length === 1, "encrypt held");
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [], limited: true, prevBatch: "p7" }) } }));
        await h.until(() => h.syncRequests().some((r) => r.since === "s2"), "gap applied");
        release();
    };

    it("the room left while the port encrypts: the ciphertext is discarded, the message fails room-gone, nothing stored or sent", async () => {
        const h = await harness();
        await started(h);
        const release = h.port.hold("encryptRoomEvent");
        sendOk(h, "to a room left meanwhile");
        await h.until(() => h.port.callsOf("encryptRoomEvent").length === 1, "encrypt held");
        h.syncs.push(syncBody("s2", { leave: { [ROOM]: joined({ state: [memberEvent(USER, "leave")] }) } }));
        await h.until(() => h.client.room(ROOM) === null, "left");
        release();
        await h.until(() => h.logs.some((l) => l.event === "ciphertext-discarded") && h.client.status().unsentAtRisk === 1, "discarded");
        await h.idle();
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(1);
        expect(sends(h)).toHaveLength(0);
        expect(h.store.outbox.size).toBe(0);
        await h.client.stop();
    });

    it("stopped while the list is fetched again after encrypting: the restart checks the kept ciphertext, and sends it without encrypting again", async () => {
        const h = await harness();
        await started(h);
        h.hs.once("GET", membersPath, () => membersReply([USER, "join"], [BOB, "join"]));
        h.hs.once("GET", membersPath, () => new Promise(() => undefined));
        await gapDuringEncrypt(h);
        await h.until(() => h.hs.to(membersPath).length === 2, "fetched again");
        await h.client.stop();
        expect(h.store.outbox.size).toBe(0);
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ timeline: [memberEvent(BOB, "join")] }) } }));
        await h.client.start();
        await h.until(() => own(h)[0]?.s === "sent", "sent after the restart");
        expect(h.hs.to(membersPath)).toHaveLength(3);
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(1);
        await h.client.stop();
    });

    it("the room left while the list is fetched again after encrypting: discarded, room-gone, nothing stored or sent", async () => {
        let answer: () => void = () => undefined;
        let calls = 0;
        const h = await harness({ members: () => (++calls === 2 ? new Promise((r) => (answer = () => r(membersReply([USER, "join"], [BOB, "join"])))) : membersReply([USER, "join"], [BOB, "join"])) });
        await started(h);
        await gapDuringEncrypt(h);
        await h.until(() => h.hs.to(membersPath).length === 2, "fetched again");
        h.syncs.push(syncBody("s3", { leave: { [ROOM]: joined({ state: [memberEvent(USER, "leave")] }) } }));
        await h.until(() => h.client.room(ROOM) === null, "left");
        answer();
        await h.until(() => h.logs.some((l) => l.event === "ciphertext-discarded") && h.client.status().unsentAtRisk === 1, "discarded");
        await h.idle();
        expect(h.store.outbox.size).toBe(0);
        expect(sends(h)).toHaveLength(0);
        // Back in the room: the message shows as failed (room-gone).
        h.syncs.push(syncBody("s4", { join: { [ROOM]: joined({ state: [encryptionEvent(), memberEvent(USER, "join")] }) } }));
        await h.until(() => h.client.room(ROOM) !== null && own(h).length === 1, "back");
        expect(own(h)[0]).toMatchObject({ s: "failed", failure: { code: "room-gone" } });
        await h.client.stop();
    });

    it("the fetch after encrypting counts against recipientRounds: past it, recipients-changing, nothing stored", async () => {
        const h = await harness({ tuning: { recipientRounds: 1 } });
        await started(h);
        await gapDuringEncrypt(h);
        await h.until(() => own(h)[0]?.s === "failed", "failed");
        expect(own(h)[0]).toMatchObject({ failure: { code: "recipients-changing" } });
        expect(h.hs.to(membersPath)).toHaveLength(1);
        expect(h.store.outbox.size).toBe(0);
        await h.client.stop();
    });

    it("the fetch after encrypting failing: the send waits and retries, never storing the unchecked ciphertext first", async () => {
        let calls = 0;
        const h = await harness({ members: () => (++calls === 2 ? { status: 500, json: {} } : membersReply([USER, "join"], [BOB, "join"])) });
        await started(h);
        await gapDuringEncrypt(h);
        await h.until(() => (own(h)[0] as { phase?: string }).phase === "waiting", "the fetch failed");
        expect(h.store.outbox.size).toBe(0);
        h.clock.advance(60_000);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(h.hs.to(membersPath)).toHaveLength(3);
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(1);
        await h.client.stop();
    });
});

describe("a message already stored is checked again before every attempt to send it", () => {
    const threeMembers = () => membersReply([USER, "join"], [BOB, "join"], [ERIN, "join"]);
    const erinLeaves = async (h: Harness, token: string) => {
        h.syncs.push(syncBody(token, { join: { [ROOM]: joined({ timeline: [memberEvent(ERIN, "leave")] }) } }));
        await h.until(() => h.client.members(ROOM).some((m) => m.userId === ERIN && m.membership === "leave"), "leave applied");
        h.port.markLeft(ROOM, ERIN);
    };
    const sessionOfBody = (body: Record<string, unknown>) => (body.session_id ?? (body as { content?: { session_id?: string } }).content?.session_id) as string;

    it("an in-run retry after a transport failure: a leave applied meanwhile discards the stored ciphertext; the same transaction id goes out with a new one", async () => {
        const h = await harness({ members: threeMembers });
        await started(h);
        h.sends.push({ status: 500, json: {} });
        sendOk(h, "erin leaves before the retry");
        await h.until(() => sends(h).length === 1 && h.store.outbox.size === 1, "first attempt failed, ciphertext stored");
        const first = sessionOfBody(putBodies(h)[0]);
        expect(h.port.holdersOf(putBodies(h)[0])).toEqual([USER, BOB, ERIN]);
        await erinLeaves(h, "s2");
        h.clock.advance(60_000);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(sends(h)).toHaveLength(2);
        expect(sends(h)[1].path).toBe(sends(h)[0].path);
        expect(h.port.holdersOf(putBodies(h)[1])).toEqual([USER, BOB]);
        expect(sessionOfBody(putBodies(h)[1])).not.toBe(first);
        expect(h.logs).toContainEqual({ event: "ciphertext-discarded", code: null, count: null });
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(2);
        expect(h.store.outbox.size).toBe(0);
        expect(h.port.violations).toEqual([]);
        await h.client.stop();
    });

    it("control: nobody left before the retry: the same ciphertext goes out again, one encrypt", async () => {
        const h = await harness({ members: threeMembers });
        await started(h);
        h.sends.push({ status: 500, json: {} });
        sendOk(h, "nothing changed before the retry");
        await h.until(() => sends(h).length === 1, "first attempt failed");
        h.clock.advance(60_000);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(sends(h)).toHaveLength(2);
        expect(sends(h)[1].body).toBe(sends(h)[0].body);
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(1);
        await h.client.stop();
    });

    it("retrySend hours later: a leave applied while the message sat failed discards the stored ciphertext", async () => {
        const h = await harness({ members: threeMembers });
        await started(h);
        h.sends.push({ status: 403, json: { errcode: "M_FORBIDDEN" } });
        const key = sendOk(h, "erin leaves while this sits failed");
        await h.until(() => own(h)[0]?.s === "failed", "failed");
        expect(h.store.outbox.size).toBe(1);
        const first = sessionOfBody(putBodies(h)[0]);
        await erinLeaves(h, "s2");
        expect(h.client.retrySend(ROOM, key)).toBe(true);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(sends(h)).toHaveLength(2);
        expect(sends(h)[1].path).toBe(sends(h)[0].path);
        expect(h.port.holdersOf(putBodies(h)[1])).toEqual([USER, BOB]);
        expect(sessionOfBody(putBodies(h)[1])).not.toBe(first);
        expect(h.store.outbox.size).toBe(0);
        expect(h.port.violations).toEqual([]);
        await h.client.stop();
    });

    it("a leave applied while putOutbox is out: the ciphertext just stored never reaches the wire", async () => {
        const store = new InspectableIdbStore();
        let gate: Promise<void> | null = null;
        let open: () => void = () => undefined;
        const put = store.putOutbox.bind(store);
        store.putOutbox = async (r) => {
            if (gate !== null) await gate;
            return put(r);
        };
        const h = await harness({ store, members: threeMembers });
        await started(h);
        gate = new Promise((r) => (open = r));
        sendOk(h, "erin leaves during the outbox write");
        await h.until(() => h.port.callsOf("encryptRoomEvent").length === 1, "encrypted");
        await h.idle();
        await erinLeaves(h, "s2");
        gate = null;
        open();
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(sends(h)).toHaveLength(1);
        expect(h.port.holdersOf(putBodies(h)[0])).toEqual([USER, BOB]);
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(2);
        expect(h.logs).toContainEqual({ event: "ciphertext-discarded", code: null, count: null });
        expect(h.store.outbox.size).toBe(0);
        expect(h.port.violations).toEqual([]);
        await h.client.stop();
    });

    it("500 failures exhausting retries, then member leaves, then retrySend: rotates key and excludes departed member", async () => {
        const h = await harness({ members: threeMembers, tuning: { sendRetries: 1 } });
        await started(h);
        h.sends.push({ status: 500, json: {} }, { status: 500, json: {} });
        const key = sendOk(h, "erin leaves before manual retry");
        await h.until(() => h.client.status().phase === "live" && sends(h).length === 1, "first 500");
        h.clock.advance(60_000);
        await h.until(() => own(h)[0]?.s === "failed", "failed after exhausting sendRetries");
        expect(own(h)[0]).toMatchObject({ s: "failed", failure: { code: "not-sent", retryable: true } });
        const first = sessionOfBody(putBodies(h)[0]);
        await erinLeaves(h, "s2");
        expect(h.client.retrySend(ROOM, key)).toBe(true);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(sends(h)).toHaveLength(3);
        expect(sends(h)[2].path).toBe(sends(h)[0].path);
        expect(h.port.holdersOf(putBodies(h)[2])).toEqual([USER, BOB]);
        expect(sessionOfBody(putBodies(h)[2])).not.toBe(first);
        expect(h.store.outbox.size).toBe(0);
        expect(h.port.violations).toEqual([]);
        await h.client.stop();
    });

    it("an in-run retry after a transport failure: a new member joining meanwhile discards the stored ciphertext and includes them", async () => {
        const h = await harness({ members: () => membersReply([USER, "join"], [BOB, "join"]) });
        await started(h);
        h.sends.push({ status: 500, json: {} });
        sendOk(h, "erin joins before the retry");
        await h.until(() => sends(h).length === 1 && h.store.outbox.size === 1, "first attempt failed, ciphertext stored");
        expect(h.port.holdersOf(putBodies(h)[0])).toEqual([USER, BOB]);
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(ERIN, "join")] }) } }));
        await h.until(() => h.client.members(ROOM).some((m) => m.userId === ERIN && m.membership === "join"), "join applied");
        h.clock.advance(60_000);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(sends(h)).toHaveLength(2);
        expect(sends(h)[1].path).toBe(sends(h)[0].path);
        expect(h.port.encrypted.map((e) => e.holders)).toEqual([
            [USER, BOB],
            [USER, BOB, ERIN],
        ]);
        expect(h.logs).toContainEqual({ event: "ciphertext-discarded", code: null, count: null });
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(2);
        expect(h.store.outbox.size).toBe(0);
        await h.client.stop();
    });

    it("stop() while deleting a stale outbox record: nothing sent, and restart re-encrypts cleanly", async () => {
        const store = new InspectableIdbStore();
        let gate: Promise<void> | null = null;
        let open: () => void = () => undefined;
        const del = store.deleteOutbox.bind(store);
        store.deleteOutbox = async (txnId) => {
            if (gate !== null) await gate;
            return del(txnId);
        };
        let erinJoined = true;
        const h = await harness({
            store,
            members: () => (erinJoined ? threeMembers() : membersReply([USER, "join"], [BOB, "join"])),
        });
        await started(h);
        h.sends.push({ status: 500, json: {} });
        sendOk(h, "stopped while discarding stale outbox");
        await h.until(() => sends(h).length === 1 && store.outbox.size === 1, "first attempt failed");
        erinJoined = false;
        await erinLeaves(h, "s2");
        gate = new Promise((r) => (open = r));
        h.clock.advance(60_000);
        await h.until(() => h.logs.some((l) => l.event === "ciphertext-discarded"), "discarding stale record");
        const stopping = h.client.stop();
        gate = null;
        open();
        await stopping;
        expect(sends(h)).toHaveLength(1);
        expect(store.outbox.size).toBe(0);
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ timeline: [memberEvent(BOB, "join")] }) } }));
        await h.client.start();
        await h.until(() => own(h)[0]?.s === "sent", "re-encrypted and sent after restart");
        expect(sends(h)).toHaveLength(2);
        expect(h.port.holdersOf(putBodies(h)[1])).toEqual([USER, BOB]);
        expect(h.port.violations).toEqual([]);
        await h.client.stop();
    });

    it("the room left while a stored message waits to be retried: room-gone, the stale ciphertext removed from the outbox, nothing sent", async () => {
        const h = await harness();
        await started(h);
        h.sends.push({ status: 500, json: {} });
        sendOk(h, "to a room left before the retry");
        await h.until(() => sends(h).length === 1 && h.store.outbox.size === 1, "first attempt failed, ciphertext stored");
        h.syncs.push(syncBody("s2", { leave: { [ROOM]: joined({ state: [memberEvent(USER, "leave")] }) } }));
        await h.until(() => h.client.room(ROOM) === null, "left");
        h.clock.advance(60_000);
        await h.until(() => h.logs.some((l) => l.event === "ciphertext-discarded") && h.store.outbox.size === 0, "discarded and removed");
        await h.idle();
        expect(sends(h)).toHaveLength(1);
        expect(h.client.status().unsentAtRisk).toBe(1);
        expect(h.logs.some((l) => l.event === "recipients-changing")).toBe(false);
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ state: [encryptionEvent(), memberEvent(USER, "join")] }) } }));
        await h.until(() => h.client.room(ROOM) !== null && own(h).length === 1, "back");
        expect(own(h)[0]).toMatchObject({ s: "failed", failure: { code: "room-gone" } });
        await h.client.stop();
    });

    it("the room left while the first member list is out: room-gone, no key shared (the list answer is never taken for a room that is gone)", async () => {
        let answer: () => void = () => undefined;
        const h = await harness({ members: () => new Promise((r) => (answer = () => r(membersReply([USER, "join"], [BOB, "join"])))) });
        await started(h);
        sendOk(h, "the room goes while its members load");
        await h.until(() => h.hs.to(membersPath).length === 1, "members out");
        h.syncs.push(syncBody("s2", { leave: { [ROOM]: joined({ state: [memberEvent(USER, "leave")] }) } }));
        await h.until(() => h.client.room(ROOM) === null, "left");
        answer();
        await h.idle();
        expect(h.port.callsOf("prepareRoom")).toHaveLength(0);
        expect(sends(h)).toHaveLength(0);
        expect(h.logs.some((l) => l.event === "recipients-changing")).toBe(false);
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ state: [encryptionEvent(), memberEvent(USER, "join")] }) } }));
        await h.until(() => h.client.room(ROOM) !== null && own(h).length === 1, "back");
        expect(own(h)[0]).toMatchObject({ s: "failed", failure: { code: "room-gone" } });
        await h.client.stop();
    });

    it("deleteOutbox returning failed/quota pauses without clearing m.stored and retries deleting stale ciphertext before re-encrypting", async () => {
        const store = new InspectableIdbStore();
        const del = store.deleteOutbox.bind(store);
        let failDelete = true;
        store.deleteOutbox = async (txnId) => {
            if (failDelete) return { ok: false, code: "failed" };
            return del(txnId);
        };
        let erinJoined = true;
        const h = await harness({
            store,
            members: () => (erinJoined ? threeMembers() : membersReply([USER, "join"], [BOB, "join"])),
        });
        await started(h);
        h.sends.push({ status: 500, json: {} });
        sendOk(h, "delete outbox fails then recovers");
        await h.until(() => sends(h).length === 1 && store.outbox.size === 1, "first attempt failed and stored");
        erinJoined = false;
        await erinLeaves(h, "s2");
        h.clock.advance(60_000);
        await h.until(() => h.logs.some((l) => l.event === "outbox-write-failed" && l.code === "failed"), "deleteOutbox failed and paused");
        expect(sends(h)).toHaveLength(1);
        expect(store.outbox.size).toBe(1);
        expect(h.client.status().phase).toBe("storage-full");
        expect(h.client.status().unsentAtRisk).toBe(0);
        failDelete = false;
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ timeline: [memberEvent(BOB, "join")] }) } }));
        await h.until(() => own(h)[0]?.s === "sent", "deleted stale outbox, re-encrypted and sent");
        expect(sends(h)).toHaveLength(2);
        expect(store.outbox.size).toBe(0);
        expect(h.port.holdersOf(putBodies(h)[1])).toEqual([USER, BOB]);
        await h.client.stop();
    });

    it("deleteOutbox returning unavailable halts the client with client-store-unavailable instead of sending stale ciphertext", async () => {
        const store = new InspectableIdbStore();
        const del = store.deleteOutbox.bind(store);
        let failDelete = true;
        store.deleteOutbox = async (txnId) => {
            if (failDelete) return { ok: false, code: "unavailable" };
            return del(txnId);
        };
        let erinJoined = true;
        const h = await harness({
            store,
            members: () => (erinJoined ? threeMembers() : membersReply([USER, "join"], [BOB, "join"])),
        });
        await started(h);
        h.sends.push({ status: 500, json: {} });
        sendOk(h, "delete outbox unavailable");
        await h.until(() => sends(h).length === 1 && store.outbox.size === 1, "first attempt failed and stored");
        erinJoined = false;
        await erinLeaves(h, "s2");
        h.clock.advance(60_000);
        await h.until(
            () => sessions(h).some((e) => e.signal.kind === "client-store-unavailable" && e.signal.code === "unavailable"),
            "halted on unavailable deleteOutbox",
        );
        expect(sends(h)).toHaveLength(1);
        expect(h.client.status().phase).toBe("stopped");
        failDelete = false;
        await h.client.stop();
    });

    it("stop() right after putOutbox commits reconciles m.stored on restart so a subsequent leave still deletes the outbox record", async () => {
        const store = new InspectableIdbStore();
        const put = store.putOutbox.bind(store);
        let gate: Promise<void> | null = null;
        let open: () => void = () => undefined;
        let erinJoined = true;
        const h = await harness({
            store,
            members: () => (erinJoined ? threeMembers() : membersReply([USER, "join"], [BOB, "join"])),
        });
        store.putOutbox = async (rec) => {
            const res = await put(rec);
            if (gate !== null) await gate;
            return res;
        };
        await started(h);
        gate = new Promise((r) => (open = r));
        sendOk(h, "stopped while putOutbox returned");
        await h.until(() => store.outbox.size === 1, "putOutbox committed to store");
        const stopping = h.client.stop();
        gate = null;
        open();
        await stopping;
        expect(sends(h)).toHaveLength(0);
        expect(store.outbox.size).toBe(1);
        erinJoined = false;
        h.syncs.push(syncBody("s2", { leave: { [ROOM]: joined({ state: [memberEvent(USER, "leave")] }) } }));
        await h.client.start();
        await h.until(() => h.client.room(ROOM) === null && store.outbox.size === 0, "stale outbox reconciled and deleted on room-gone");
        expect(sends(h)).toHaveLength(0);
        await h.client.stop();
    });
});

describe("a busy room on a server that refuses at: the member-list requests are bounded", () => {
    it("every answer overlapped by a sync: asked recipientRounds times in all, then recipients-changing", async () => {
        let n = 0;
        let h: Harness | null = null;
        h = await harness({
            tuning: { recipientRounds: 3 },
            members: async (seen) => {
                if (seen.query.get("at") !== null) return { status: 400, json: { errcode: "M_INVALID_PARAM" } };
                n += 1;
                const x = h as Harness;
                x.syncs.push(syncBody(`b${n}`, { join: { [ROOM]: joined({ timeline: [memberEvent(BOB, "join")] }) } }));
                await x.until(() => x.syncRequests().some((r) => r.since === `b${n}`), "a sync while it is out");
                return membersReply([USER, "join"], [BOB, "join"]);
            },
        });
        await started(h);
        sendOk(h, "busy room");
        // The room stays busy: a sync with something in it after every answer too.
        for (let i = 0; own(h)[0]?.s !== "failed" && i < 10; i += 1) {
            h.syncs.push(syncBody(`t${i}`, { join: { [ROOM]: joined({ timeline: [memberEvent(BOB, "join")] }) } }));
            await h.idle();
        }
        expect(own(h)[0]).toMatchObject({ failure: { code: "recipients-changing" } });
        expect(h.hs.to(membersPath)).toHaveLength(3);
        expect(h.port.callsOf("prepareRoom")).toHaveLength(0);
        await h.client.stop();
    });
});

describe("an empty answer is no progress whatever its token", () => {
    it("fifty instant empty answers, each with a new token: one request per wait, never a burst", async () => {
        const h = await harness();
        await started(h);
        for (let i = 2; i < 52; i += 1) h.syncs.push(syncBody(`s${i}`, {}));
        const n = h.syncRequests().length;
        await h.until(() => h.logs.some((l) => l.event === "sync-no-progress"), "a wait");
        await h.idle();
        expect(h.syncRequests()).toHaveLength(n);
        h.clock.advance(1_000);
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 2, "the second wait");
        await h.idle();
        expect(h.syncRequests()).toHaveLength(n + 1);
        h.clock.advance(1_999);
        await h.idle();
        expect(h.syncRequests()).toHaveLength(n + 1);
        await h.client.stop();
    });

    it("the store: a new token is committed (the port has taken it); the same token with nothing in it is not", async () => {
        const h = await harness();
        await started(h);
        const commits = () => h.writes.length;
        const before = commits();
        h.syncs.push(syncBody("s1", {}));
        await h.until(() => h.logs.some((l) => l.event === "sync-no-progress"), "same token, empty");
        await h.idle();
        expect(commits()).toBe(before);
        h.clock.advance(1_000);
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 2, "new token, empty");
        await h.idle();
        expect(commits()).toBe(before + 1);
        await h.client.stop();
    });
});

describe("what counts as progress: each part of the definition, with no wait allowed", () => {
    // Every case answers at once with a NEW token and otherwise nothing, so that the one part under test alone
    // is what keeps the next request from waiting. `until()` moves no clock: a wait the client makes fails the test.
    const counts = (n: number, fallback: string[] = ["signed_curve25519"]) => ({ device_one_time_keys_count: { signed_curve25519: n }, device_unused_fallback_key_types: fallback });
    const first = () => syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent(), memberEvent(USER, "join"), memberEvent(BOB, "join")], prevBatch: "p0" }) } }, counts(50));
    const raw = { sender: BOB, type: "m.room_key.withheld", content: { code: "m.unavailable" } };

    type Case = { name: string; answer: () => Reply; prepare?: (h: Harness) => void };
    const cases: Case[] = [
        { name: "a room change (reduced.changed)", answer: () => syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(BOB, "join")] }) } }, counts(50)) },
        { name: "a room that went (reduced.removed)", answer: () => syncBody("s2", { leave: { [ROOM]: joined() } }, counts(50)) },
        { name: "a changed m.direct (directChanged)", answer: () => syncBody("s2", {}, { ...counts(50), account_data: { events: [{ type: "m.direct", content: { [BOB]: [ROOM] } }] } }) },
        { name: "a to-device event the port kept to itself (input.toDevice)", answer: () => syncBody("s2", {}, { ...counts(50), to_device: { events: [raw] } }) },
        { name: "a to-device event the port handed back (out.toDevice), the server sending none", answer: () => syncBody("s2", {}, counts(50)), prepare: (h) => void (h.port.nextOutput = { toDevice: [{ id: "t1", sender: BOB, senderDevice: "D", type: "x.app", content: {}, encrypted: true }] }) },
        { name: "a room key arriving (out.roomKeys), the server sending nothing", answer: () => syncBody("s2", {}, counts(50)), prepare: (h) => h.port.deliverKey(ROOM, "sess-1") },
        { name: "a device list change (deviceLists.changed)", answer: () => syncBody("s2", {}, { ...counts(50), device_lists: { changed: [BOB] } }) },
        { name: "a device list departure (deviceLists.left)", answer: () => syncBody("s2", {}, { ...counts(50), device_lists: { left: [CAROL] } }) },
        { name: "a different one-time key count", answer: () => syncBody("s2", {}, counts(49)) },
        { name: "a different unused fallback key list", answer: () => syncBody("s2", {}, counts(50, [])) },
    ];

    it.each(cases)("$name: the next request goes out at once", async ({ answer, prepare }) => {
        const h = await harness();
        await started(h, first());
        const n = h.syncRequests().length;
        prepare?.(h);
        h.syncs.push(answer());
        await h.until(() => h.syncRequests().length === n + 1 && h.syncRequests().at(-1)?.since === "s2", "asked again with the new token, no wait");
        expect(h.logs.filter((l) => l.event === "sync-no-progress")).toEqual([]);
        await h.client.stop();
    });

    it("control: the same answer with none of those parts waits (a new token alone is not progress)", async () => {
        const h = await harness();
        await started(h, first());
        const n = h.syncRequests().length;
        h.syncs.push(syncBody("s2", {}, counts(50)));
        await h.until(() => h.logs.some((l) => l.event === "sync-no-progress"), "waits");
        await h.idle();
        expect(h.syncRequests()).toHaveLength(n);
        h.clock.advance(999);
        await h.idle();
        expect(h.syncRequests()).toHaveLength(n);
        h.clock.advance(1);
        await h.until(() => h.syncRequests().length === n + 1, "asked once the wait is over");
        await h.client.stop();
    });

    it("key counts that are merely present (Synapse sends them on every answer) are not progress; the first sight is a baseline", async () => {
        const h = await harness();
        // The initial answer carries no counts: the first answer that does only sets the baseline.
        await started(h);
        const n = h.syncRequests().length;
        h.syncs.push(syncBody("s2", {}, counts(50)));
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 1, "baseline: still a wait");
        h.clock.advance(1_000);
        h.syncs.push(syncBody("s3", {}, counts(50)));
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 2, "unchanged counts: a wait again, doubled");
        await h.idle();
        expect(h.syncRequests()).toHaveLength(n + 1);
        h.clock.advance(1_999);
        await h.idle();
        expect(h.syncRequests()).toHaveLength(n + 1);
        h.clock.advance(1);
        await h.until(() => h.syncRequests().length === n + 2, "asked after 2 s");
        await h.client.stop();
    });

    it("an empty initial sync (since === null) does not wait before the first incremental poll", async () => {
        const h = await harness();
        h.syncs.push(syncBody("s1", {}));
        expect(await h.client.start()).toEqual({ ok: true });
        await h.until(() => h.syncRequests().length === 2 && h.syncRequests()[1].since === "s1", "polled immediately after empty initial sync");
        expect(h.logs.filter((l) => l.event === "sync-no-progress")).toEqual([]);
        await h.client.stop();
    });

    it("key counts with keys in a different order are unchanged (wait), and an answer without key fields preserves the baseline", async () => {
        const h = await harness();
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent(), memberEvent(USER, "join"), memberEvent(BOB, "join")], prevBatch: "p0" }) } }, {
            device_one_time_keys_count: { signed_curve25519: 50, curve25519: 10 },
            device_unused_fallback_key_types: ["signed_curve25519", "curve25519"],
        }));
        const n = h.syncRequests().length;
        // Same counts and fallback types in reverse order: not a change -> waits.
        h.syncs.push(syncBody("s2", {}, {
            device_one_time_keys_count: { curve25519: 10, signed_curve25519: 50 },
            device_unused_fallback_key_types: ["curve25519", "signed_curve25519"],
        }));
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 1, "reordered keys still wait");
        h.clock.advance(1_000);
        // Answer without either key field: waits, and keeps the previous baseline.
        h.syncs.push(syncBody("s3", {}));
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 2, "absent key fields still wait");
        h.clock.advance(2_000);
        // Same counts as s1 again: still unchanged against kept baseline -> waits.
        h.syncs.push(syncBody("s4", {}, {
            device_one_time_keys_count: { signed_curve25519: 50, curve25519: 10 },
            device_unused_fallback_key_types: ["signed_curve25519", "curve25519"],
        }));
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 3, "baseline preserved across absent answer");
        h.clock.advance(4_000);
        // Now one key count changes: asked at once with no wait.
        h.syncs.push(syncBody("s5", {}, {
            device_one_time_keys_count: { signed_curve25519: 49, curve25519: 10 },
            device_unused_fallback_key_types: ["signed_curve25519", "curve25519"],
        }));
        await h.until(() => h.syncRequests().length === n + 4 && h.syncRequests().at(-1)?.since === "s5", "count change resets and polls at once");
        expect(h.logs.filter((l) => l.event === "sync-no-progress").map((l) => l.count)).toEqual([1, 2, 3]);
        await h.client.stop();
    });

    it("a change in the counts resets the wait that was growing", async () => {
        const h = await harness();
        await started(h, first());
        h.syncs.push(syncBody("s2", {}, counts(50)));
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 1, "a wait");
        h.clock.advance(1_000);
        h.syncs.push(syncBody("s3", {}, counts(49)));
        await h.until(() => h.syncRequests().at(-1)?.since === "s3", "progress: asked at once");
        h.syncs.push(syncBody("s4", {}, counts(49)));
        await h.until(() => h.logs.filter((l) => l.event === "sync-no-progress").length === 2, "the next empty answer waits");
        expect(h.logs.filter((l) => l.event === "sync-no-progress").map((l) => l.count)).toEqual([1, 1]);
        await h.client.stop();
    });
});

describe("the at fallback lasts the run only", () => {
    it("a server that refused at in one run is asked with at again after a restart", async () => {
        let refuse = true;
        const h = await harness({
            members: (seen) => (refuse && seen.query.get("at") !== null ? { status: 400, json: { errcode: "M_INVALID_PARAM" } } : membersReply([USER, "join"], [BOB, "join"])),
        });
        await started(h);
        sendOk(h, "first run");
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(h.hs.to(membersPath).map((s) => s.query.get("at"))).toEqual(["s1", null]);
        await h.client.stop();
        refuse = false;
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [memberEvent(BOB, "join")] }) } }));
        await h.client.start();
        await h.until(() => h.syncRequests().some((r) => r.since === "s2"), "live");
        sendOk(h, "second run");
        await h.until(() => own(h).every((s) => s.s === "sent"), "sent");
        expect(h.hs.to(membersPath).map((s) => s.query.get("at"))).toEqual(["s1", null, "s2"]);
        await h.client.stop();
    });
});

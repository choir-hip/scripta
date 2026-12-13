// @vitest-environment node
// The paths the other client tests do not reach: defaults, the filter upload,
// skipped rooms, content-loss retries, overlapping decryption passes, the
// outbox restored into a running queue, and stop() at the remaining awaits.

import { afterAll, describe, expect, it } from "vitest";
import { portError } from "@/__tests__/support/chatPortDouble";
import {
    BOB,
    encrypted,
    encryptionEvent,
    FILTER,
    harness,
    initialRoom,
    joined,
    memberEvent,
    ROOM,
    ROOM2,
    roomPath,
    started,
    syncBody,
    USER,
    type Harness,
    installPlaintextScan,
    InspectableIdbStore,
} from "@/__tests__/support/chatHarness";
import { assertFileInvariants, flush } from "@/__tests__/support/matrixFakeHomeserver";
import { ChatClient } from "./client";
import type { EventState } from "./model";
import { LIMITS } from "./roomState";
import { MemoryClientStore, type OutboxRecord } from "./store";

afterAll(assertFileInvariants);
installPlaintextScan();

const own = (h: Harness, roomId = ROOM): EventState[] => (h.client.timeline(roomId)?.entries ?? []).filter((e) => e.key.startsWith("local:")).map((e) => e.state);
const sends = (h: Harness) => h.hs.seen.filter((s) => s.method === "PUT");

describe("defaults and the loop's rarer paths", () => {
    it("runs with only the session, the port and the store", async () => {
        const h = await harness();
        const client = new ChatClient({ session: h.session, crypto: h.port, store: new MemoryClientStore() });
        h.port.notRecorded = true; // something to log, to the default logger
        h.syncs.push(initialRoom("s1", [encrypted(h.port, { sender: USER, body: "x" })]));
        expect(await client.start()).toEqual({ ok: true });
        await h.until(() => client.status().phase === "live", "live");
        expect(client.timeline(ROOM)?.entries[0].state).toMatchObject({ s: "decrypted", senderKind: "human" });
        await client.stop();
    });

    it("the filter upload failing backs off; stop() while it is in flight applies nothing", async () => {
        const h = await harness();
        h.hs.once("POST", FILTER, () => ({ status: 500, json: {} }));
        h.syncs.push(initialRoom());
        await h.client.start();
        await h.until(() => h.client.status().phase === "backing-off", "backing off");
        expect(h.hs.to("/_matrix/client/v3/sync")).toHaveLength(0);
        h.clock.advance(1_000);
        await h.until(() => h.client.status().phase === "live", "live");
        await h.client.stop();

        const h2 = await harness();
        let answer: () => void = () => undefined;
        h2.hs.once("POST", FILTER, () => new Promise((r) => (answer = () => r({ json: { filter_id: "late" } }))));
        await h2.client.start();
        await h2.until(() => h2.hs.to(FILTER).length === 1, "uploading");
        const stopping = h2.client.stop();
        answer();
        await stopping;
        expect(h2.store.meta).toBeNull();
        expect(h2.hs.to("/_matrix/client/v3/sync")).toHaveLength(0);
    });

    it("rooms over the bound are skipped and counted in the log", async () => {
        const h = await harness();
        const join: Record<string, unknown> = {};
        for (let i = 0; i <= LIMITS.rooms; i += 1) join[`!r${i}:hs.example`] = joined();
        await started(h, syncBody("s1", { join }));
        expect(h.logs).toContainEqual({ event: "rooms-skipped", code: null, count: 1 });
        expect(h.client.rooms()).toHaveLength(LIMITS.rooms);
        await h.client.stop();
    });

    it("an m.room.encryption the port cannot be given is never fed; the room is unsupported", async () => {
        const h = await harness();
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent(42)] }) } }));
        expect(h.port.callsOf("setRoomEncryption")).toHaveLength(0);
        expect(h.client.room(ROOM)?.encryption.status).toBe("unsupported");
        await h.client.stop();
    });

    it("kept-stored settings are logged; the room stays hybrid", async () => {
        const h = await harness();
        await started(h);
        h.port.keptStored = true;
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [encryptionEvent()] }) } }));
        await h.until(() => h.logs.some((l) => l.event === "room-encryption-kept-stored"), "kept");
        expect(h.client.room(ROOM)?.encryption).toEqual({ status: "hybrid" });
        await h.client.stop();
    });

    it("after a start-over that may have lost content, every waiting event is tried again; only unencrypted rooms' members are left out", async () => {
        const h = await harness();
        const waiting = encrypted(h.port, { body: "w" });
        await started(h, syncBody("s1", { join: {
            [ROOM]: joined({ state: [encryptionEvent(), memberEvent(BOB, "join"), memberEvent("@gone:hs.example", "leave")], timeline: [waiting] }),
            [ROOM2]: joined({ state: [memberEvent("@plain:hs.example", "join")] }),
        } }));
        expect(h.port.callsOf("decryptRoomEvent")).toHaveLength(1);
        h.port.errors.receiveSync = [portError({ code: "sync-unprocessable" })];
        // The refused sync, then the initial sync of the start-over.
        h.syncs.push(syncBody("s2", {}), syncBody("s3", { join: { [ROOM]: joined({ state: [encryptionEvent(), memberEvent(BOB, "join")], timeline: [waiting] }), [ROOM2]: joined({ state: [memberEvent("@plain:hs.example", "join")] }) } }));
        await h.until(() => h.port.callsOf("decryptRoomEvent").length === 2, "tried again");
        const input = h.port.callsOf("receiveSync").at(-1)?.[0] as { deviceLists: { changed: string[] } };
        expect(input.deviceLists.changed).toContain(BOB);
        expect(input.deviceLists.changed).not.toContain("@plain:hs.example");
        expect(input.deviceLists.changed).not.toContain("@gone:hs.example");
        await h.client.stop();
    });

    it("a replay record that could not be written is logged", async () => {
        const h = await harness();
        h.port.notRecorded = true;
        await started(h, initialRoom("s1", [encrypted(h.port, { sender: USER, body: "x" })]));
        expect(h.logs).toContainEqual({ event: "not-recorded", code: null, count: null });
        await h.client.stop();
    });

    it("decryption asked for during a pass runs once more after it, never twice at once", async () => {
        const h = await harness();
        const release = h.port.hold("decryptRoomEvent");
        h.syncs.push(initialRoom("s1", [encrypted(h.port, { sender: USER, body: "new" })]));
        await h.client.start();
        await h.until(() => h.port.callsOf("decryptRoomEvent").length === 1, "first pass held");
        h.hs.once("GET", `${roomPath(ROOM)}/messages`, () => ({ json: { chunk: [encrypted(h.port, { sender: USER, body: "old" })], start: "p0", end: "p1" } }));
        const loading = h.client.loadOlder(ROOM);
        await h.until(() => h.client.timeline(ROOM)?.entries.length === 2, "page added while the first pass is held");
        release();
        expect(await loading).toEqual({ ok: true, added: 1 });
        await h.until(() => h.client.timeline(ROOM)?.entries.every((e) => e.state.s === "decrypted") === true, "both decrypted");
        expect(h.port.callsOf("decryptRoomEvent")).toHaveLength(2);
        await h.client.stop();
    });
});

describe("the outbox and the queue", () => {
    it("a restart of the same client keeps the queue in memory, with its text, and adds nothing twice", async () => {
        const h = await harness();
        await started(h);
        h.sends.push(() => new Promise(() => undefined));
        h.client.sendText(ROOM, "one");
        h.client.sendText(ROOM, "two");
        await h.until(() => sends(h).length === 1, "in flight");
        await h.client.stop();
        expect(h.store.outbox.size).toBe(1);
        h.syncs.push(syncBody("s2", {}));
        expect(await h.client.start()).toEqual({ ok: true });
        await h.until(() => own(h).every((s) => s.s === "sent"), "both sent");
        expect(own(h)).toEqual([{ s: "sent", text: "one" }, { s: "sent", text: "two" }]);
        await h.client.stop();
    });

    it("on load, stored messages go in their order; one already echoed in the stored room is deleted", async () => {
        const store = new InspectableIdbStore();
        const h = await harness({ store });
        const echoed = encrypted(h.port, { sender: USER, body: "e", txnId: "t-echoed" });
        await started(h, initialRoom("s1", [echoed]));
        await h.client.stop();
        const content = (h.port.callsOf("encryptRoomEvent").length, { algorithm: "x", ciphertext: "opaque-stored", session_id: "s" });
        const put = (r: OutboxRecord) => store.putOutbox(r);
        await put({ txnId: "t-b", roomId: ROOM, seq: 2, content });
        await put({ txnId: "t-a", roomId: ROOM, seq: 1, content });
        await put({ txnId: "t-echoed", roomId: ROOM, seq: 3, content });

        const h2 = await harness({ store, port: h.port });
        await started(h2, syncBody("s2", {}), [1000]);
        await h2.until(() => sends(h2).length === 2 && store.outbox.size === 0, "both sent");
        expect(sends(h2).map((s) => decodeURIComponent(s.path.slice(s.path.lastIndexOf("/") + 1)))).toEqual(["t-a", "t-b"]);
        await h2.client.stop();
    });

    it("a queued message whose room became unsupported or unknown meanwhile fails without encrypting", async () => {
        const h = await harness();
        await started(h);
        const release = h.port.hold("prepareRoom");
        h.client.sendText(ROOM, "first");
        h.client.sendText(ROOM, "second");
        await h.until(() => h.port.callsOf("prepareRoom").length === 1, "first held");
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [encryptionEvent("m.megolm.v1.aes-sha2")] }) } }));
        await h.until(() => h.client.room(ROOM)?.encryption.status === "unsupported", "downgraded");
        release();
        await h.until(() => own(h)[0]?.s === "failed", "first failed");
        expect(own(h)[0]).toMatchObject({ failure: { code: "room-unsupported" } });
        const first = (h.client.timeline(ROOM)?.entries ?? []).find((e) => e.key.startsWith("local:"))?.key as string;
        expect(h.client.discardSend(ROOM, first)).toBe(true);
        await h.until(() => own(h)[0]?.s === "failed", "second failed");
        expect(own(h)).toEqual([{ s: "failed", failure: { code: "room-unsupported" }, text: "second" }]);
        expect(h.port.callsOf("prepareRoom")).toHaveLength(1);
        await h.client.stop();
    });

    it("stop() while the ciphertext is being stored, or while the encryption is fed again, applies nothing", async () => {
        class Slow extends InspectableIdbStore {
            gate: Promise<void> | null = null;
            override async putOutbox(r: OutboxRecord) {
                if (this.gate) await this.gate;
                return super.putOutbox(r);
            }
        }
        const store = new Slow();
        let open: () => void = () => undefined;
        store.gate = new Promise((r) => (open = r));
        const h = await harness({ store });
        await started(h);
        h.client.sendText(ROOM, "x");
        await h.until(() => h.port.callsOf("encryptRoomEvent").length === 1, "encrypted");
        const stopping = h.client.stop();
        open();
        await stopping;
        expect(sends(h)).toHaveLength(0);

        const h2 = await harness();
        await started(h2);
        h2.port.errors.prepareRoom = [portError({ code: "room-not-encrypted" })];
        const release = h2.port.hold("setRoomEncryption");
        h2.client.sendText(ROOM, "y");
        await h2.until(() => h2.port.callsOf("setRoomEncryption").length === 2, "fed again");
        const stopping2 = h2.client.stop();
        release();
        await stopping2;
        expect(h2.port.callsOf("prepareRoom")).toHaveLength(1);
    });

    it("stop() waits for work still running after the loop has ended", async () => {
        const h = await harness();
        await started(h);
        const release = h.port.hold("prepareRoom");
        h.client.sendText(ROOM, "x");
        await h.until(() => h.port.callsOf("prepareRoom").length === 1, "held");
        let stopped = false;
        const stopping = h.client.stop().then(() => (stopped = true));
        for (let i = 0; i < 5; i += 1) await flush();
        expect(stopped).toBe(false);
        release();
        await stopping;
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(0);
    });

    it("members whose power is not listed get the room's default; events without a timestamp sort last", async () => {
        const h = await harness();
        await started(h, syncBody("s1", { join: {
            [ROOM]: joined({ state: [encryptionEvent(), memberEvent(BOB, "join"), { type: "m.room.power_levels", state_key: "", sender: BOB, content: { users_default: 3 } }], timeline: [{ ...encrypted(h.port, { sender: USER }), origin_server_ts: "never" }] }),
            [ROOM2]: joined({ state: [encryptionEvent()] }),
        } }));
        expect(h.client.members(ROOM)[0].powerLevel).toBe(3);
        expect(h.client.rooms().map((r) => r.lastActivityTs)).toEqual([null, null]);
        await h.client.stop();
    });

    it("exposes m.direct mappings via directRooms()", async () => {
        const h = await harness();
        await started(
            h,
            syncBody(
                "s1",
                { join: { [ROOM]: joined({ state: [encryptionEvent()] }) } },
                {
                    account_data: {
                        events: [
                            {
                                type: "m.direct",
                                content: {
                                    [BOB]: [ROOM, ROOM2],
                                },
                            },
                        ],
                    },
                },
            ),
        );
        expect(h.client.directRooms()).toEqual({ [BOB]: [ROOM, ROOM2] });
        await h.client.stop();
    });
});

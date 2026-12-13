// @vitest-environment node
// The port double keeps the real port's rules: one sync at a time, the
// identity gate before a room key is shared, a ciphertext bound to its room,
// a refused sync fixing the position, and a repeated sync (initial too)
// answered from the store. The client tests rely on each of these.

import { describe, expect, it } from "vitest";
import type { SyncInput } from "@/app/lib/chat/cryptoPortTypes";
import { HYBRID, PortDouble, SAMPLE_ERRORS } from "./chatPortDouble";

const ROOM = "!room:hs.example";
const OTHER = "!other:hs.example";
const BOB = "@bob:hs.example";

const input = (since: string | null, nextBatch: string, changed: string[] = []): SyncInput => ({
    since,
    nextBatch,
    toDevice: [],
    deviceLists: { changed, left: [] },
    oneTimeKeyCounts: null,
    unusedFallbackKeyTypes: null,
});

async function withRoom(): Promise<PortDouble> {
    const port = new PortDouble();
    await port.setRoomEncryption(ROOM, { algorithm: HYBRID });
    return port;
}

describe("the port double", () => {
    it("one sync at a time: a second while one is in flight answers sync-in-flight and is a violation", async () => {
        const port = new PortDouble();
        const release = port.hold("receiveSync");
        const first = port.receiveSync(input(null, "s1"));
        const second = await port.receiveSync(input(null, "s1"));
        expect(second).toMatchObject({ ok: false, error: { code: "sync-in-flight" } });
        expect(port.violations).toEqual(["two syncs at once"]);
        release();
        expect((await first).ok).toBe(true);
    });

    it("the identity gate: a member's changed identity blocks sharing until acknowledged; our own identity not ready blocks it too", async () => {
        const port = await withRoom();
        port.changeIdentity(BOB);
        expect(await port.prepareRoom(ROOM, [BOB])).toMatchObject({ ok: false, error: { code: "identity-needs-acknowledgement", users: [BOB] } });
        expect(await port.encryptRoomEvent({ roomId: ROOM, members: [BOB], type: "m.room.message", content: {} })).toMatchObject({ ok: false, error: { code: "identity-needs-acknowledgement" } });
        expect((await port.prepareRoom(ROOM, ["@carol:hs.example"])).ok).toBe(true);
        port.acknowledge(BOB);
        expect((await port.prepareRoom(ROOM, [BOB])).ok).toBe(true);
        port.ownIdentity = "device-not-verified";
        expect(await port.prepareRoom(ROOM, [])).toMatchObject({ ok: false, error: { code: "own-identity-not-ready", reason: "device-not-verified" } });
    });

    it("a ciphertext decrypts only in its own room", async () => {
        const port = await withRoom();
        const content = port.encryptAs(ROOM, BOB, "m.room.message", { msgtype: "m.text", body: "b" }, true);
        const event = { type: "m.room.encrypted", event_id: "$e:hs.example", sender: BOB, origin_server_ts: 1, content };
        expect(await port.decryptRoomEvent({ roomId: OTHER, event })).toMatchObject({ ok: true, value: { kind: "undecryptable", reason: "missing-key" } });
        expect(await port.decryptRoomEvent({ roomId: ROOM, event })).toMatchObject({ ok: true, value: { kind: "decrypted" } });
    });

    it("a scripted refusal that leaves the sync to do again fixes the position: another since is out of order", async () => {
        for (const code of ["sync-unprocessable", "sync-failed", "storage-failed", "module-stopped"] as const) {
            const port = new PortDouble();
            expect((await port.receiveSync(input(null, "s1"))).ok).toBe(true);
            port.errors.receiveSync = [SAMPLE_ERRORS[code]];
            expect((await port.receiveSync(input("s1", "s2"))).ok).toBe(false);
            expect(await port.receiveSync(input("s0", "s2"))).toMatchObject({ ok: false, error: { code: "sync-out-of-order", expectedSince: "s1" } });
            expect((await port.receiveSync(input("s1", "s2"))).ok).toBe(true);
            // A refused initial sync: only another initial sync is in order, not the last position.
            port.errors.receiveSync = [SAMPLE_ERRORS[code]];
            expect((await port.receiveSync(input(null, "s3"))).ok).toBe(false);
            expect(await port.receiveSync(input("s2", "s3"))).toMatchObject({ ok: false, error: { code: "sync-out-of-order", expectedSince: null } });
        }
    });

    it("the same sync again, an initial one too, is answered from the store; a different one at the same position is not", async () => {
        const port = new PortDouble();
        expect(await port.receiveSync(input(null, "s1"))).toMatchObject({ ok: true, value: { fromStore: false } });
        expect(await port.receiveSync(input(null, "s1"))).toMatchObject({ ok: true, value: { fromStore: true } });
        expect(await port.receiveSync(input(null, "s1", [BOB]))).toMatchObject({ ok: true, value: { fromStore: false } });
    });
});

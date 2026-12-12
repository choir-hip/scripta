// The reviewers' probes, kept as tests against the real binding: each was a
// way to break the first version, and each asserts the behaviour that
// replaced it (README, "The replay records", "Syncs", "Timeouts").

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { PORT_METHODS, type DecryptOutcome, type RoomEncryptionContent } from "../src/port.ts";
import type { ReplayGuard } from "../src/replay.ts";
import { memoryStorageFactory } from "../src/storage.ts";
import type { HybridBinding } from "../src/wasm/binding.ts";
import { WasmCrypto } from "../src/wasm/index.ts";
import { Net, roomEvent } from "./support/net.ts";
import { loadBinding, must, Party, settle, until } from "./support/parties.ts";

let b: HybridBinding;
before(async () => {
    b = await loadBinding();
});

const ALICE = "@alice:a.test";
const BOB = "@bob:b.test";
const CAROL = "@carol:c.test";
const MALLORY = "@mallory:m.test";
const ROOM = "!room:a.test";
const HYBRID = { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" };

function party(net: Net, user: string, device: string, storage = memoryStorageFactory()): Party {
    return new Party(net, user, device, new WasmCrypto({ binding: b, transport: net.transport(user, device), storage }));
}

async function users(net: Net, specs: [string, string][], settings: (user: string) => RoomEncryptionContent = () => HYBRID): Promise<Party[]> {
    const ps = specs.map(([u, d]) => party(net, u, d));
    for (const p of ps) {
        await p.open();
        assert.equal(must(await p.port.bootstrapCrossSigning()).status, "ready");
    }
    await settle(ps, 1);
    for (const p of ps) must(await p.port.setRoomEncryption(ROOM, settings(p.user)));
    return ps;
}

const decryptedAs = (out: DecryptOutcome) => (out.kind === "decrypted" ? out.replayCheck : out.kind);

describe("the replay records", () => {
    test("P2: 2,000 other sessions recorded after a message hide neither it nor its session's next message", async () => {
        const net = new Net();
        const [alice, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        const m1 = await alice.send(ROOM, [ALICE, BOB], "hello 1", "$1");
        await bob.catchUp();
        assert.equal(decryptedAs(await bob.read(ROOM, m1)), "recorded");
        const guard = (bob.port as unknown as { replay: ReplayGuard }).replay;
        for (let i = 0; i < 2_000; i++) await guard.check(ROOM, `flood${i}`, 0, `$f${i}`, 1);
        assert.equal(decryptedAs(await bob.read(ROOM, m1)), "same");
        const m2 = await alice.send(ROOM, [ALICE, BOB], "hello 2", "$2");
        await bob.sync();
        assert.equal(decryptedAs(await bob.read(ROOM, m2)), "recorded");
    });

    test("P6: a member rotating its session every message (2,010 messages) hides nobody else's", async () => {
        const net = new Net();
        const [alice, bob, mallory] = (await users(net, [[ALICE, "A1"], [BOB, "B1"], [MALLORY, "M1"]], (u) => (u === MALLORY ? { ...HYBRID, rotation_period_msgs: 1 } : HYBRID))) as [Party, Party, Party];
        const members = [ALICE, BOB, MALLORY];
        const a1 = await alice.send(ROOM, members, "genuine 1", "$a1");
        await bob.catchUp();
        assert.equal(decryptedAs(await bob.read(ROOM, a1)), "recorded");
        const N = 2_010;
        let batch: Record<string, unknown>[] = [];
        const sessions = new Set<string>();
        for (let i = 0; i < N; i++) {
            batch.push(await mallory.send(ROOM, members, `spam ${i}`, `$m${i}`));
            if (batch.length === 50 || i === N - 1) {
                // Two syncs: a first message from a sender Bob has not fetched keys for is held one sync (README, "Held messages").
                await bob.catchUp();
                for (const e of batch) {
                    const out = await bob.read(ROOM, e);
                    assert.equal(decryptedAs(out), "recorded");
                    if (out.kind === "decrypted") sessions.add(out.sessionId);
                }
                batch = [];
            }
        }
        assert.ok(sessions.size >= N - 1, `Mallory used ${sessions.size} sessions: the flood did not rotate`);
        assert.equal(decryptedAs(await bob.read(ROOM, a1)), "same", "Alice's message, re-rendered after the flood");
        const a2 = await alice.send(ROOM, members, "genuine 2", "$a2");
        await bob.sync();
        assert.equal(decryptedAs(await bob.read(ROOM, a2)), "recorded");
    });

    test("P9: a failing replay-record write hands out nothing (storage-failed); the event reads once storage works", async () => {
        const net = new Net();
        const storage = memoryStorageFactory();
        const alice = party(net, ALICE, "A1");
        const bob = party(net, BOB, "B1", storage);
        for (const p of [alice, bob]) {
            await p.open();
            must(await p.port.bootstrapCrossSigning());
        }
        await settle([alice, bob], 1);
        for (const p of [alice, bob]) must(await p.port.setRoomEncryption(ROOM, HYBRID));
        const e = await alice.send(ROOM, [ALICE, BOB], "x", "$x");
        await bob.catchUp();
        const store = storage.stores.get("(memory)");
        assert.ok(store);
        store.failWrites = 1;
        const failed = await bob.port.decryptRoomEvent({ roomId: ROOM, event: e });
        assert.deepEqual(!failed.ok && failed.error.code, "storage-failed");
        assert.equal(decryptedAs(await bob.read(ROOM, e)), "recorded");
    });
});

describe("syncs", () => {
    test("P3: one at a time; the last sync fed again gets the same result; an older or skipped one is refused", async () => {
        const net = new Net();
        const [alice] = (await users(net, [[ALICE, "A1"]])) as [Party];
        const s = net.sync(ALICE, "A1");
        const [r1, r2] = await Promise.all([alice.port.receiveSync(s), alice.port.receiveSync(s)]);
        assert.deepEqual([r1.ok, !r2.ok && r2.error.code], [true, "sync-in-flight"]);
        const again = must(await alice.port.receiveSync({ ...s }));
        assert.deepEqual([again.fromStore, again.nextBatch], [true, s.nextBatch]);
        const next = net.sync(ALICE, "A1");
        must(await alice.port.receiveSync(next));
        const older = await alice.port.receiveSync({ ...s });
        assert.equal(!older.ok && older.error.code, "sync-out-of-order");
        const skipped = await alice.port.receiveSync({ ...net.sync(ALICE, "A1"), since: "s99", nextBatch: "s100" });
        assert.deepEqual(!skipped.ok && skipped.error.code === "sync-out-of-order" && skipped.error.expectedSince, next.nextBatch);
    });

    test("P10: hostile to-device events wedge nothing", async () => {
        const net = new Net();
        const [alice, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        const hostile: Record<string, unknown>[] = [
            { sender: "not a user", type: "m.room.encrypted", content: { algorithm: "x.olm-mlkem768.v3", sender_key: "x", ciphertext: {} } },
            { sender: "@e:x.test", type: "m.room.encrypted", content: { algorithm: "x.olm-mlkem768.v3", sender_key: "AAAA", ciphertext: { zz: { type: 0, body: "!!!" } } } },
            { sender: "@e:x.test", type: "m.room.encrypted", content: { algorithm: "m.olm.v1.curve25519-aes-sha2", sender_key: "AAAA", ciphertext: { zz: { type: 0, body: "!!!" } } } },
            { sender: "@e:x.test", type: "m.key.verification.request", content: { transaction_id: "t", from_device: "D", methods: ["m.sas.v1"], timestamp: Date.now() } },
            { sender: "bad", type: "m.key.verification.request", content: { transaction_id: 5, from_device: {}, methods: 1 } },
            { sender: "@e:x.test", type: "m.room_key", content: { room_id: ROOM, session_id: "s", session_key: "k", algorithm: HYBRID.algorithm } },
            { sender: "@e:x.test", type: "x.custom", content: { a: 1 } },
        ];
        for (const event of hostile) {
            const out = must(await bob.port.receiveSync({ ...net.sync(BOB, "B1"), toDevice: [event as never] }));
            // A plaintext custom event is the client's; nothing else is handed over as if it were trusted.
            assert.ok(out.toDevice.every((e) => !e.encrypted && e.type === "x.custom"), JSON.stringify(out.toDevice));
            must(await bob.port.receiveSync(net.sync(BOB, "B1")));
        }
        const e = await alice.send(ROOM, [ALICE, BOB], "after the hostile events", "$h");
        await bob.catchUp();
        assert.equal(await bob.body(ROOM, e), "after the hostile events");
    });
});

describe("sending", () => {
    test("P4: two sends to one room at once, and a send racing a sync: all go out and all read", async () => {
        const net = new Net();
        const [alice, bob, carol] = (await users(net, [[ALICE, "A1"], [BOB, "B1"], [CAROL, "C1"]])) as [Party, Party, Party];
        const members = [ALICE, BOB, CAROL];
        const enc = (body: string) => alice.port.encryptRoomEvent({ roomId: ROOM, members, type: "m.room.message", content: { body } });
        const [x, y] = await Promise.all([enc("x"), enc("y")]);
        const [z, s] = await Promise.all([enc("z"), alice.port.receiveSync(net.sync(ALICE, "A1"))]);
        must(s);
        await settle([bob, carol], 2);
        for (const [body, r] of [["x", x], ["y", y], ["z", z]] as const) {
            const content = must(r, `send ${body}`).content;
            const event = roomEvent(ROOM, ALICE, `$${body}`, content);
            assert.equal(await bob.body(ROOM, event), body);
            assert.equal(await carol.body(ROOM, event), body);
        }
    });

    test("P5: a new device not signed by its owner gets no room key, and says it is not trusted", async () => {
        const net = new Net();
        const [alice, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        const m0 = await alice.send(ROOM, [ALICE, BOB], "before", "$0");
        await bob.catchUp();
        assert.equal(await bob.body(ROOM, m0), "before");
        const bob2 = party(net, BOB, "B2");
        await bob2.open();
        await bob2.sync();
        must(await bob2.port.setRoomEncryption(ROOM, HYBRID));
        const m1 = await alice.send(ROOM, [ALICE, BOB], "after B2 appeared", "$1");
        await bob2.catchUp();
        await bob.catchUp();
        assert.equal(await bob.body(ROOM, m1), "after B2 appeared");
        const unread = await bob2.read(ROOM, m1);
        assert.deepEqual([unread.kind, unread.kind === "undecryptable" && unread.reason], ["undecryptable", "missing-key"]);
        assert.equal(must(await bob2.port.crossSigningStatus()).thisDeviceTrusted, false);
        assert.equal(must(await bob2.port.health()).thisDeviceTrusted, false);
        // Alice learns of B2 from a sync's device-list change; the device she then sees is not signed by Bob.
        await alice.catchUp();
        const b2 = must(await alice.port.userDevices(BOB)).find((d) => d.deviceId === "B2");
        assert.ok(b2, "Alice never learned of B2");
        assert.equal(b2.signedByOwner, false);
    });

    test("odd arguments through every method: always a Result, never a throw; the port still works after", async () => {
        const net = new Net();
        const [alice, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        const odd: unknown[] = [undefined, null, 0, Number.NaN, -1, 1e308, "", "x".repeat(2_000_000), {}, [], { toString: 1 }, "@a:b.test", ROOM, true, Symbol.iterator];
        const port = bob.port as unknown as Record<string, (...a: unknown[]) => Promise<{ ok: boolean }>>;
        for (const m of PORT_METHODS) {
            if (m === "close" || m === "recreate" || m === "open" || m === "destroy") continue;
            for (const a of odd) {
                for (const args of [[a], [a, a], [ROOM, a], [a, null]]) {
                    const r = await port[m]?.(...args);
                    assert.equal(typeof r?.ok, "boolean", `${m}(${String(typeof a)}) did not answer a Result`);
                }
            }
        }
        assert.equal(must(await bob.port.health()).moduleStopped, false);
        const big = await bob.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: { body: "y".repeat(2_000_000) } });
        assert.equal(!big.ok && big.error.code, "invalid-argument");
        const array = await bob.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: [1] as unknown as Record<string, unknown> });
        assert.equal(!array.ok && array.error.code, "invalid-argument");
        const later = await alice.send(ROOM, [ALICE, BOB], "still works", "$x2");
        await bob.catchUp();
        assert.equal(await bob.body(ROOM, later), "still works");
    });
});

describe("identity", () => {
    test("resetCrossSigning(): a new identity, uploaded with interactive auth asked for; others see the change with the old key", async () => {
        const net = new Net();
        const [alice, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        const hello = await bob.send(ROOM, [ALICE, BOB], "hello", "$h");
        await alice.catchUp();
        await alice.read(ROOM, hello);
        const before = must(await alice.port.identityState(BOB));
        assert.equal(before.kind, "pinned");
        const own = must(await bob.port.identityState(BOB));
        assert.equal(must(await bob.port.resetCrossSigning()).status, "ready");
        const upload = net.sentBy(BOB, "B1", "signing-keys-upload").at(-1)?.request;
        assert.equal(upload?.kind === "signing-keys-upload" && upload.interactiveAuth, "identity-reset");
        const after = must(await bob.port.identityState(BOB));
        assert.ok(own.kind === "own" && after.kind === "own" && own.masterKey !== after.masterKey, "the identity is new");
        await settle([alice], 2);
        const seen = must(await alice.port.identityState(BOB));
        assert.deepEqual(
            seen.kind === "changed" && [seen.previousMasterKey, seen.masterKey],
            before.kind === "pinned" && after.kind === "own" && [before.masterKey, after.masterKey],
        );
    });
});

describe("QR verification", () => {
    test("a new device verified by QR: the trusted device shows the code, the new one scans it, the trusted one confirms", async () => {
        const net = new Net();
        const [alice1, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        const alice2 = party(net, ALICE, "A2");
        await alice2.open();
        must(await alice2.port.setRoomEncryption(ROOM, HYBRID));
        await settle([alice1, alice2], 2);
        const flow = must(await alice2.port.startVerification(ALICE, null)).flowId;
        await until([alice1], "the request arrives", () => alice1.verificationEvents().some((s) => s.flowId === flow));
        must(await alice1.port.acceptVerification(flow));
        await until([alice2], "ready", async () => must(await alice2.port.verification(flow)).phase === "ready");
        const shown = must(await alice1.port.showQrCode(flow));
        assert.equal(shown.phase, "qr-shown");
        assert.ok(shown.qrCode && /^[A-Za-z0-9_-]+$/.test(shown.qrCode), "the code's bytes, as base64url");
        const scanned = must(await alice2.port.scanQrCode(flow, shown.qrCode as string));
        assert.equal(scanned.phase, "qr-reciprocated");
        await until([alice1], "the other device says it scanned", async () => must(await alice1.port.verification(flow)).phase === "qr-scanned-by-other");
        must(await alice1.port.confirmQrScanned(flow));
        await until([alice1, alice2], "done on both", async () => must(await alice1.port.verification(flow)).phase === "done" && must(await alice2.port.verification(flow)).phase === "done");
        await until([alice1, alice2], "the new device is trusted", async () => must(await alice2.port.crossSigningStatus()).status === "ready");
        assert.equal(must(await alice2.port.crossSigningStatus()).thisDeviceTrusted, true);
        // And it reads what Bob sends from here on.
        await settle([bob], 1);
        const event = await bob.send(ROOM, [ALICE, BOB], "to both", "$both");
        await settle([alice1, alice2], 2);
        assert.equal(await alice2.body(ROOM, event), "to both");
    });

    test("a code that is not one is invalid-argument; a scan of garbage is refused without stopping anything", async () => {
        const net = new Net();
        const [alice1] = (await users(net, [[ALICE, "A1"]])) as [Party];
        const alice2 = party(net, ALICE, "A2");
        await alice2.open();
        await settle([alice1, alice2], 2);
        const flow = must(await alice2.port.startVerification(ALICE, null)).flowId;
        await until([alice1], "the request arrives", () => alice1.verificationEvents().some((s) => s.flowId === flow));
        must(await alice1.port.acceptVerification(flow));
        await until([alice2], "ready", async () => must(await alice2.port.verification(flow)).phase === "ready");
        const notBase64 = await alice2.port.scanQrCode(flow, "not base64!");
        assert.equal(!notBase64.ok && notBase64.error.code, "invalid-argument");
        const garbage = await alice2.port.scanQrCode(flow, "AAAAAAAAAAAAAAAA");
        assert.equal(garbage.ok, false);
        assert.equal(must(await alice2.port.health()).moduleStopped, false);
    });
});


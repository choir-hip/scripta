// The reviewers' probes, kept as tests against the real binding: each was a
// way to break the first version, and each asserts the behaviour that
// replaced it (README, "The replay records", "Large syncs", "Timeouts").

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { CoreError, type CoreSyncInput, type CryptoCore } from "../src/core.ts";
import { CryptoDriver, type DriverLimits } from "../src/driver.ts";
import { PORT_METHODS, type DecryptOutcome, type RoomEncryptionContent, type SyncInput, type SyncOutput } from "../src/port.ts";
import type { ReplayGuard } from "../src/replay.ts";
import { memoryStorageFactory } from "../src/storage.ts";
import type { HybridBinding } from "../src/wasm/binding.ts";
import { WasmCore } from "../src/wasm/core.ts";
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

    // Each message is a new session shared over Olm to two users: about 4 ms each on an idle M1, 20-43 s for 2,010
    // on a loaded machine. The bound itself (2,000 other sessions evict nothing) is pinned where the records are
    // kept, rules.test.ts "the replay records: a flood of other sessions…"; here 300 end to end, or
    // CHAT_CRYPTO_P6_MESSAGES=2010 for the original probe.
    const P6_MESSAGES = Number(process.env.CHAT_CRYPTO_P6_MESSAGES ?? 300);
    test(`P6: a member rotating its session every message (${P6_MESSAGES} messages) hides nobody else's`, async () => {
        const net = new Net();
        const [alice, bob, mallory] = (await users(net, [[ALICE, "A1"], [BOB, "B1"], [MALLORY, "M1"]], (u) => (u === MALLORY ? { ...HYBRID, rotation_period_msgs: 1 } : HYBRID))) as [Party, Party, Party];
        const members = [ALICE, BOB, MALLORY];
        const a1 = await alice.send(ROOM, members, "genuine 1", "$a1");
        await bob.catchUp();
        assert.equal(decryptedAs(await bob.read(ROOM, a1)), "recorded");
        const N = P6_MESSAGES;
        let batch: Record<string, unknown>[] = [];
        const sessions = new Set<string>();
        for (let i = 0; i < N; i++) {
            batch.push(await mallory.send(ROOM, members, `spam ${i}`, `$m${i}`));
            if (batch.length === 50 || i === N - 1) {
                // Two syncs: a first message from a sender Bob has not fetched keys for is held one sync (README, "Held first messages").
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

    test("the other direction: the new device shows the code, the trusted device scans it, the new one confirms", async () => {
        const net = new Net();
        const [alice1, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        const alice2 = party(net, ALICE, "A2");
        await alice2.open();
        must(await alice2.port.setRoomEncryption(ROOM, HYBRID));
        await settle([alice1, alice2], 2);
        assert.equal(must(await alice2.port.crossSigningStatus()).thisDeviceTrusted, false, "the new device starts untrusted");
        const flow = must(await alice2.port.startVerification(ALICE, null)).flowId;
        await until([alice1], "the request arrives", () => alice1.verificationEvents().some((s) => s.flowId === flow));
        must(await alice1.port.acceptVerification(flow));
        await until([alice2], "ready", async () => must(await alice2.port.verification(flow)).phase === "ready");
        const shown = must(await alice2.port.showQrCode(flow));
        assert.equal(shown.phase, "qr-shown");
        assert.ok(shown.qrCode && /^[A-Za-z0-9_-]+$/.test(shown.qrCode), "the code's bytes, as base64url");
        const scanned = must(await alice1.port.scanQrCode(flow, shown.qrCode as string));
        assert.equal(scanned.phase, "qr-reciprocated");
        await until([alice2], "the trusted device says it scanned", async () => must(await alice2.port.verification(flow)).phase === "qr-scanned-by-other");
        must(await alice2.port.confirmQrScanned(flow));
        await until([alice1, alice2], "done on both", async () => must(await alice1.port.verification(flow)).phase === "done" && must(await alice2.port.verification(flow)).phase === "done");
        await until([alice1, alice2], "the new device is trusted", async () => must(await alice2.port.crossSigningStatus()).status === "ready");
        assert.equal(must(await alice2.port.crossSigningStatus()).thisDeviceTrusted, true);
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

// P11 (seat A): a to-device batch larger than one call of the machine can take stopped the sync for good
// (sync-failed forever; a reset and a restart did not help). The driver feeds it in slices.
describe("large to-device batches never stop the sync (P11)", () => {
    const junk = (pad: number) => ({
        sender: MALLORY,
        type: "m.room.encrypted",
        content: { algorithm: "m.olm.v1.curve25519-aes-sha2", sender_key: "bm90IGEga2V5", ciphertext: { junk: { type: 0, body: "A".repeat(pad) } } },
    });

    test("19 events of 900 KB (17 MiB) from another user: the sync goes through, and the next message still reads", async () => {
        const net = new Net();
        const [alice, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        for (let i = 0; i < 19; i++) net.hs.deliver(BOB, "B1", junk(900_000));
        const out = await bob.sync();
        assert.deepEqual(out.droppedToDevice, { tooLarge: 0, malformed: 0, refused: 0, trapped: 0, details: [] });
        const m = await alice.send(ROOM, [ALICE, BOB], "after the flood", "$after");
        await bob.catchUp(); // a first message from Alice is held one sync (README, "Held first messages")
        assert.equal(await bob.body(ROOM, m), "after the flood");
    });

    test("12,000 to-device events in one sync: all handed out, in order", async () => {
        const net = new Net();
        const [bob] = (await users(net, [[BOB, "B1"]])) as [Party];
        for (let i = 0; i < 12_000; i++) net.hs.deliver(BOB, "B1", { sender: MALLORY, type: "org.example.flood", content: { n: i } });
        const out = await bob.sync();
        assert.equal(out.toDevice.length, 12_000);
        assert.deepEqual(
            out.toDevice.slice(0, 3).map((e) => e.content.n),
            [0, 1, 2],
        );
        await bob.sync();
    });

    test("one event of 20 MiB: dropped and counted, the rest of the sync processed", async () => {
        const net = new Net();
        const [bob] = (await users(net, [[BOB, "B1"]])) as [Party];
        net.hs.deliver(BOB, "B1", junk(20 * 1_048_576));
        net.hs.deliver(BOB, "B1", { sender: MALLORY, type: "org.example.after", content: { ok: true } });
        const out = await bob.sync();
        assert.equal(out.droppedToDevice.tooLarge, 1);
        assert.deepEqual(
            out.toDevice.map((e) => e.type),
            ["org.example.after"],
        );
        await bob.sync();
    });
});

// Seat A, round 3: a stop of the module during a sync's feed, a re-fetch for the same `since`, and a
// to-device event that stops the module, on the real binding. Node has no IndexedDB, so `recreate()`
// comes back on the same machine (a switch in front of one real WasmCore), as a worker on the same
// store would.
describe("the sync feed across stops and re-fetches, on the real binding (round 3)", () => {
    /** "stop": a trap in this sync call (the core attributes it); "kill": a stop from elsewhere (another call, a timeout, a reload). */
    type Verdict = "stop" | "kill" | "refuse" | null;
    async function switchedBob(net: Net, limits: Partial<DriverLimits>) {
        let real: CryptoCore | null = null;
        const ctl = { before: null as ((input: CoreSyncInput) => Verdict) | null, after: null as ((input: CoreSyncInput) => Verdict) | null, fed: 0 };
        const core = async (p: Parameters<typeof WasmCore.open>[1]): Promise<CryptoCore> => {
            real ??= await WasmCore.open(b, p);
            const target = real;
            let stopped = false;
            let inSync = false;
            return new Proxy(target, {
                get(t, name, receiver) {
                    if (name === "healthy") return () => !stopped && t.healthy();
                    if (name === "stoppedIn") return () => (stopped && inSync ? "receiveSyncChanges" : null);
                    if (name === "close") return async () => undefined;
                    if (name === "receiveSyncChanges") {
                        return async (input: CoreSyncInput) => {
                            if (stopped) throw new CoreError("module-stopped", "stopped (probe)");
                            ctl.fed += input.toDevice.length;
                            const pre = ctl.before?.(input) ?? null;
                            if (pre === "stop" || pre === "kill") {
                                stopped = true;
                                inSync = pre === "stop";
                                throw new CoreError("module-stopped", pre === "stop" ? "a trap (probe)" : "stopped elsewhere (probe)");
                            }
                            if (pre === "refuse") throw new CoreError("failed", "refused (probe)");
                            const out = await t.receiveSyncChanges(input);
                            const post = ctl.after?.(input) ?? null;
                            if (post === "stop" || post === "kill") {
                                stopped = true;
                                inSync = post === "stop";
                                throw new CoreError("module-stopped", "a trap after the machine's write (probe)");
                            }
                            return out;
                        };
                    }
                    const value = Reflect.get(t, name, receiver) as unknown;
                    return typeof value === "function" ? value.bind(t) : value;
                },
            });
        };
        const port = new CryptoDriver({ core, transport: net.transport(BOB, "B1"), storage: memoryStorageFactory(), recreateAfterStop: true, limits });
        return { bob: new Party(net, BOB, "B1", port), port, ctl };
    }

    /** Alice and a switched Bob in `rooms` hybrid rooms; Alice sends one message in each (a room key to Bob each). */
    async function roomKeysFor(limits: Partial<DriverLimits>, rooms: number, warm = false) {
        const net = new Net();
        const alice = party(net, ALICE, "A1");
        const { bob, port, ctl } = await switchedBob(net, limits);
        for (const p of [alice, bob]) {
            await p.open();
            assert.equal(must(await p.port.bootstrapCrossSigning()).status, "ready");
        }
        await settle([alice, bob], 2);
        if (warm) {
            // A first message from Alice, read: her keys are fetched, and nothing of hers is held from here on.
            for (const p of [alice, bob]) must(await p.port.setRoomEncryption(ROOM, HYBRID));
            const hello = await alice.send(ROOM, [ALICE, BOB], "hello", "$hello");
            await bob.catchUp();
            assert.equal(await bob.body(ROOM, hello), "hello");
        }
        const names = Array.from({ length: rooms }, (_, i) => `!r${i}:a.test`);
        const messages: Record<string, unknown>[] = [];
        for (const [i, room] of names.entries()) {
            for (const p of [alice, bob]) must(await p.port.setRoomEncryption(room, HYBRID));
            messages.push(await alice.send(room, [ALICE, BOB], `message ${i}`, `$m${i}`));
        }
        return { net, alice, bob, port, ctl, names, messages };
    }

    const encrypted = (input: CoreSyncInput) => input.toDevice.some((e) => (e as { type?: string }).type === "m.room.encrypted");
    const filler = (n: number | string) => ({ sender: MALLORY, type: "org.example.filler", content: { n } });
    /** The next sync after `prev` (the machine releases the room keys it held for a sender new to it at a later sync). */
    const next = (net: Net, prev: SyncInput): SyncInput => ({ ...net.sync(BOB, "B1"), since: prev.nextBatch, nextBatch: `${prev.nextBatch}+` });
    /** Each room key's arrival, by room. */
    const arrivals = (outs: SyncOutput[]) => outs.flatMap((o) => o.roomKeys.map((k) => k.roomId)).sort();
    const summary = (out: SyncOutput) => ({
        roomKeys: out.roomKeys.length,
        undecryptable: out.undecryptableToDevice,
        possiblyProcessed: out.possiblyProcessedToDevice,
        dropped: out.droppedToDevice,
        fillers: out.toDevice.length,
    });

    test("a stop after the machine stored a slice, then a re-fetch: the slice's events are counted as possibly processed, and every message still reads", async (t) => {
        const { net, bob, port, ctl, names, messages } = await roomKeysFor({ sliceEvents: 4 }, 6);
        const input = net.sync(BOB, "B1");
        const keys = input.toDevice.filter((e) => e.type === "m.room.encrypted").length;
        let once = true;
        ctl.after = (i) => (once && encrypted(i) ? ((once = false), "stop") : null);
        const first = await port.receiveSync(input);
        assert.equal(!first.ok && first.error.code, "module-stopped");
        must(await port.recreate());
        const refetch: SyncInput = { ...input, nextBatch: `${input.nextBatch}-refetched`, toDevice: [...input.toDevice, filler(1)] };
        const out = must(await port.receiveSync(refetch));
        const after = must(await port.receiveSync(next(net, refetch)));
        t.diagnostic(JSON.stringify({ roomKeysSent: keys, refetch: summary(out), nextSync: summary(after), fed: ctl.fed }));
        assert.equal(keys, 6);
        assert.equal(out.possiblyProcessedToDevice, 4, "the first slice (4 room keys) was stored by the machine unreported: fed again, it comes back undecryptable");
        assert.equal(out.undecryptableToDevice, 0, "and is not counted as undecryptable");
        // Here the machine had held those four (their sender new to it) and releases them itself: no arrival is lost or repeated.
        assert.deepEqual(arrivals([out, after]), [...names].sort(), "each room key's arrival reported exactly once");
        for (const [i, room] of names.entries()) assert.equal(await bob.body(room, messages[i] as Record<string, unknown>), `message ${i}`, "the room keys are in the machine: every message reads");
    });

    test("the same stop with nothing held: four arrival notices are lost and counted as possibly processed; the messages still read", async (t) => {
        const { net, bob, port, ctl, names, messages } = await roomKeysFor({ sliceEvents: 4 }, 6, true);
        const input = net.sync(BOB, "B1");
        let once = true;
        ctl.after = (i) => (once && encrypted(i) ? ((once = false), "stop") : null);
        const first = await port.receiveSync(input);
        assert.equal(!first.ok && first.error.code, "module-stopped");
        must(await port.recreate());
        const out = must(await port.receiveSync(input));
        const after = must(await port.receiveSync(next(net, input)));
        t.diagnostic(JSON.stringify({ sync: summary(out), nextSync: summary(after), fed: ctl.fed }));
        assert.deepEqual([out.possiblyProcessedToDevice, out.undecryptableToDevice], [4, 0]);
        assert.equal(arrivals([out, after]).length, 2, "the four arrivals the machine stored unreported are lost to the client (the window README, \"Large syncs\", states)");
        for (const [i, room] of names.entries()) assert.equal(await bob.body(room, messages[i] as Record<string, unknown>), `message ${i}`, "the room keys are in the machine: every message reads");
    });

    // Seat A, round 4: a sync of one event, stopped twice by something else, dropped the event as trapped.
    test("one room key alone in a sync, two stops from elsewhere (not its own trap): fed again and delivered", async (t) => {
        const { net, bob, port, ctl, names, messages } = await roomKeysFor({}, 1, true);
        const input = net.sync(BOB, "B1");
        let kills = 2;
        ctl.before = (i) => (encrypted(i) && kills > 0 ? (kills--, "kill") : null);
        const codes: string[] = [];
        let out: SyncOutput | null = null;
        for (let i = 0; i < 6 && !out; i++) {
            const r = await port.receiveSync(input);
            codes.push(r.ok ? "ok" : r.error.code);
            if (r.ok) out = r.value;
            else must(await port.recreate());
        }
        const done = out as SyncOutput;
        const after = must(await port.receiveSync(next(net, input)));
        t.diagnostic(JSON.stringify({ codes, sync: summary(done), nextSync: summary(after), fed: ctl.fed }));
        assert.deepEqual(codes, ["module-stopped", "module-stopped", "ok"]);
        assert.equal(done.droppedToDevice.trapped, 0, "not dropped");
        assert.deepEqual(arrivals([done, after]), [...names].sort(), "the key's arrival is reported");
        assert.equal(await bob.body(names[0] as string, messages[0] as Record<string, unknown>), "message 0", "and the message reads");
    });

    // Seat A, round 4: a re-fetch without the events in flight at a stop lost their arrival notices uncounted.
    test("a stop after the machine stored four room keys, then a re-fetch without them: the four are counted as possibly processed", async (t) => {
        const { net, bob, port, ctl, names, messages } = await roomKeysFor({ sliceEvents: 4 }, 6, true);
        const input = net.sync(BOB, "B1");
        let once = true;
        let inFlight: SyncInput["toDevice"] = [];
        ctl.after = (i) => (once && encrypted(i) ? ((once = false), (inFlight = i.toDevice as SyncInput["toDevice"]), "stop") : null);
        const first = await port.receiveSync(input);
        assert.equal(!first.ok && first.error.code, "module-stopped");
        must(await port.recreate());
        const left = new Set(inFlight.map((e) => JSON.stringify(e)));
        const refetch: SyncInput = { ...input, nextBatch: `${input.nextBatch}-refetched`, toDevice: input.toDevice.filter((e) => !left.has(JSON.stringify(e))) };
        const out = must(await port.receiveSync(refetch));
        const after = must(await port.receiveSync(next(net, refetch)));
        t.diagnostic(JSON.stringify({ inFlight: inFlight.length, refetchCarries: refetch.toDevice.length, refetch: summary(out), nextSync: summary(after), fed: ctl.fed }));
        assert.equal(inFlight.length, 4);
        assert.deepEqual([out.possiblyProcessedToDevice, out.undecryptableToDevice], [4, 0], "the four left out are counted");
        assert.equal(arrivals([out, after]).length, 2, "two arrivals reported; the other four are the counted ones");
        for (const [i, room] of names.entries()) assert.equal(await bob.body(room, messages[i] as Record<string, unknown>), `message ${i}`, "every message reads");
    });

    test("a re-fetch with another nextBatch and more events after a refusal: what was fed is skipped, each room key reported once", async (t) => {
        const { net, bob, port, ctl, names, messages } = await roomKeysFor({ sliceEvents: 4 }, 6);
        const input = net.sync(BOB, "B1");
        const withFillers: SyncInput = { ...input, toDevice: [...input.toDevice, ...[0, 1, 2, 3, 4, 5].map(filler)] };
        let once = true;
        ctl.before = (i) => (once && i.toDevice.some((e) => (e as { content?: { n?: number } }).content?.n === 0) ? ((once = false), "refuse") : null);
        const first = await port.receiveSync(withFillers);
        assert.equal(!first.ok && first.error.code, "sync-failed");
        const refetch: SyncInput = { ...withFillers, nextBatch: `${input.nextBatch}-refetched`, toDevice: [...withFillers.toDevice, filler(6), filler(7)] };
        const out = must(await port.receiveSync(refetch));
        const after = must(await port.receiveSync(next(net, refetch)));
        t.diagnostic(JSON.stringify({ refetch: summary(out), nextSync: summary(after), fed: ctl.fed }));
        assert.deepEqual([out.undecryptableToDevice + after.undecryptableToDevice, out.possiblyProcessedToDevice + after.possiblyProcessedToDevice, out.toDevice.length], [0, 0, 8]);
        assert.deepEqual(arrivals([out, after]), [...names].sort(), "each room key's arrival reported exactly once");
        assert.equal(ctl.fed, 4 + 4 + 4 + 4 + 2, "the first slice was fed once; the refused one twice");
        for (const [i, room] of names.entries()) assert.equal(await bob.body(room, messages[i] as Record<string, unknown>), `message ${i}`);
    });

    test("a to-device event that stops the module every time: dropped as trapped after four stops; the room keys around it are kept", async (t) => {
        const { net, bob, port, ctl, names, messages } = await roomKeysFor({ sliceEvents: 8 }, 6);
        const input = net.sync(BOB, "B1");
        const [k0, k1, k2, ...rest] = input.toDevice;
        const poisoned: SyncInput = { ...input, toDevice: [k0, k1, k2, filler("poison"), ...rest] as SyncInput["toDevice"] };
        ctl.before = (i) => (i.toDevice.some((e) => (e as { content?: { n?: unknown } }).content?.n === "poison") ? "stop" : null);
        const codes: string[] = [];
        let out: SyncOutput | null = null;
        for (let i = 0; i < 10 && !out; i++) {
            const r = await port.receiveSync(poisoned);
            codes.push(r.ok ? "ok" : r.error.code);
            if (r.ok) out = r.value;
            else if (r.error.code === "module-stopped") must(await port.recreate());
        }
        t.diagnostic(JSON.stringify({ codes, ...(out ? summary(out) : {}), fed: ctl.fed }));
        assert.deepEqual(codes, ["module-stopped", "module-stopped", "module-stopped", "module-stopped", "ok"]);
        const done = out as SyncOutput;
        const after = must(await port.receiveSync(next(net, poisoned)));
        assert.deepEqual(arrivals([done, after]), [...names].sort(), "each room key's arrival reported exactly once");
        assert.deepEqual([done.undecryptableToDevice, done.possiblyProcessedToDevice, done.droppedToDevice.trapped], [0, 0, 1]);
        assert.deepEqual(done.droppedToDevice.details, [{ sender: MALLORY, type: "org.example.filler", reason: "trapped" }]);
        for (const [i, room] of names.entries()) assert.equal(await bob.body(room, messages[i] as Record<string, unknown>), `message ${i}`);
    });
});

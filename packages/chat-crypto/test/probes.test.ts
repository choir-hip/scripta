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
import { deferred } from "./support/scripted-core.ts";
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

describe("a first identity the server has not accepted (its upload failed), on the real binding", () => {
    /** Alice and Bob ready; Carol's first device C1 has pinned them and synced, and its first identity upload failed. */
    async function carolUnaccepted(delivered = false) {
        const net = new Net();
        const [alice, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        const c1 = party(net, CAROL, "C1");
        await c1.open();
        must(await c1.port.setRoomEncryption(ROOM, HYBRID));
        await settle([alice, bob, c1], 2);
        // C1 tracks Alice and Bob (a share it tries before its identity exists queries them; it cannot send yet),
        // and they track Carol, so each side knows the other before C1's identity is made.
        const early = await c1.port.prepareRoom(ROOM, [ALICE, BOB, CAROL]);
        assert.equal(!early.ok && early.error.code, "own-identity-not-ready");
        for (const p of [alice, bob]) must(await p.port.prepareRoom(ROOM, [ALICE, BOB, CAROL]));
        await settle([alice, bob, c1], 2);
        const before = {
            alice: must(await c1.port.identityState(ALICE)),
            bob: must(await c1.port.identityState(BOB)),
        };
        net.fail({ match: (r, user) => r.kind === "signing-keys-upload" && user === CAROL, times: 1, retryable: true, afterDelivery: delivered });
        const first = await c1.port.bootstrapCrossSigning();
        assert.equal(!first.ok && first.error.code, "transport-failed");
        const state = must(await c1.port.crossSigningStatus());
        assert.deepEqual([state.status, state.heldIdentity, state.hasMaster, state.ownIdentityVerified, state.thisDeviceTrusted], ["needs-bootstrap", "unaccepted", true, false, false]);
        if (delivered) assert.notEqual(net.hs.state.master[CAROL], undefined, "delivered: the server holds Carol's identity; only the answer was lost");
        else assert.equal(net.hs.state.master[CAROL], undefined, "the server holds no identity for Carol");
        return { net, alice, bob, c1, before, from: net.sent.length };
    }
    /** The master key of each identity upload Carol tried, in order (failed ones too). */
    const carolsMasters = (net: Net) => net.sent.filter((s) => s.user === CAROL && s.request.kind === "signing-keys-upload").map((s) => JSON.stringify((JSON.parse(s.request.body) as { master_key: unknown }).master_key));
    const carolsRequests = (net: Net, from: number) => net.sent.slice(from).filter((s) => s.user === CAROL).map((s) => (s.request.kind === "to-device" ? `to-device:${s.request.eventType}` : s.request.kind));

    test("(a) receiving: contacts share no room key with C1 while unaccepted (as with any device no identity has signed); once accepted, new messages read and earlier ones stay unreadable", async (t) => {
        const { net, alice, bob, c1 } = await carolUnaccepted();
        const c2 = party(net, CAROL, "C2");
        await c2.open();
        must(await c2.port.setRoomEncryption(ROOM, HYBRID));
        await settle([alice, bob, c1, c2], 2);
        const fromAlice = await alice.send(ROOM, [ALICE, BOB, CAROL], "from Alice", "$a-1");
        const fromBob = await bob.send(ROOM, [ALICE, BOB, CAROL], "from Bob", "$b-1");
        const outs: SyncOutput[] = [];
        for (let i = 0; i < 3; i++) outs.push(await c1.sync());
        const unaccepted = {
            alice: decryptedAs(await c1.read(ROOM, fromAlice)),
            bob: decryptedAs(await c1.read(ROOM, fromBob)),
            roomKeys: outs.reduce((n, o) => n + o.roomKeys.length, 0),
            undecryptable: outs.reduce((n, o) => n + o.undecryptableToDevice, 0),
            dropped: outs.reduce((n, o) => n + o.droppedToDevice.refused + o.droppedToDevice.trapped, 0),
        };
        // C2 has no identity either: it cannot send at all.
        const c2Send = await c2.port.encryptRoomEvent({ roomId: ROOM, members: [CAROL], type: "m.room.message", content: { msgtype: "m.text", body: "x" } });
        // The control: Carol's device with no identity made at all (no bootstrap tried) is treated the same.
        const d1 = party(net, CAROL, "C3");
        await d1.open();
        must(await d1.port.setRoomEncryption(ROOM, HYBRID));
        await settle([alice, d1], 2);
        const toNoIdentity = await alice.send(ROOM, [ALICE, CAROL], "to a device with no identity", "$a-2");
        await d1.catchUp();
        const control = decryptedAs(await d1.read(ROOM, toNoIdentity));
        // Accepted: messages after read; the ones before stay unreadable to C1.
        must(await c1.port.bootstrapCrossSigning());
        await settle([alice, bob, c1], 2);
        const after = await alice.send(ROOM, [ALICE, BOB, CAROL], "after acceptance", "$a-3");
        await c1.catchUp();
        const accepted = { after: decryptedAs(await c1.read(ROOM, after)), before: decryptedAs(await c1.read(ROOM, fromAlice)) };
        t.diagnostic(JSON.stringify({ c1WhileUnaccepted: unaccepted, c2Send: c2Send.ok ? "ok" : c2Send.error, controlNoIdentity: control, c1Accepted: accepted }));
        assert.deepEqual(unaccepted, { alice: "undecryptable", bob: "undecryptable", roomKeys: 0, undecryptable: 0, dropped: 0 }, "no room key was sent to C1 (none received and dropped)");
        assert.equal(control, "undecryptable", "the same for a device whose owner never made an identity");
        assert.equal(!c2Send.ok && c2Send.error.code, "own-identity-not-ready");
        assert.deepEqual(accepted, { after: "recorded", before: "undecryptable" });
    });

    test("(b) nobody's identity changes because of ours: no identity-changed event, on either side", async (t) => {
        const { alice, bob, c1, before } = await carolUnaccepted();
        await settle([alice, bob, c1], 3);
        const after = { alice: must(await c1.port.identityState(ALICE)), bob: must(await c1.port.identityState(BOB)) };
        const changes = [...alice.events, ...bob.events, ...c1.events].filter((e) => e.type === "identity-changed");
        t.diagnostic(JSON.stringify({ before, after, changes }));
        assert.deepEqual(after, before, "C1's view of its contacts is unchanged");
        assert.deepEqual([after.alice.kind, after.bob.kind], ["pinned", "pinned"]);
        assert.deepEqual(changes, []);
    });

    test("(c) what others see meanwhile: no identity for Carol, and C1 a device its owner has not signed (no room key is shared to it by policy)", async (t) => {
        const { alice, bob, c1 } = await carolUnaccepted();
        must(await alice.port.prepareRoom(ROOM, [ALICE, CAROL]));
        await settle([alice, bob, c1], 2);
        const carol = must(await alice.port.identityState(CAROL));
        const devices = must(await alice.port.userDevices(CAROL));
        t.diagnostic(JSON.stringify({ aliceSeesCarol: carol, aliceSeesDevices: devices }));
        assert.equal(carol.kind, "unknown", "no identity of Carol's is known to others");
        assert.deepEqual(
            devices.map((d) => [d.deviceId, d.signedByOwner]),
            [["C1", false]],
        );
    });

    test("(d) the bootstrap again: the same keys, everything reads ready, and nothing signed while unaccepted went out", async (t) => {
        const { net, alice, bob, c1, from } = await carolUnaccepted();
        const tried = carolsMasters(net);
        await settle([alice, bob, c1], 2);
        const flow = await c1.port.startVerification(ALICE, "A1");
        assert.equal(!flow.ok && flow.error.code, "own-identity-not-ready", "a verification is refused while unaccepted");
        const whileUnaccepted = carolsRequests(net, from);
        assert.ok(!whileUnaccepted.includes("signature-upload") && !whileUnaccepted.includes("signing-keys-upload"), `nothing signed went out: ${whileUnaccepted.join(", ")}`);
        const ready = must(await c1.port.bootstrapCrossSigning());
        assert.deepEqual(carolsMasters(net), [...tried, ...tried], "the same identity as the failed upload, sent once more");
        await settle([alice, bob, c1], 2);
        const state = must(await c1.port.crossSigningStatus());
        const seen = must(await alice.port.identityState(CAROL));
        const device = must(await alice.port.userDevices(CAROL)).find((d) => d.deviceId === "C1");
        const signatureUploads = net.sent.filter((s) => s.user === CAROL && s.request.kind === "signature-upload" && s.ok).length;
        t.diagnostic(JSON.stringify({ whileUnaccepted, ready: state, aliceSeesCarol: seen, signatureUploads }));
        assert.deepEqual([ready.status, state.status, state.heldIdentity, state.thisDeviceTrusted], ["ready", "ready", "accepted", true]);
        assert.equal(seen.kind, "pinned");
        assert.equal(device?.signedByOwner, true);
        assert.equal(signatureUploads, 1, "one signature upload in all: this device's, after the identity was accepted");
        const msg = await c1.send(ROOM, [ALICE, CAROL], "from Carol", "$c-1");
        await alice.catchUp();
        assert.equal(await alice.body(ROOM, msg), "from Carol");
    });

    test("(h) C2's identity appears while C1's bootstrap reads its own keys (a stale answer: C1 still holds its keys at the upload step): C1 reads the server again and uploads nothing over C2's", async (t) => {
        const { net, c1 } = await carolUnaccepted();
        let release: (() => void) | null = null;
        let reached!: () => void;
        const atRead = new Promise<void>((resolve) => (reached = resolve));
        // C1's first own-keys answer is computed now (no identity on the server) and returned after C2's bootstrap.
        net.answerGate = async (r, user, device) => {
            if (release !== null || user !== CAROL || device !== "C1" || r.kind !== "keys-query") return;
            await new Promise<void>((resolve) => {
                release = resolve;
                reached();
            });
        };
        const booting = c1.port.bootstrapCrossSigning();
        await atRead;
        net.answerGate = null;
        const c2 = party(net, CAROL, "C2");
        await c2.open();
        assert.equal(must(await c2.port.bootstrapCrossSigning()).status, "ready");
        const c2s = JSON.stringify(net.hs.state.master[CAROL]);
        const uploads = net.identityUploads.length;
        (release as unknown as () => void)();
        const boot = await booting;
        const state = must(await c1.port.crossSigningStatus());
        t.diagnostic(JSON.stringify({ bootstrap: boot.ok ? boot.value.status : boot.error.code, state: `${state.status}/${state.heldIdentity}/hasMaster:${state.hasMaster}`, uploadsAfterC2: net.identityUploads.length - uploads }));
        assert.equal(!boot.ok && boot.error.code, "identity-exists");
        assert.equal(net.identityUploads.length, uploads, "C1 uploaded nothing over C2's identity");
        assert.equal(JSON.stringify(net.hs.state.master[CAROL]), c2s, "the server still holds C2's identity");
        assert.notEqual(state.heldIdentity, "accepted");
        assert.deepEqual([state.status, state.heldIdentity, state.hasMaster], ["verify-this-device", "none", false], "C1 moved to C2's identity, holding none of its keys");
    });

    test("(i) C2's identity appears after C1's bootstrap read the server and before its upload: the homeserver demands interactive auth, the transport reports it as a failure, nothing is replaced", async (t) => {
        const { net, c1 } = await carolUnaccepted();
        const c2 = party(net, CAROL, "C2");
        await c2.open();
        let c1Queries = 0;
        let c2Status: string | null = null;
        // C1's bootstrap: its first own-keys query is given to the machine, its second is the read of the
        // server. That read's answer is computed (no identity), then C2 bootstraps before C1 sees it.
        net.answerGate = async (r, user, device) => {
            if (user !== CAROL || device !== "C1" || r.kind !== "keys-query" || ++c1Queries !== 2) return;
            c2Status = must(await c2.port.bootstrapCrossSigning()).status;
        };
        const boot = await c1.port.bootstrapCrossSigning();
        net.answerGate = null;
        const c2s = JSON.stringify(net.hs.state.master[CAROL]);
        const refused = net.sent.filter((s) => s.user === CAROL && s.device === "C1" && s.request.kind === "signing-keys-upload").map((s) => s.ok);
        const before = must(await c1.port.crossSigningStatus());
        await c1.catchUp();
        const after = must(await c1.port.crossSigningStatus());
        t.diagnostic(JSON.stringify({ c2Status, bootstrap: boot.ok ? boot.value.status : `${boot.error.code}/${(boot.error as { request?: string }).request}`, c1Uploads: refused, before: `${before.status}/${before.heldIdentity}`, afterSync: `${after.status}/${after.heldIdentity}` }));
        assert.equal(c2Status, "ready");
        assert.deepEqual([!boot.ok && boot.error.code, !boot.ok && (boot.error as { request?: string }).request], ["transport-failed", "signing-keys-upload"]);
        assert.equal((boot as { error: { retryable: boolean } }).error.retryable, false, "the 401 is not retryable");
        assert.equal(refused.at(-1), false, "the replacing upload was refused");
        assert.equal(JSON.stringify(net.hs.state.master[CAROL]), c2s, "the server still holds C2's identity");
        assert.equal(before.heldIdentity, "unaccepted", "never accepted");
        assert.deepEqual([after.status, after.heldIdentity], ["verify-this-device", "none"], "the next sync's check moves C1 to C2's identity");
    });

    test("(j) a bootstrap held at its identity upload, then close() and open() on the same port: the open answers without the old request; the old bootstrap answers not-open and its late answer changes nothing", async (t) => {
        const { net, c1 } = await carolUnaccepted();
        const held = deferred();
        let reached!: () => void;
        const atUpload = new Promise<void>((resolve) => (reached = resolve));
        net.gate = async (r, user, device) => {
            if (user !== CAROL || device !== "C1" || r.kind !== "signing-keys-upload") return;
            reached();
            await held.promise;
        };
        const boot = c1.port.bootstrapCrossSigning();
        await atUpload;
        must(await c1.port.close());
        let opened = false;
        const reopening = c1.open().then(() => (opened = true));
        for (let i = 0; i < 2000 && !opened; i++) await new Promise((resolve) => setImmediate(resolve));
        const openedWhileHeld = opened;
        held.resolve();
        net.gate = null;
        await reopening;
        const old = await boot;
        const state = must(await c1.port.crossSigningStatus());
        t.diagnostic(JSON.stringify({ openedWhileHeld, oldBootstrap: old.ok ? old.value.status : old.error.code, after: `${state.status}/${state.heldIdentity}` }));
        assert.equal(openedWhileHeld, true, "the open did not wait for the old session's request");
        assert.equal(!old.ok && old.error.code, "not-open");
        assert.deepEqual([state.status, state.heldIdentity], ["needs-bootstrap", "none"], "a new store: nothing of the old bootstrap reached it");
    });

    test("(f) the upload delivered, its answer lost, and the server then demanding interactive auth: the next bootstrap reads the server and uploads nothing", async (t) => {
        const { net, alice, c1 } = await carolUnaccepted(true);
        const tried = carolsMasters(net);
        // From here the homeserver would ask for interactive auth on any identity upload of Carol's.
        net.fail({ match: (r, user) => r.kind === "signing-keys-upload" && user === CAROL, times: 99, retryable: false });
        const ready = must(await c1.port.bootstrapCrossSigning());
        const state = must(await c1.port.crossSigningStatus());
        t.diagnostic(JSON.stringify({ ready: ready.status, state: `${state.status}/${state.heldIdentity}`, uploads: carolsMasters(net).length }));
        assert.deepEqual([ready.status, state.status, state.heldIdentity], ["ready", "ready", "accepted"]);
        assert.deepEqual(carolsMasters(net), tried, "no second identity upload");
        await settle([alice, c1], 2);
        const msg = await c1.send(ROOM, [ALICE, CAROL], "from Carol", "$c-f");
        await alice.catchUp();
        assert.equal(await alice.body(ROOM, msg), "from Carol");
    });

    test("(g) a bootstrap while a sync's own-identity check waits for the server's (stale) answer: the bootstrap is not undone", async (t) => {
        const { net, c1 } = await carolUnaccepted();
        let release: (() => void) | null = null;
        let reached!: () => void;
        const atRead = new Promise<void>((resolve) => (reached = resolve));
        // The first own-keys answer to C1 during its sync is computed now (no identity on the server) and returned late.
        net.answerGate = async (r, user) => {
            if (release !== null || user !== CAROL || r.kind !== "keys-query") return;
            await new Promise<void>((resolve) => {
                release = resolve;
                reached();
            });
        };
        const syncing = c1.sync();
        await atRead;
        net.answerGate = null;
        let booted = false;
        const booting = c1.port.bootstrapCrossSigning().then((r) => ((booted = true), r));
        for (let i = 0; i < 200 && !booted; i++) await new Promise((resolve) => setImmediate(resolve));
        const bootedDuringCheck = booted;
        (release as unknown as () => void)();
        await syncing;
        const boot = must(await booting);
        const afterCheck = must(await c1.port.crossSigningStatus());
        const enc = await c1.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, CAROL], type: "m.room.message", content: { body: "x" } });
        await c1.sync();
        const afterSync = must(await c1.port.crossSigningStatus());
        t.diagnostic(JSON.stringify({ bootedDuringCheck, boot: boot.status, afterCheck: `${afterCheck.status}/${afterCheck.heldIdentity}`, enc: enc.ok ? "ok" : enc.error.code, afterSync: `${afterSync.status}/${afterSync.heldIdentity}` }));
        assert.equal(bootedDuringCheck, false, "the bootstrap waited for the check");
        assert.deepEqual([boot.status, afterCheck.status, afterCheck.heldIdentity, afterSync.heldIdentity], ["ready", "ready", "accepted", "accepted"]);
        assert.equal(enc.ok, true);
    });

    test("(e) another of Carol's devices sets up an identity first: C1 uploads nothing over it, lets go of its own, and is verified from the other", async (t) => {
        const { net, alice, c1 } = await carolUnaccepted();
        const c2 = party(net, CAROL, "C2");
        await c2.open();
        assert.equal(must(await c2.port.bootstrapCrossSigning()).status, "ready");
        const servers = JSON.stringify(net.hs.state.master[CAROL]);
        const uploads = net.identityUploads.length;
        await settle([c1, c2], 2);
        const moved = must(await c1.port.crossSigningStatus());
        const boot = await c1.port.bootstrapCrossSigning();
        t.diagnostic(JSON.stringify({ c1AfterC2: moved, bootstrap: boot.ok ? boot.value : boot.error }));
        assert.deepEqual([moved.status, moved.heldIdentity, moved.hasMaster], ["verify-this-device", "none", false], "C1 is on the server's identity, holding none of its keys");
        assert.equal(!boot.ok && boot.error.code, "identity-exists");
        assert.equal(net.identityUploads.length, uploads, "C1 uploaded nothing over C2's identity");
        assert.equal(JSON.stringify(net.hs.state.master[CAROL]), servers);
        // Verified from C2 (emoji): C1 ends ready, on C2's identity.
        const flow = must(await c1.port.startVerification(CAROL, null)).flowId;
        const phaseOf = async (p: Party) => must(await p.port.verification(flow)).phase;
        await until([c2], "the request arrives", () => c2.verificationEvents().some((s) => s.flowId === flow));
        must(await c2.port.acceptVerification(flow));
        await until([c1], "ready", async () => (await phaseOf(c1)) === "ready");
        must(await c1.port.startSas(flow));
        await until([c2], "sas arrives", async () => (await phaseOf(c2)) === "sas-incoming");
        must(await c2.port.acceptSas(flow));
        await until([c1, c2], "emoji on both", async () => (await phaseOf(c1)) === "emoji" && (await phaseOf(c2)) === "emoji");
        must(await c1.port.confirmSas(flow));
        must(await c2.port.confirmSas(flow));
        await until([c1, c2], "C1 ready", async () => must(await c1.port.crossSigningStatus()).status === "ready");
        const done = must(await c1.port.crossSigningStatus());
        t.diagnostic(JSON.stringify({ c1AfterVerification: done }));
        assert.deepEqual([done.status, done.heldIdentity, done.thisDeviceTrusted], ["ready", "accepted", true]);
        const msg = await c1.send(ROOM, [ALICE, CAROL], "from C1", "$c1-1");
        must(await alice.port.setRoomEncryption(ROOM, HYBRID));
        await alice.catchUp();
        assert.equal(await alice.body(ROOM, msg), "from C1");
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

// The port against the real built binding ($HYBRID_BINDING_PKG: the
// release build in the shared build folder), with three users on the shared
// in-memory homeserver. The whole suite runs twice: on `WasmCrypto` in
// place, and behind `CryptoWorkerClient` over a channel that carries every
// message as JSON text (as a native bridge does), where any value JSON
// would change is a failure. Machines use the in-memory store here; IndexedDB,
// a passphrase, a reload and a restarted worker are run in Chrome
// (test/chrome/).

import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import { CryptoDriver } from "../src/driver.ts";
import { memoryStorageFactory } from "../src/storage.ts";
import type { CryptoCore } from "../src/core.ts";
import type { HybridBinding } from "../src/wasm/binding.ts";
import { stopModule, WasmCore } from "../src/wasm/core.ts";
import { WasmCrypto } from "../src/wasm/index.ts";
import type { CryptoPort } from "../src/port.ts";
import type { CryptoTransport } from "../src/transport.ts";
import { CryptoWorkerClient } from "../src/worker-protocol/index.ts";
import { jsonSide } from "./support/json-channel.ts";
import { Net } from "./support/net.ts";
import { loadBinding, must, Party, settle, until } from "./support/parties.ts";

let b: HybridBinding;
before(async () => {
    b = await loadBinding();
});

const ALICE = "@alice:a.test";
const BOB = "@bob:b.test";
const CAROL = "@carol:c.test";
const ROOM = "!room:a.test";
const GROUP = "!group:a.test";

type Via = "in place" | "over JSON";
const violations: string[] = [];
let via: Via = "in place";

/** The port `make` builds, in place or behind the worker client over JSON (the client holds the real transport). */
function wrap(transport: CryptoTransport, make: (t: CryptoTransport) => CryptoPort): CryptoPort {
    return via === "in place" ? make(transport) : new CryptoWorkerClient({ spawn: jsonSide(make, violations), transport });
}

function party(net: Net, user: string, device: string): Party {
    return new Party(net, user, device, wrap(net.transport(user, device), (t) => new WasmCrypto({ binding: b, transport: t, storage: memoryStorageFactory() })));
}

/** Users logged in for the first time: opened, bootstrapped, in an encrypted room. */
async function users(net: Net, specs: [string, string][], rooms: string[] = [ROOM]): Promise<Party[]> {
    const ps = specs.map(([u, d]) => party(net, u, d));
    for (const p of ps) {
        await p.open();
        const cs = must(await p.port.bootstrapCrossSigning(), `${p.device} bootstrap`);
        assert.equal(cs.status, "ready", `${p.device} cross-signing`);
    }
    await settle(ps, 1);
    for (const p of ps) for (const r of rooms) must(await p.port.setRoomEncryption(r, { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" }));
    return ps;
}

for (const mode of ["in place", "over JSON"] as const) {
    describe(`the port ${mode}`, () => {
        before(() => {
            via = mode;
        });
        afterEach(() => {
            assert.deepEqual(violations.splice(0), [], "values JSON would have changed crossed the channel");
        });

        describe("first login", () => {
            test("bootstrap: device keys, then the identity, then this device's signature; trusted from here", async () => {
                const net = new Net();
                const alice = party(net, ALICE, "ALICE1");
                await alice.open();
                assert.ok(alice.port instanceof (via === "over JSON" ? CryptoWorkerClient : WasmCrypto), `the port is ${via}`);
                assert.equal(must(await alice.port.crossSigningStatus()).status, "needs-bootstrap");
                const kinds = () => net.sentBy(ALICE, "ALICE1").map((s) => s.request.kind);
                const cs = must(await alice.port.bootstrapCrossSigning());
                assert.deepEqual(cs, { status: "ready", heldIdentity: "accepted", hasMaster: true, hasSelfSigning: true, hasUserSigning: true, ownIdentityVerified: true, thisDeviceSigned: true, thisDeviceTrusted: true });
                const order = kinds();
                assert.ok(order.indexOf("keys-upload") < order.indexOf("signing-keys-upload"), "device keys before the identity");
                assert.ok(order.indexOf("signing-keys-upload") < order.indexOf("signature-upload"), "the identity before the signature");
                assert.equal(must(await alice.port.identityState(ALICE)).kind, "own");
                // A second bootstrap on the same device is harmless.
                assert.equal(must(await alice.port.bootstrapCrossSigning()).status, "ready");
                // Another device of the same user cannot replace the identity: it must be verified instead.
                const other = party(net, ALICE, "ALICE2");
                await other.open();
                const refused = await other.port.bootstrapCrossSigning();
                assert.equal(!refused.ok && refused.error.code, "identity-exists");
                assert.equal(must(await other.port.crossSigningStatus()).status, "verify-this-device");
            });
        });

        describe("messages", () => {
            test("1:1 both ways, with the trust stated", async () => {
                const net = new Net();
                const [alice, bob] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"]])) as [Party, Party];
                const hello = await alice.send(ROOM, [ALICE, BOB], "hello Bob", "$1");
                await bob.catchUp();
                const read = await bob.read(ROOM, hello);
                assert.equal(read.kind, "decrypted");
                if (read.kind === "decrypted") {
                    assert.equal(read.content.body, "hello Bob");
                    assert.equal(read.sender, ALICE);
                    assert.equal(read.senderDevice, "ALICE1");
                    // Cross-signed but not verified by Bob: unverified, and said so.
                    assert.equal(read.trust, "unverified");
                }
                const back = await bob.send(ROOM, [ALICE, BOB], "hello Alice", "$2");
                await alice.catchUp();
                assert.equal(await alice.body(ROOM, back), "hello Alice");
                // Each sender reads its own message too.
                assert.equal(await alice.body(ROOM, hello), "hello Bob");
            });

            test("a group of three, every way; a late joiner gets nothing from before", async () => {
                const net = new Net();
                const [alice, bob, carol] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"], [CAROL, "CAROL1"]], [GROUP])) as [Party, Party, Party];
                const early = await alice.send(GROUP, [ALICE, BOB], "before Carol", "$early");
                await bob.catchUp();
                assert.equal(await bob.body(GROUP, early), "before Carol");

                const all = [ALICE, BOB, CAROL];
                const fromAlice = await alice.send(GROUP, all, "from Alice", "$a");
                const fromBob = await (async () => {
                    await bob.catchUp();
                    return bob.send(GROUP, all, "from Bob", "$b");
                })();
                await carol.catchUp();
                const fromCarol = await carol.send(GROUP, all, "from Carol", "$c");
                await settle([alice, bob, carol], 2);
                for (const [p, events] of [
                    [alice, [fromBob, fromCarol]],
                    [bob, [fromAlice, fromCarol]],
                    [carol, [fromAlice, fromBob]],
                ] as const) {
                    for (const e of events) assert.match(await p.body(GROUP, e), /^from /);
                }
                const missed = await carol.read(GROUP, early);
                assert.equal(missed.kind, "undecryptable");
                assert.equal(missed.kind === "undecryptable" && missed.reason, "missing-key");
            });
        });

        describe("refusals", () => {
            test("a replayed ciphertext under another event id is reported, not shown", async () => {
                const net = new Net();
                const [alice, bob] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"]])) as [Party, Party];
                const event = await alice.send(ROOM, [ALICE, BOB], "once", "$orig");
                await bob.catchUp();
                assert.equal(await bob.body(ROOM, event), "once");
                assert.equal(await bob.body(ROOM, event), "once", "the same event again is not a replay");
                const original = await bob.read(ROOM, event);
                const copy = await bob.read(ROOM, { ...event, event_id: "$copy" });
                assert.equal(copy.kind, "replay");
                // The client finds the other copy by session and index.
                assert.deepEqual(
                    copy.kind === "replay" && original.kind === "decrypted" && [copy.sessionId, copy.messageIndex],
                    original.kind === "decrypted" && [original.sessionId, original.messageIndex],
                );
                assert.ok(must(await bob.port.takeEvents()).some((e) => e.type === "replay-detected"));
            });

            test("a spoofed sender is refused, after one fetch of the claimed sender's devices", async () => {
                const net = new Net();
                const [alice, bob, carol] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"], [CAROL, "CAROL1"]])) as [Party, Party, Party];
                const event = await alice.send(ROOM, [ALICE, BOB, CAROL], "from Alice", "$real");
                await bob.catchUp();
                assert.equal(await bob.body(ROOM, event), "from Alice");
                const queriesBefore = net.sentBy(BOB, "BOB1", "keys-query").length;
                const spoofed = await bob.read(ROOM, { ...event, event_id: "$spoof", sender: CAROL });
                assert.deepEqual([spoofed.kind, spoofed.kind === "undecryptable" && spoofed.reason], ["undecryptable", "sender-mismatch"]);
                assert.equal(net.sentBy(BOB, "BOB1", "keys-query").length, queriesBefore + 1);
                void carol;
            });

            test("an unsupported room is never sent into", async () => {
                const net = new Net();
                const [alice] = (await users(net, [[ALICE, "ALICE1"]], [])) as [Party];
                assert.deepEqual(must(await alice.port.setRoomEncryption("!old:a.test", { algorithm: "m.megolm.v1.aes-sha2" })), { status: "unsupported", algorithm: "m.megolm.v1.aes-sha2" });
                const r = await alice.port.encryptRoomEvent({ roomId: "!old:a.test", members: [ALICE], type: "m.room.message", content: { body: "x" } });
                assert.equal(!r.ok && r.error.code, "room-unsupported");
                const plain = await alice.port.encryptRoomEvent({ roomId: "!plain:a.test", members: [ALICE], type: "m.room.message", content: { body: "x" } });
                assert.equal(!plain.ok && plain.error.code, "room-not-encrypted");
            });

            test("refuseUsers refuses prepareRoom and encryptRoomEvent before any request, while userDevices and identityState stay allowed", async () => {
                const net = new Net();
                const AGENT = "@a22222222222222222222:a.test";
                const alice = new Party(
                    net,
                    ALICE,
                    "ALICE1",
                    wrap(net.transport(ALICE, "ALICE1"), (t) => new WasmCrypto({ binding: b, transport: t, storage: memoryStorageFactory(), refuseUsers: (u) => /^@a[a-z2-7]{20}:/.test(u) })),
                );
                const bob = party(net, BOB, "BOB1");
                const agent = party(net, AGENT, "AGENT1");
                for (const p of [alice, bob, agent]) {
                    await p.open();
                    assert.equal(must(await p.port.bootstrapCrossSigning()).status, "ready");
                    must(await p.port.setRoomEncryption(ROOM, { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" }));
                }
                await settle([alice, bob, agent], 1);

                const requestsBefore = net.sentBy(ALICE, "ALICE1").length;
                const prep = await alice.port.prepareRoom(ROOM, [ALICE, BOB, AGENT]);
                assert.equal(!prep.ok && prep.error.code, "recipient-refused");
                if (!prep.ok) {
                    assert.ok(!prep.error.message.includes(AGENT), "message must not contain user ids");
                    assert.ok(!prep.error.message.includes(ALICE), "message must not contain user ids");
                }
                const enc = await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB, AGENT], type: "m.room.message", content: { body: "secret" } });
                assert.equal(!enc.ok && enc.error.code, "recipient-refused");
                if (!enc.ok) assert.ok(!enc.error.message.includes(AGENT));
                assert.equal(net.sentBy(ALICE, "ALICE1").length, requestsBefore, "transport records zero requests");

                // Inspection remains allowed for refused users.
                assert.equal(must(await alice.port.identityState(AGENT)).kind, "unknown");
                assert.deepEqual(must(await alice.port.userDevices(AGENT)), []);

                // Also verify serializable OpenParams.refuseUsers and setRefusedUsers on the real binding.
                const EXTRA = "@extra:a.test";
                const carol = new Party(
                    net,
                    CAROL,
                    "CAROL1",
                    wrap(net.transport(CAROL, "CAROL1"), (t) => new WasmCrypto({ binding: b, transport: t, storage: memoryStorageFactory() })),
                );
                await carol.port.open({ userId: CAROL, deviceId: "CAROL1", storeName: null, passphrase: null, refuseUsers: { localpartPattern: "^a[a-z2-7]{20}$" } });
                assert.equal(must(await carol.port.bootstrapCrossSigning()).status, "ready");
                must(await carol.port.setRoomEncryption(ROOM, { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" }));
                await settle([carol], 1);
                const carolBefore = net.sentBy(CAROL, "CAROL1").length;
                const cp = await carol.port.prepareRoom(ROOM, [CAROL, AGENT]);
                assert.equal(!cp.ok && cp.error.code, "recipient-refused");
                must(await carol.port.setRefusedUsers([EXTRA]));
                const ce = await carol.port.encryptRoomEvent({ roomId: ROOM, members: [CAROL, EXTRA], type: "m.room.message", content: { body: "secret" } });
                assert.equal(!ce.ok && ce.error.code, "recipient-refused");
                assert.equal(net.sentBy(CAROL, "CAROL1").length, carolBefore, "transport records zero requests");
            });

            test("discardRoomKey forces the next encryptRoomEvent to create a fresh outbound session and excludes removed members", async () => {
                const net = new Net();
                const [alice, bob, carol] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"], [CAROL, "CAROL1"]])) as [Party, Party, Party];
                const first = await alice.send(ROOM, [ALICE, BOB, CAROL], "before discard", "$d1");
                const s1 = (first.content as { session_id?: string }).session_id;
                assert.equal(typeof s1, "string");
                await settle([bob, carol], 2);
                assert.equal(await bob.body(ROOM, first), "before discard");
                assert.equal(await carol.body(ROOM, first), "before discard");

                // Calling discardRoomKey invalidates the active session; idempotent on repeat and on empty room.
                must(await alice.port.discardRoomKey("!unused:a.test"));
                must(await alice.port.discardRoomKey(ROOM));
                must(await alice.port.discardRoomKey(ROOM));

                const bad = await alice.port.discardRoomKey("not-a-room");
                assert.equal(!bad.ok && bad.error.code, "invalid-argument");

                const second = await alice.send(ROOM, [ALICE, BOB], "after discard", "$d2");
                const s2 = (second.content as { session_id?: string }).session_id;
                assert.equal(typeof s2, "string");
                assert.notEqual(s2, s1, "discardRoomKey forces a new outbound session id");
                await settle([bob, carol], 2);
                assert.equal(await bob.body(ROOM, second), "after discard");
                const carolRead = await carol.read(ROOM, second);
                assert.equal(carolRead.kind === "undecryptable" && carolRead.reason, "missing-key");
            });
        });

        describe("failures on the way", () => {
            test("a sync whose crypto processing failed is fed again, and its room key arrives", async () => {
                const net = new Net();
                let failNext = false;
                const core = async (p: Parameters<typeof WasmCore.open>[1]): Promise<CryptoCore> => {
                    const real = await WasmCore.open(b, p);
                    return new Proxy(real, {
                        get(target, name, receiver) {
                            if (name === "receiveSyncChanges" && failNext) {
                                return async () => {
                                    failNext = false;
                                    throw new Error("the store refused the write (injected)");
                                };
                            }
                            const value = Reflect.get(target, name, receiver) as unknown;
                            return typeof value === "function" ? value.bind(target) : value;
                        },
                    });
                };
                const [alice] = (await users(net, [[ALICE, "ALICE1"]])) as [Party];
                const bob = new Party(net, BOB, "BOB1", wrap(net.transport(BOB, "BOB1"), (t) => new CryptoDriver({ core, transport: t, storage: memoryStorageFactory(), recreateAfterStop: false })));
                await bob.open();
                must(await bob.port.bootstrapCrossSigning());
                must(await bob.port.setRoomEncryption(ROOM, { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" }));
                await settle([alice, bob], 1);
                const event = await alice.send(ROOM, [ALICE, BOB], "kept for the second try", "$k");

                const input = net.sync(BOB, "BOB1");
                assert.ok(input.toDevice.length > 0, "the room key is in this sync");
                failNext = true;
                const failed = await bob.port.receiveSync(input);
                assert.equal(!failed.ok && failed.error.code, "sync-failed");
                const newer = await bob.port.receiveSync({ ...input, since: input.nextBatch, nextBatch: "later" });
                assert.equal(!newer.ok && newer.error.code, "sync-out-of-order");
                const again = must(await bob.port.receiveSync(input));
                assert.equal(again.nextBatch, input.nextBatch);
                // The key (held until Alice's keys are fetched, as for any first message) arrives by the next sync.
                const next = must(await bob.port.receiveSync(net.sync(BOB, "BOB1")));
                assert.ok([...again.roomKeys, ...next.roomKeys].some((k) => k.roomId === ROOM));
                assert.equal(await bob.body(ROOM, event), "kept for the second try");
            });

            test("a transport failure mid-share: nothing is encrypted, and the next try gets through", async () => {
                const net = new Net();
                const [alice, bob] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"]])) as [Party, Party];
                net.fail({ match: (r, u) => u === ALICE && r.kind === "to-device", times: 1, retryable: true });
                const first = await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: { body: "x" } });
                assert.equal(!first.ok && first.error.code, "transport-failed");
                const event = await alice.send(ROOM, [ALICE, BOB], "after the failure", "$after");
                await bob.catchUp();
                assert.equal(await bob.body(ROOM, event), "after the failure");
            });

            test("a claim whose answer was lost, and a share delivered with its answer lost, still end in a readable message", async () => {
                const net = new Net();
                const [alice, bob] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"]])) as [Party, Party];
                net.fail({ match: (r, u) => u === ALICE && r.kind === "keys-claim", times: 1, retryable: true });
                const first = await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: { body: "x" } });
                assert.equal(!first.ok && first.error.code, "transport-failed");
                net.fail({ match: (r, u) => u === ALICE && r.kind === "to-device", times: 1, retryable: true, afterDelivery: true });
                const second = await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: { body: "x" } });
                assert.equal(!second.ok && second.error.code, "transport-failed");
                const event = await alice.send(ROOM, [ALICE, BOB], "third time", "$third");
                await bob.catchUp();
                assert.equal(await bob.body(ROOM, event), "third time");
                // The key arrived (twice): each to-device event reached the client at most once.
                const ids = bob.toDevice.map((e) => e.id);
                assert.equal(new Set(ids).size, ids.length);
            });
        });

        /** An emoji verification from `a` to `b` (another device of the same user, or another user's), both sides confirming. */
        async function emojiVerify(a: Party, b: Party, deviceId: string | null): Promise<string> {
            const started = must(await a.port.startVerification(b.user, deviceId));
            assert.equal(started.phase, "requested");
            const flow = started.flowId;
            const phaseOf = async (p: Party) => must(await p.port.verification(flow)).phase;
            await until([b], "the request reaches the other side", () => b.verificationEvents().some((s) => s.flowId === flow && s.phase === "incoming"));
            assert.equal(must(await b.port.acceptVerification(flow)).phase, "ready");
            await until([a], "the request is accepted", async () => (await phaseOf(a)) === "ready");
            must(await a.port.startSas(flow));
            await until([b], "the emoji comparison reaches the other side", async () => (await phaseOf(b)) === "sas-incoming");
            must(await b.port.acceptSas(flow));
            await until([a, b], "both sides show the emoji", async () => (await phaseOf(a)) === "emoji" && (await phaseOf(b)) === "emoji");
            const ea = must(await a.port.verification(flow)).emoji;
            const eb = must(await b.port.verification(flow)).emoji;
            assert.equal(ea?.length, 7);
            assert.deepEqual(ea, eb, "both sides show the same emoji");
            // Refused out of order: confirming twice is not a step.
            must(await a.port.confirmSas(flow));
            const twice = await a.port.confirmSas(flow);
            assert.equal(!twice.ok && twice.error.code, "verification-step-refused");
            must(await b.port.confirmSas(flow));
            await until([a, b], "both sides done", async () => (await phaseOf(a)) === "done" && (await phaseOf(b)) === "done");
            return flow;
        }

        describe("verification", () => {
            test("a second device verified by emoji gets the identity's keys, signs in as trusted and reads new room keys", async () => {
                const net = new Net();
                const [alice1, bob] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"]])) as [Party, Party];
                const alice2 = party(net, ALICE, "ALICE2");
                await alice2.open();
                must(await alice2.port.setRoomEncryption(ROOM, { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" }));
                await settle([alice1, alice2], 2);
                assert.equal(must(await alice2.port.crossSigningStatus()).status, "verify-this-device");
                // Before the verification, Alice's first device does not trust the new one.
                const before = must(await alice1.port.userDevices(ALICE)).find((d) => d.deviceId === "ALICE2");
                assert.equal(before?.verified, false);

                await emojiVerify(alice2, alice1, null);
                await until([alice1, alice2], "the new device holds the identity's keys and is signed", async () => must(await alice2.port.crossSigningStatus()).status === "ready");
                assert.ok(alice2.events.some((e) => e.type === "own-cross-signing"));
                await until([alice1], "the first device sees the new one verified", async () => Boolean(must(await alice1.port.userDevices(ALICE)).find((d) => d.deviceId === "ALICE2")?.verified));

                // Room keys from here on reach both of Alice's devices, and the new one's messages are trusted.
                await settle([bob], 1);
                const event = await bob.send(ROOM, [ALICE, BOB], "to both of Alice's devices", "$both");
                await settle([alice1, alice2], 2);
                assert.equal(await alice1.body(ROOM, event), "to both of Alice's devices");
                assert.equal(await alice2.body(ROOM, event), "to both of Alice's devices");
                const fromNew = await alice2.send(ROOM, [ALICE, BOB], "from the new device", "$new");
                await settle([alice1], 2);
                const read = await alice1.read(ROOM, fromNew);
                assert.equal(read.kind === "decrypted" && read.trust, "verified");
            });

            test("verifying another user by emoji makes their messages verified", async () => {
                const net = new Net();
                const [alice, bob] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"]])) as [Party, Party];
                // Each needs the other's devices first: a message exchanged does that, as it would in a room.
                const hello = await bob.send(ROOM, [ALICE, BOB], "hello", "$h");
                await alice.catchUp();
                assert.equal((await alice.read(ROOM, hello)).kind, "decrypted");
                await alice.port.prepareRoom(ROOM, [ALICE, BOB]);
                await bob.catchUp();
                const from = net.sent.length;
                await emojiVerify(alice, bob, "BOB1");
                // Every request either side sent during the verification: to-device only, never a room event.
                const during = net.sent.slice(from).map((s) => (s.request.kind === "to-device" ? `to-device ${s.request.eventType}` : s.request.kind));
                assert.deepEqual(during.filter((k) => k === "room-message"), [], `no room event (${[...new Set(during)].sort().join(", ")})`);
                for (const k of new Set(during)) assert.ok(/^(to-device (m\.key\.verification\.[a-z_.]+|m\.room\.encrypted)|keys-query|keys-claim|keys-upload|signature-upload)$/.test(k), `an unexpected request during the verification: ${k}`);
                assert.ok(during.includes("to-device m.key.verification.request"), "the request went to-device");
                // The driver refused nothing, so the machine handed out no room event at all.
                for (const p of [alice, bob]) assert.equal(must(await p.port.health()).refusedRoomEvents, 0, "the machine handed out no room event to refuse");
                if (process.env.PROBE_LOG) console.log(`requests during a verification between two users: ${[...new Set(during)].sort().join(", ")}`);
                await until([alice, bob], "Bob's identity verified for Alice", async () => must(await alice.port.identityState(BOB)).kind === "verified");
                // Trust is fixed per room key when it is first used: the room's key, first used before, still reads unverified...
                const same = await bob.send(ROOM, [ALICE, BOB], "same key", "$same");
                await alice.catchUp();
                const old = await alice.read(ROOM, same);
                assert.equal(old.kind === "decrypted" && old.trust, "unverified");
                // ...and a key first used after the verification reads verified.
                for (const p of [alice, bob]) must(await p.port.setRoomEncryption(GROUP, { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" }));
                const after = await bob.send(GROUP, [ALICE, BOB], "verified now", "$v");
                await alice.catchUp();
                const read = await alice.read(GROUP, after);
                assert.equal(read.kind === "decrypted" && read.trust, "verified");
                assert.equal(read.kind === "decrypted" && read.shieldStrict.color, "none");
            });

            test("a request from a device not known yet arrives once its keys are fetched; without re-feeding it never does (the control)", async () => {
                class NoRefeed extends WasmCrypto {
                    protected override async refeedVerificationRequests(): Promise<void> {}
                }
                const net = new Net();
                const [alice1] = (await users(net, [[ALICE, "ALICE1"]])) as [Party];
                const alice2 = party(net, ALICE, "ALICE2");
                await alice2.open();
                const deaf = new Party(net, ALICE, "ALICE4", new NoRefeed({ binding: b, transport: net.transport(ALICE, "ALICE4"), storage: memoryStorageFactory() }));
                await deaf.open();
                await alice2.sync();
                // Neither ALICE1 nor ALICE4 has fetched ALICE2's keys yet. With the rule (ALICE1) the request arrives in the
                // same sync that announces the new device; without it (ALICE4), never.
                const flow = must(await alice2.port.startVerification(ALICE, null)).flowId;
                await alice1.sync();
                await deaf.sync();
                assert.ok(alice1.verificationEvents().some((s) => s.flowId === flow), "with the rule, the request arrived");
                await settle([deaf], 3);
                assert.equal(deaf.verificationEvents().some((s) => s.flowId === flow), false, "without the rule, the request never arrives");
            });

            test("a mismatch cancels the flow on both sides", async () => {
                const net = new Net();
                const [alice1] = (await users(net, [[ALICE, "ALICE1"]])) as [Party];
                const alice2 = party(net, ALICE, "ALICE2");
                await alice2.open();
                await settle([alice1, alice2], 2);
                const flow = must(await alice2.port.startVerification(ALICE, null)).flowId;
                await until([alice1], "the request arrives", () => alice1.verificationEvents().some((s) => s.flowId === flow));
                must(await alice1.port.acceptVerification(flow));
                await until([alice2], "accepted", async () => must(await alice2.port.verification(flow)).phase === "ready");
                must(await alice2.port.startSas(flow));
                await until([alice1], "sas arrives", async () => must(await alice1.port.verification(flow)).phase === "sas-incoming");
                must(await alice1.port.acceptSas(flow));
                await until([alice1, alice2], "emoji", async () => must(await alice2.port.verification(flow)).phase === "emoji");
                assert.equal(must(await alice2.port.rejectSas(flow)).phase, "cancelled");
                await until([alice1], "cancelled on the other side", async () => must(await alice1.port.verification(flow)).phase === "cancelled");
                assert.match(must(await alice1.port.verification(flow)).cancelReason ?? "", /mismatched_sas/);
                assert.equal(must(await alice2.port.crossSigningStatus()).status, "verify-this-device");
            });
        });

        describe("identity changes", () => {
            /** Bob's identity replaced from a new device (an identity reset), through the binding directly. */
            async function resetIdentity(net: Net, user: string, device: string): Promise<void> {
                const harness = (await import(new URL("../../matrix-crypto/wasm-binding/tests/harness.mjs", import.meta.url).href)) as {
                    Client: { open(b: unknown, hs: unknown, user: string, device: string): Promise<{ pump(): Promise<void>; crossSign(): Promise<void> }> };
                };
                const c = await harness.Client.open(b, net.hs, user, device);
                await c.pump();
                await c.crossSign();
            }

            test("a changed identity blocks sending until acknowledged, then sending resumes", async () => {
                const net = new Net();
                const [alice, bob] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"]])) as [Party, Party];
                const first = await alice.send(ROOM, [ALICE, BOB], "before", "$before");
                await bob.catchUp();
                assert.equal(await bob.body(ROOM, first), "before");
                assert.equal(must(await alice.port.identityState(BOB)).kind, "pinned");

                await resetIdentity(net, BOB, "BOB2");
                await settle([alice], 2);
                const changed = alice.events.find((e) => e.type === "identity-changed");
                assert.ok(changed && changed.type === "identity-changed" && changed.userId === BOB, "the change is an event");
                const state = must(await alice.port.identityState(BOB));
                assert.equal(state.kind, "changed");
                // The old key beside the new one, for the person to compare.
                assert.ok(state.kind === "changed" && state.previousMasterKey !== null && state.previousMasterKey !== state.masterKey, JSON.stringify(state));

                const blocked = await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: { body: "x" } });
                assert.equal(!blocked.ok && blocked.error.code, "identity-needs-acknowledgement");
                assert.deepEqual(!blocked.ok && blocked.error.code === "identity-needs-acknowledgement" && blocked.error.users, [BOB]);

                const ack = must(await alice.port.acknowledgeIdentityChange(BOB));
                assert.equal(ack.action, "pinned");
                assert.equal(must(await alice.port.identityState(BOB)).kind, "pinned");
                must(await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: { body: "after" } }));
            });

            test("a verified identity that changed needs the verification withdrawn", async () => {
                const net = new Net();
                const [alice, bob] = (await users(net, [[ALICE, "ALICE1"], [BOB, "BOB1"]])) as [Party, Party];
                const hello = await bob.send(ROOM, [ALICE, BOB], "hello", "$h");
                await alice.catchUp();
                await alice.read(ROOM, hello);
                await alice.port.prepareRoom(ROOM, [ALICE, BOB]);
                await bob.catchUp();
                await emojiVerify(alice, bob, "BOB1");
                await until([alice, bob], "verified", async () => must(await alice.port.identityState(BOB)).kind === "verified");

                await resetIdentity(net, BOB, "BOB2");
                await settle([alice], 2);
                const state = must(await alice.port.identityState(BOB));
                assert.deepEqual([state.kind, state.kind === "changed" && state.was], ["changed", "verified"]);
                const blocked = await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: { body: "x" } });
                assert.equal(!blocked.ok && blocked.error.code, "identity-needs-acknowledgement");
                assert.equal(must(await alice.port.acknowledgeIdentityChange(BOB)).action, "withdrawn");
                must(await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: { body: "after" } }));
            });
        });

        describe("a stopped module", () => {
            test("every call answers module-stopped, and recreate() asks for a new realm", async () => {
                // The module of this process is shared by every test here, so the stop is the driver's record of it
                // (as a call past its timeout makes it), on a view of the binding of its own; a real trap and a
                // restarted worker are run in test/channel.test.ts and in Chrome.
                const net = new Net();
                const own = Object.create(b) as HybridBinding;
                const alice = new Party(net, ALICE, "ALICE1", wrap(net.transport(ALICE, "ALICE1"), (t) => new WasmCrypto({ binding: own, transport: t })));
                await alice.open();
                stopModule(own, "stopped by the test");
                for (const r of [
                    await alice.port.flushRequests(),
                    await alice.port.receiveSync(net.sync(ALICE, "ALICE1")),
                    await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE], type: "m.room.message", content: { body: "x" } }),
                    await alice.port.bootstrapCrossSigning(),
                    await alice.port.recreate(),
                ]) {
                    assert.equal(!r.ok && r.error.code, "module-stopped");
                    assert.equal(!r.ok && r.error.code === "module-stopped" && r.error.restartRealm, true);
                }
                const h = must(await alice.port.health());
                assert.ok(h.moduleStopped);
            });
        });
    });
}

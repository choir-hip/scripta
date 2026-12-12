// The reviewers' probes, kept as tests against the real binding: each was a
// way to break the first version, and each asserts the behaviour that
// replaced it (README, "The replay records", "Large syncs", "Timeouts").

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { CoreError, type CoreSyncInput, type CryptoCore } from "../src/core.ts";
import { CryptoDriver, type DriverLimits } from "../src/driver.ts";
import { ABANDON_RESET_CONFIRMATION, PORT_METHODS, RESET_CONFIRMATION, type DecryptOutcome, type RoomEncryptionContent, type SyncInput, type SyncOutput } from "../src/port.ts";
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

/** Bob's requests while his reset is pending (the quarantine probe): no signature, no identity upload, no room key; the cancel he chose to send. */
const PENDING_REQUESTS: string[] = ["keys-query", "to-device:m.key.verification.cancel", "keys-upload"];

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

describe("identity", () => {
    test("resetCrossSigning(): a new identity through the homeserver's interactive auth; others see the change with the old key", async () => {
        const net = new Net();
        const [alice, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        net.hs.requireAuthForReset();
        const hello = await bob.send(ROOM, [ALICE, BOB], "hello", "$h");
        await alice.catchUp();
        await alice.read(ROOM, hello);
        const before = must(await alice.port.identityState(BOB));
        assert.equal(before.kind, "pinned");
        const own = must(await bob.port.identityState(BOB));
        assert.equal(must(await bob.port.resetCrossSigning(RESET_CONFIRMATION)).status, "ready");
        const upload = net.sentBy(BOB, "B1", "signing-keys-upload").at(-1)?.request;
        assert.equal(upload?.kind === "signing-keys-upload" && upload.interactiveAuth, "identity-reset");
        const after = must(await bob.port.identityState(BOB));
        assert.ok(own.kind === "own" && after.kind === "own" && own.masterKey !== after.masterKey, "the identity is new");
        // The documented exchange, in order: 401 with a session, the app's backend approves it, the upload again with it, finish.
        assert.deepEqual(authLog(net), ["401 uia0", "approved uia0", "accepted uia0", "finished uia0"]);
        await settle([alice], 2);
        const seen = must(await alice.port.identityState(BOB));
        assert.deepEqual(
            seen.kind === "changed" && [seen.previousMasterKey, seen.masterKey],
            before.kind === "pinned" && after.kind === "own" && [before.masterKey, after.masterKey],
        );
    });
});

const authLog = (net: Net) => (net.hs.state as unknown as { auth: { log: string[] } }).auth.log;

describe("identity reset through interactive auth (the test homeserver enforces it)", () => {
    async function resetSetUp() {
        const net = new Net();
        const [bob] = (await users(net, [[BOB, "B1"]])) as [Party];
        net.hs.requireAuthForReset();
        const old = net.hs.state.master[BOB];
        return { net, bob, old };
    }

    test("an upload replacing the identity without auth is refused by the homeserver", async () => {
        const { net, old } = await resetSetUp();
        const t = net.transport(BOB, "B1");
        const r = await t.send({ kind: "signing-keys-upload", id: null, body: JSON.stringify({ master_key: { keys: { "ed25519:x": "x" } } }), interactiveAuth: null });
        assert.equal(r.ok, false);
        assert.deepEqual(net.hs.state.master[BOB], old, "the identity on the server is unchanged");
    });

    test("the backend refuses: transport-failed, a reset pending; once it approves, the same keys go up, no new ones", async () => {
        const { net, bob, old } = await resetSetUp();
        net.resetBackend = () => false;
        const refused = await bob.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!refused.ok && refused.error.code, "transport-failed");
        assert.deepEqual(net.hs.state.master[BOB], old, "the identity on the server is unchanged");
        assert.equal(must(await bob.port.crossSigningStatus()).resetPending, "signing-keys");
        const loop = await bob.port.bootstrapCrossSigning();
        assert.equal(!loop.ok && loop.error.code, "identity-reset-pending", "a bootstrap does not start another reset");
        net.resetBackend = (user, session) => net.hs.approveReset(user, session);
        assert.equal(must(await bob.port.resetCrossSigning(RESET_CONFIRMATION)).status, "ready");
        const masters = net.identityUploads.slice(-2).map((b) => JSON.stringify(b.master_key));
        assert.equal(masters[0], masters[1], "the resumed reset sent the same identity");
        assert.equal(JSON.stringify(net.hs.state.master[BOB]), masters[1]);
        assert.deepEqual(authLog(net), ["401 uia0", "401 uia1", "approved uia1", "accepted uia1", "finished uia1"]);
    });

    test("a wrong session is refused (401 again): transport-failed, and the identity on the server is unchanged", async () => {
        const { net, bob, old } = await resetSetUp();
        net.resetSession = () => "uia-not-this-one";
        const r = await bob.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!r.ok && r.error.code, "transport-failed");
        assert.deepEqual(net.hs.state.master[BOB], old);
        assert.deepEqual(authLog(net), ["401 uia0", "approved uia0", "401 uia1 (offered uia-not-this-one)"]);
        assert.equal(must(await bob.port.crossSigningStatus()).resetPending, "signing-keys");
    });

    test("the backend's finish step fails: the reset still counts as done (it is best effort, recorded by the transport)", async () => {
        const { net, bob } = await resetSetUp();
        net.resetFinish = () => {
            throw new Error("the backend could not be told (test)");
        };
        const done = must(await bob.port.resetCrossSigning(RESET_CONFIRMATION));
        assert.deepEqual([done.status, done.resetPending, net.finishFailures], ["ready", null, 1]);
    });

    test("the signatures fail after the identity was accepted: finishing sends only the signatures, with no second interactive auth", async () => {
        const { net, bob } = await resetSetUp();
        net.fail({ match: (r) => r.kind === "signature-upload", times: 1, retryable: true });
        const r = await bob.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!r.ok && r.error.code, "transport-failed");
        assert.equal(must(await bob.port.crossSigningStatus()).resetPending, "signatures");
        const uploadsBefore = net.identityUploads.length;
        assert.equal(must(await bob.port.resetCrossSigning(RESET_CONFIRMATION)).status, "ready");
        assert.equal(net.identityUploads.length, uploadsBefore, "no signing keys sent again");
        assert.deepEqual(authLog(net), ["401 uia0", "approved uia0", "accepted uia0", "finished uia0"], "one interactive auth in all");
    });

    test("the identity upload accepted and its answer lost: finishing sees the new identity on the server and sends only the signatures", async () => {
        const { net, bob } = await resetSetUp();
        net.fail({ match: (r) => r.kind === "signing-keys-upload", times: 1, retryable: true, afterDelivery: true });
        const r = await bob.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!r.ok && r.error.code, "transport-failed");
        const uploadsBefore = net.identityUploads.length;
        assert.equal(must(await bob.port.resetCrossSigning(RESET_CONFIRMATION)).status, "ready");
        assert.equal(net.identityUploads.length, uploadsBefore, "no signing keys sent again");
    });

    // Seat A, round 3: B1's reset is left pending; B2 (the same user) resets the identity; finishing B1's
    // must not replace B2's identity with one whose keys B1's machine has discarded.
    test("two devices of one user: a pending reset on one is dropped once the other reset the identity, and the server keeps the other's", async (t) => {
        const net = new Net();
        const [b1] = (await users(net, [[BOB, "B1"]])) as [Party];
        const b2 = party(net, BOB, "B2");
        await b2.open();
        await settle([b1, b2], 2);
        net.hs.requireAuthForReset();
        net.resetBackend = (user, session) => (session === "uia0" ? false : net.hs.approveReset(user, session));
        const refused = await b1.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!refused.ok && refused.error.code, "transport-failed");
        assert.equal(must(await b1.port.crossSigningStatus()).resetPending, "signing-keys");
        assert.equal(must(await b2.port.resetCrossSigning(RESET_CONFIRMATION)).status, "ready");
        const b2Master = JSON.stringify(net.hs.state.master[BOB]);
        await settle([b1, b2], 2);
        const seen = must(await b1.port.crossSigningStatus());
        const stale = await b1.port.resetCrossSigning(RESET_CONFIRMATION);
        const after = must(await b1.port.crossSigningStatus());
        t.diagnostic(JSON.stringify({ b1BeforeFinishing: seen, finish: stale.ok ? "ok" : stale.error, b1After: after }));
        assert.equal(!stale.ok && stale.error.code, "identity-reset-stale");
        assert.equal(!stale.ok && stale.error.code === "identity-reset-stale" && stale.error.reason, "identity-changed");
        assert.equal(JSON.stringify(net.hs.state.master[BOB]), b2Master, "the server keeps B2's identity");
        assert.deepEqual([after.resetPending, after.status], [null, "verify-this-device"], "B1 is left to be verified, not hidden behind a pending reset");
    });

    test("a pending reset after this device fetched its own keys again: the machine dropped the new keys, so finishing answers identity-reset-stale (keys-lost), nothing sent, and the device is left to verify", async (t) => {
        const { net, bob, old } = await resetSetUp();
        net.resetBackend = () => false;
        const refused = await bob.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!refused.ok && refused.error.code, "transport-failed");
        // Another device of ours signs in: the next syncs fetch our own keys, which still show the old identity.
        const b2 = party(net, BOB, "B2");
        await b2.open();
        await settle([bob, b2], 2);
        const seen = must(await bob.port.crossSigningStatus());
        net.resetBackend = (user, session) => net.hs.approveReset(user, session);
        const stale = await bob.port.resetCrossSigning(RESET_CONFIRMATION);
        t.diagnostic(JSON.stringify({ beforeFinishing: seen, finish: stale.ok ? "ok" : stale.error }));
        assert.equal(seen.hasMaster, false, "the machine discarded the unsent identity's keys");
        assert.equal(!stale.ok && stale.error.code === "identity-reset-stale" && stale.error.reason, "keys-lost");
        assert.deepEqual(net.hs.state.master[BOB], old, "nothing was sent: the server keeps the old identity");
        assert.equal(must(await bob.port.crossSigningStatus()).resetPending, null);
    });

    // Seat A, round 4: abandoning a pending reset left the machine on the reset's identity (never accepted
    // by the server); a verification from a trusted device then failed (QR) or was wasted (emoji).
    async function abandoned(t: { diagnostic(m: string): void }) {
        const net = new Net();
        const [b1] = (await users(net, [[BOB, "B1"]])) as [Party];
        const b2 = party(net, BOB, "B2");
        await b2.open();
        await settle([b1, b2], 2);
        net.hs.requireAuthForReset();
        net.resetBackend = () => false;
        const server = JSON.stringify(net.hs.state.master[BOB]);
        const refused = await b2.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!refused.ok && refused.error.code, "transport-failed");
        const pending = must(await b2.port.crossSigningStatus());
        const pendingOwn = must(await b2.port.identityState(BOB));
        const gone = must(await b2.port.abandonIdentityReset(ABANDON_RESET_CONFIRMATION));
        const own = must(await b2.port.identityState(BOB));
        const boot = await b2.port.bootstrapCrossSigning();
        const sequence = {
            pending: [pending.status, pending.resetPending, pending.hasMaster, pending.ownIdentityVerified],
            pendingOwnVerified: pendingOwn.kind === "own" && pendingOwn.verified,
            abandoned: [gone.status, gone.resetPending, gone.hasMaster, gone.ownIdentityVerified],
            ownAfter: own.kind === "own" && [JSON.stringify(net.hs.state.master[BOB]) === server, own.verified],
            bootstrap: boot.ok ? "ok" : boot.error.code,
        };
        t.diagnostic(JSON.stringify(sequence));
        assert.deepEqual(sequence, {
            // While pending, the reset's identity is the machine's, not the server's: never shown as verified.
            pending: ["verify-this-device", "signing-keys", true, false],
            pendingOwnVerified: false,
            // Abandoned: the machine is back on the server's identity, holding none of its keys.
            abandoned: ["verify-this-device", null, false, false],
            ownAfter: [true, false],
            bootstrap: "identity-exists",
        });
        assert.equal(JSON.stringify(net.hs.state.master[BOB]), server, "nothing of the reset was sent");
        return { net, b1, b2 };
    }
    async function trustedAfter(t: { diagnostic(m: string): void }, b1: Party, b2: Party) {
        await until([b1, b2], "B2 is trusted", async () => must(await b2.port.crossSigningStatus()).status === "ready");
        const state = must(await b2.port.crossSigningStatus());
        t.diagnostic(JSON.stringify({ afterVerification: state }));
        assert.deepEqual([state.status, state.hasMaster, state.ownIdentityVerified, state.thisDeviceTrusted], ["ready", true, true, true]);
    }
    async function qrVerify(shower: Party, scanner: Party, starter: Party, other: Party) {
        const flow = must(await starter.port.startVerification(BOB, null)).flowId;
        await until([other], "the request arrives", () => other.verificationEvents().some((s) => s.flowId === flow));
        must(await other.port.acceptVerification(flow));
        await until([starter], "ready", async () => must(await starter.port.verification(flow)).phase === "ready");
        const shown = must(await shower.port.showQrCode(flow));
        assert.equal(shown.phase, "qr-shown");
        assert.equal(must(await scanner.port.scanQrCode(flow, shown.qrCode as string)).phase, "qr-reciprocated");
        await until([shower], "the scan is seen", async () => must(await shower.port.verification(flow)).phase === "qr-scanned-by-other");
        must(await shower.port.confirmQrScanned(flow));
        await until([shower, scanner], "done on both", async () => must(await shower.port.verification(flow)).phase === "done" && must(await scanner.port.verification(flow)).phase === "done");
    }

    test("an abandoned reset: the device is back on the server's identity, and a QR verification from the trusted device (it shows) makes it trusted", async (t) => {
        const { b1, b2 } = await abandoned(t);
        await qrVerify(b1, b2, b2, b1);
        await trustedAfter(t, b1, b2);
    });

    test("an abandoned reset, then QR the other way (the abandoning device shows, the trusted one scans): trusted", async (t) => {
        const { b1, b2 } = await abandoned(t);
        await qrVerify(b2, b1, b2, b1);
        await trustedAfter(t, b1, b2);
    });

    test("an abandoned reset, then an emoji verification from the trusted device: trusted, holding the identity's keys", async (t) => {
        const { b1, b2 } = await abandoned(t);
        const flow = must(await b2.port.startVerification(BOB, null)).flowId;
        const phaseOf = async (p: Party) => must(await p.port.verification(flow)).phase;
        await until([b1], "the request arrives", () => b1.verificationEvents().some((s) => s.flowId === flow));
        must(await b1.port.acceptVerification(flow));
        await until([b2], "ready", async () => (await phaseOf(b2)) === "ready");
        must(await b2.port.startSas(flow));
        await until([b1], "sas arrives", async () => (await phaseOf(b1)) === "sas-incoming");
        must(await b1.port.acceptSas(flow));
        await until([b1, b2], "emoji on both", async () => (await phaseOf(b1)) === "emoji" && (await phaseOf(b2)) === "emoji");
        assert.deepEqual(must(await b1.port.verification(flow)).emoji, must(await b2.port.verification(flow)).emoji);
        must(await b1.port.confirmSas(flow));
        must(await b2.port.confirmSas(flow));
        await until([b1, b2], "done on both", async () => (await phaseOf(b1)) === "done" && (await phaseOf(b2)) === "done");
        await trustedAfter(t, b1, b2);
    });

    // Seat A, round 5: while a reset was pending, a verification signed the other user with the unaccepted
    // identity (a signature upload), and after abandoning, the other side saw a change.
    test("the quarantine: a verification is refused, nothing is signed, the transport's requests while pending are listed, and after abandon nobody sees a change", async (t) => {
        const net = new Net();
        const [alice, bob] = (await users(net, [[ALICE, "A1"], [BOB, "B1"]])) as [Party, Party];
        await settle([alice, bob], 2);
        const bobsMaster = (must(await bob.port.identityState(BOB)) as { masterKey: string }).masterKey;
        const alicesMaster = (must(await alice.port.identityState(ALICE)) as { masterKey: string }).masterKey;
        net.hs.requireAuthForReset();
        net.resetBackend = () => false;
        const server = JSON.stringify(net.hs.state.master[BOB]);
        const refused = await bob.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!refused.ok && refused.error.code, "transport-failed");
        const from = net.sent.length;
        // Bob may not verify Alice, nor take part in one she starts (cancelling it is allowed).
        const started = await bob.port.startVerification(ALICE, "A1");
        assert.equal(!started.ok && started.error.code, "identity-reset-pending");
        const flow = must(await alice.port.startVerification(BOB, "B1")).flowId;
        await until([alice, bob], "the request arrives", () => bob.verificationEvents().some((s) => s.flowId === flow));
        const accepted = await bob.port.acceptVerification(flow);
        assert.equal(!accepted.ok && accepted.error.code, "identity-reset-pending");
        must(await bob.port.cancelVerification(flow));
        // Ordinary activity: Alice sends, Bob reads; Bob's own send is refused.
        const msg = await alice.send(ROOM, [ALICE, BOB], "while the reset is pending", "$pending-1");
        await settle([alice, bob], 2);
        assert.equal(await bob.body(ROOM, msg), "while the reset is pending");
        const send = await bob.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: { msgtype: "m.text", body: "no" } });
        assert.equal(!send.ok && send.error.code, "identity-reset-pending");
        must(await bob.port.flushRequests());
        const requests = net.sent
            .slice(from)
            .filter((s) => s.user === BOB)
            .map((s) => (s.request.kind === "to-device" ? `to-device:${s.request.eventType}` : s.request.kind));
        t.diagnostic(JSON.stringify({ bobsRequestsWhilePending: requests }));
        assert.deepEqual(requests, PENDING_REQUESTS, "every request the transport saw while the reset was pending");
        // Abandoned: nothing of the reset went out, and neither side sees a change.
        must(await bob.port.abandonIdentityReset(ABANDON_RESET_CONFIRMATION));
        await settle([alice, bob], 3);
        assert.equal(JSON.stringify(net.hs.state.master[BOB]), server, "the server keeps Bob's identity");
        const changes = [...alice.events, ...bob.events].filter((e) => e.type === "identity-changed");
        assert.deepEqual(changes, [], "no change warning on either side");
        const aliceSeesBob = must(await alice.port.identityState(BOB));
        assert.deepEqual([aliceSeesBob.kind, (aliceSeesBob as { masterKey?: string }).masterKey], ["pinned", bobsMaster], "Alice sees Bob's identity as it was, not changed");
        const bobSeesBob = must(await bob.port.identityState(BOB));
        assert.equal((bobSeesBob as { masterKey?: string }).masterKey, bobsMaster, "Bob is back on his identity");
        const bobSeesAlice = must(await bob.port.identityState(ALICE));
        assert.deepEqual([bobSeesAlice.kind, (bobSeesAlice as { masterKey?: string }).masterKey], ["pinned", alicesMaster], "Bob sees Alice's identity as it is, not verified with the reset's keys");
    });

    test("abandon at stage signatures is refused (identity-reset-accepted): the reset stays pending, and finishing costs no second interactive auth", async () => {
        const { net, bob } = await resetSetUp();
        net.fail({ match: (r) => r.kind === "signature-upload", times: 1, retryable: true });
        const r = await bob.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!r.ok && r.error.code, "transport-failed");
        const abandon = await bob.port.abandonIdentityReset(ABANDON_RESET_CONFIRMATION);
        assert.equal(!abandon.ok && abandon.error.code, "identity-reset-accepted");
        assert.equal(must(await bob.port.crossSigningStatus()).resetPending, "signatures");
        assert.equal(must(await bob.port.resetCrossSigning(RESET_CONFIRMATION)).status, "ready");
        assert.deepEqual(authLog(net), ["401 uia0", "approved uia0", "accepted uia0", "finished uia0"], "one interactive auth in all");
    });

    test("abandon given an own-keys answer naming a master key the machine rejects: identity-reset-pending, the reset kept, and finishing still works", async (t) => {
        const net = new Net();
        let forge = false;
        const inner = net.transport(BOB, "B1");
        // The server's answer with another master key put in (its self-signing key still signed by the real one).
        const transport = {
            send: async (r: Parameters<typeof inner.send>[0]) => {
                const res = await inner.send(r);
                if (!forge || r.kind !== "keys-query" || !res.ok) return res;
                const body = JSON.parse(res.body) as { master_keys?: Record<string, unknown> };
                if (!body.master_keys?.[BOB]) return res;
                body.master_keys[BOB] = { user_id: BOB, usage: ["master"], keys: { "ed25519:Zm9yZ2VkLW1hc3Rlci1rZXk": "Zm9yZ2VkLW1hc3Rlci1rZXk" } };
                return { ok: true as const, body: JSON.stringify(body) };
            },
        };
        const bob = new Party(net, BOB, "B1", new WasmCrypto({ binding: b, transport, storage: memoryStorageFactory() }));
        await bob.open();
        assert.equal(must(await bob.port.bootstrapCrossSigning()).status, "ready");
        await settle([bob], 1);
        net.hs.requireAuthForReset();
        net.resetBackend = () => false;
        const refused = await bob.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!refused.ok && refused.error.code, "transport-failed");
        forge = true;
        const abandon = await bob.port.abandonIdentityReset(ABANDON_RESET_CONFIRMATION);
        forge = false;
        const state = must(await bob.port.crossSigningStatus());
        t.diagnostic(JSON.stringify({ abandon: abandon.ok ? abandon.value : abandon.error, after: state }));
        assert.equal(!abandon.ok && abandon.error.code, "identity-reset-pending", "the machine kept the reset's identity: not cleared");
        assert.deepEqual([state.resetPending, state.hasMaster], ["signing-keys", true]);
        net.resetBackend = (user, session) => net.hs.approveReset(user, session);
        assert.equal(must(await bob.port.resetCrossSigning(RESET_CONFIRMATION)).status, "ready", "the reset finishes with its keys");
    });

    test("the backend allows three resets per user, then refuses", async () => {
        const { net, bob } = await resetSetUp();
        for (let i = 0; i < 3; i++) assert.equal(must(await bob.port.resetCrossSigning(RESET_CONFIRMATION)).status, "ready");
        const fourth = await bob.port.resetCrossSigning(RESET_CONFIRMATION);
        assert.equal(!fourth.ok && fourth.error.code, "transport-failed");
        assert.ok(authLog(net).at(-1)?.startsWith("refused"));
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

// The driver's caller rules. Each rule is a check run twice: against the
// real driver, where it must pass, and against a control (a subclass with
// that rule's enforcement removed, or the driver with the rule's limit
// set to the unsafe value), where the same check must FAIL. A control that
// passes means the check does not test the rule.

import assert from "node:assert/strict";
import { describe } from "node:test";
import { raceIdle, test } from "./support/bounded.ts";
import { CoreError, type CoreSyncInput, type CoreToDevice, type CryptoCore } from "../src/core.ts";
import { CryptoDriver, DEFAULT_LIMITS, HYBRID_ROOM_ALGORITHM, type DriverOptions } from "../src/driver.ts";
import { err, ok, PORT_METHODS, UNACCEPTED_IDENTITY_POLICY, type HeldIdentity, type OwnIdentityNotReadyReason, type ClientToDeviceEvent, type CryptoError, type OpenParams, type PrekeyHealthReport, type Result, type RoomEncryptionSettings, type SyncInput, type SyncOutput } from "../src/port.ts";
import { BUCKET, MAX_INDEX, ReplayGuard } from "../src/replay.ts";
import { driverKeys, keyedDigest, SealedDriverStorage } from "../src/sealed-storage.ts";
import { digest } from "../src/validate.ts";
import { memoryStorageFactory, MemoryDriverStorage, StorageUnavailable, StoreDeleted } from "../src/storage.ts";
import type { OutgoingRequest, TransportResponse } from "../src/transport.ts";
import { settled } from "./support/clock.ts";
import { decrypted, deferred, ScriptedCore, signingKeysBody } from "./support/scripted-core.ts";
import { lifecycleRig, type Hold } from "./support/lifecycle-rig.ts";
import { ruleOf } from "./support/rule.ts";

type Make = (options: DriverOptions) => CryptoDriver;
const real: Make = (o) => new CryptoDriver(o);

/** Runs `check` on the real driver (must pass) and on each control (must fail with an assertion). */
const rule = ruleOf<Make>(real);

const ALICE: OpenParams = { userId: "@alice:test", deviceId: "ALICE", storeName: null, passphrase: null };
const ROOM = "!room:test";
const HYBRID = { algorithm: HYBRID_ROOM_ALGORITHM };

interface Harness {
    readonly d: CryptoDriver;
    readonly core: ScriptedCore;
    readonly sent: OutgoingRequest[];
    /** Decides each transport answer (default: `{}`). */
    respond: (r: OutgoingRequest) => Promise<TransportResponse> | TransportResponse;
    readonly storage: ReturnType<typeof memoryStorageFactory>;
}

async function setup(
    make: Make,
    extra: { params?: OpenParams; storage?: ReturnType<typeof memoryStorageFactory>; core?: ScriptedCore; recreateAfterStop?: boolean; respond?: Harness["respond"] } = {},
): Promise<Harness> {
    const core = extra.core ?? new ScriptedCore();
    const storage = extra.storage ?? memoryStorageFactory();
    const h: Harness = {
        core,
        sent: [],
        respond: extra.respond ?? ((r) => serverAnswer(core, r)),
        storage,
        d: null as unknown as CryptoDriver,
    };
    const d = make({
        core: async () => core,
        transport: {
            send: async (r) => {
                h.sent.push(r);
                return h.respond(r);
            },
        },
        storage,
        recreateAfterStop: extra.recreateAfterStop ?? true,
    });
    (h as { d: CryptoDriver }).d = d;
    must(await d.open(extra.params ?? ALICE));
    return h;
}

/** The server's answer: `{}`, except an own-keys query, answered with the identities the core knows (as the server holds them). */
function serverAnswer(core: ScriptedCore, r: OutgoingRequest): TransportResponse {
    if (r.kind !== "keys-query") return { ok: true, body: "{}" };
    const master_keys = Object.fromEntries([...core.identities].filter(([, id]) => id.own).map(([u, id]) => [u, { user_id: u, usage: ["master"], keys: { [`ed25519:${id.masterKey}`]: id.masterKey } }]));
    return { ok: true, body: JSON.stringify({ master_keys }) };
}

function must<T>(r: Result<T>): T {
    if (!r.ok) assert.fail(`expected success, got ${r.error.code}: ${r.error.message}`);
    return r.value;
}

/**
 * Settles once the transport has been asked to send a request that
 * matches (at once if it already was): a signal from the code under test,
 * not a count of event-loop turns.
 */
function sentWhen(h: Harness, match: (r: OutgoingRequest) => boolean): Promise<void> {
    if (h.sent.some(match)) return Promise.resolve();
    const seen = deferred();
    const respond = h.respond;
    h.respond = (r) => {
        if (match(r)) seen.resolve();
        return respond(r);
    };
    return seen.promise;
}

/** Settles once the bootstrap's own-identity record says "not accepted" (it is written just before its device keys wait). */
async function settledRecord(h: Harness): Promise<void> {
    while (must(await h.d.crossSigningStatus()).heldIdentity !== "unaccepted") await new Promise<void>((r) => setImmediate(r));
}

function failed<T>(r: Result<T>, code: CryptoError["code"]): CryptoError {
    assert.equal(r.ok, false, `expected ${code}, got success`);
    const e = (r as { error: CryptoError }).error;
    assert.equal(e.code, code, e.message);
    return e;
}

const sync = (since: string | null, nextBatch: string, toDevice: SyncInput["toDevice"] = []): SyncInput => ({
    since,
    nextBatch,
    toDevice,
    deviceLists: { changed: [], left: [] },
    oneTimeKeyCounts: { signed_curve25519: 50 },
    unusedFallbackKeyTypes: ["signed_curve25519"],
});

const fail = (message = "injected"): TransportResponse => ({ ok: false, retryable: true, message });

async function hybridRoom(h: Harness, room = ROOM): Promise<void> {
    must(await h.d.setRoomEncryption(room, HYBRID));
}

const encryptInput = (members = ["@bob:test"]) => ({ roomId: ROOM, members, type: "m.room.message", content: { body: "hi" } });

// ---------------------------------------------------------------- the sync pump

rule(
    "one sync at a time",
    async (make) => {
        const h = await setup(make);
        const gate = deferred();
        h.core.syncGate = gate.promise;
        const first = h.d.receiveSync(sync(null, "s1"));
        const second = h.d.receiveSync(sync(null, "s1"));
        gate.resolve();
        const [a, b] = await Promise.all([first, second]);
        must(a);
        failed(b, "sync-in-flight");
        assert.equal(h.core.calls("receiveSyncChanges"), 1);
    },
    {
        "no single-flight gate": (o) =>
            new (class extends CryptoDriver {
                protected override syncSingleFlight(): CryptoError | null {
                    return null;
                }
            })(o),
    },
);

rule(
    "the sync position is released only after the crypto processing, and a failed sync is fed again",
    async (make) => {
        const h = await setup(make);
        h.core.syncs = [new CoreError("failed", "the store refused the write")];
        const first = await h.d.receiveSync(sync(null, "s1"));
        failed(first, "sync-failed");
        assert.equal("value" in first, false, "no next batch is handed out");
        // A newer sync before the failed one is refused...
        const e = failed(await h.d.receiveSync(sync("s1", "s2")), "sync-out-of-order") as Extract<CryptoError, { code: "sync-out-of-order" }>;
        assert.equal(e.expectedSince, null);
        // ...and the same one, fed again, goes through.
        assert.equal(must(await h.d.receiveSync(sync(null, "s1"))).nextBatch, "s1");
        assert.equal(must(await h.d.receiveSync(sync("s1", "s2"))).nextBatch, "s2");
    },
    {
        "the position is released after a failure": (o) =>
            new (class extends CryptoDriver {
                protected override syncFailed(s: SyncInput): Result<SyncOutput> {
                    return ok({ nextBatch: s.nextBatch, toDevice: [], roomKeys: [], undecryptableToDevice: 0, possiblyProcessedToDevice: 0, droppedToDevice: { tooLarge: 0, malformed: 0, refused: 0, trapped: 0, details: [] }, requests: { sent: 0, failed: 0, failedKinds: [], refusedRoomEvents: 0 }, followUpError: null, fromStore: false });
                }
            })(o),
        "the failed sync is not remembered": (o) =>
            new (class extends CryptoDriver {
                protected override syncFailed(_s: SyncInput, e: CryptoError): Result<SyncOutput> {
                    return err({ code: "sync-failed", message: e.message });
                }
            })(o),
    },
);

// ---------------------------------------------------------------- the request loop

rule(
    "one key upload in flight",
    async (make) => {
        const h = await setup(make);
        const reached = deferred();
        const release = deferred();
        let inFlight = 0;
        let most = 0;
        h.respond = async (r) => {
            if (r.kind === "keys-upload") {
                inFlight += 1;
                most = Math.max(most, inFlight);
                if (r.id === "boot-upload") {
                    reached.resolve();
                    await release.promise;
                }
                inFlight -= 1;
            }
            return { ok: true, body: "{}" };
        };
        h.core.bootstrap = {
            keysUpload: { kind: "keys-upload", id: "boot-upload", body: "{}" },
            signingKeys: { kind: "signing-keys-upload", id: null, body: "{}" },
            signatures: { kind: "signature-upload", id: "sig", body: "{}" },
        };
        const boot = h.d.bootstrapCrossSigning();
        await reached.promise;
        // While the bootstrap's upload is in flight, the machine hands out another one.
        h.core.queue = [{ kind: "keys-upload", id: "second-upload", body: "{}" }];
        await h.d.flushRequests();
        release.resolve();
        must(await boot);
        assert.equal(most, 1, "two key uploads were in flight at once");
    },
    {
        "uploads always allowed": (o) =>
            new (class extends CryptoDriver {
                protected override mayStartUpload(): boolean {
                    return true;
                }
            })(o),
    },
);

rule(
    "an operation's own key upload waits for one in flight, then goes (never refused for it)",
    async (make) => {
        const h = await setup(make);
        const reached = deferred();
        const release = deferred();
        h.respond = async (r) => {
            if (r.id === "first-upload") {
                reached.resolve();
                await release.promise;
            }
            return { ok: true, body: "{}" };
        };
        h.core.bootstrap = {
            keysUpload: { kind: "keys-upload", id: "boot-upload", body: "{}" },
            signingKeys: { kind: "signing-keys-upload", id: null, body: "{}" },
            signatures: { kind: "signature-upload", id: "sig", body: "{}" },
        };
        let flushing: Promise<unknown> = Promise.resolve();
        // While the identity is being made, a sync's drain starts a key upload of the machine's own.
        h.core.beforeBootstrap = async () => {
            h.core.beforeBootstrap = null;
            h.core.queue = [{ kind: "keys-upload", id: "first-upload", body: "{}" }];
            flushing = h.d.flushRequests();
            await reached.promise;
        };
        const boot = h.d.bootstrapCrossSigning();
        await reached.promise;
        await settled();
        assert.equal(h.sent.filter((r) => r.id === "boot-upload").length, 0, "the bootstrap's upload went while another was in flight");
        release.resolve();
        must(await boot);
        await flushing;
        assert.deepEqual(
            h.sent.filter((r) => r.kind === "keys-upload").map((r) => r.id),
            ["first-upload", "boot-upload"],
        );
    },
    {
        "no wait for the upload in flight": (o) =>
            new (class extends CryptoDriver {
                protected override async sendUploadWaiting(core: CryptoCore, r: OutgoingRequest): Promise<void> {
                    await this.sendRequired(core, r);
                }
            })(o),
    },
);

rule(
    "a failed request is retried once, not once per source",
    async (make) => {
        const h = await setup(make);
        const message = h.core.toDevice();
        h.core.queue = [message];
        let first = true;
        h.respond = (r) => {
            if (r.id === message.id && first) {
                first = false;
                return fail();
            }
            return { ok: true, body: "{}" };
        };
        const a = must(await h.d.flushRequests());
        assert.equal(a.failed, 1);
        // The machine hands it out again, and the driver kept it for a retry: it goes once.
        must(await h.d.flushRequests());
        assert.equal(h.sent.filter((r) => r.id === message.id).length, 2);
        assert.equal(h.core.calls(`markRequestAsSent:${message.id}`), 1);
    },
    {
        "the retry queue and the machine's requests not merged by id": (o) =>
            new (class extends CryptoDriver {
                protected override drainList(handedOut: readonly OutgoingRequest[]): Map<string, OutgoingRequest> {
                    const todo = new Map<string, OutgoingRequest>();
                    for (const r of this.retryQueue.values()) todo.set(`retry:${r.id}`, r);
                    for (const r of handedOut) todo.set(`out:${r.id}`, r);
                    return todo;
                }
            })(o),
    },
);

rule(
    "the second claim of a pair goes in the same drain",
    async (make) => {
        const h = await setup(make);
        const first = h.core.request("keys-claim");
        const second = h.core.request("keys-claim");
        h.core.queue = [first];
        h.core.onMarked = (id) => {
            if (id === first.id) h.core.queue.push(second);
        };
        must(await h.d.flushRequests());
        assert.deepEqual(
            h.sent.filter((r) => r.kind === "keys-claim").map((r) => r.id),
            [first.id, second.id],
        );
    },
    { "one pass per drain": (o) => new CryptoDriver({ ...o, limits: { flushPasses: 1 } }) },
);

// ---------------------------------------------------------------- preparing a room

rule(
    "members' key queries are sent and answered before any claim; a failed query stops the share",
    async (make) => {
        const h = await setup(make);
        await hybridRoom(h);
        h.core.onTrack = (users) => {
            if (users.includes("@bob:test")) h.core.queue.push(h.core.request("keys-query", { device_keys: { "@bob:test": [] } }));
        };
        h.core.log.length = 0;
        must(await h.d.encryptRoomEvent(encryptInput()));
        const query = h.sent.find((r) => r.kind === "keys-query");
        assert.ok(query, "the members' key query was sent");
        const answered = h.core.log.indexOf(`markRequestAsSent:${query.id}`);
        assert.ok(answered >= 0 && answered < h.core.log.indexOf("getMissingSessions"), "the query was answered before the first claim");

        const g = await setup(make);
        await hybridRoom(g);
        g.core.onTrack = (users) => {
            if (users.includes("@bob:test")) g.core.queue.push(g.core.request("keys-query", { device_keys: { "@bob:test": [] } }));
        };
        g.respond = (r) => (r.kind === "keys-query" ? fail() : { ok: true, body: "{}" });
        failed(await g.d.encryptRoomEvent(encryptInput()), "transport-failed");
        assert.equal(g.core.calls("shareRoomKey"), 0);
    },
    {
        "no wait for the key queries": (o) =>
            new (class extends CryptoDriver {
                protected override async queryMembers(core: CryptoCore, members: readonly string[]): Promise<CryptoError | null> {
                    await core.updateTrackedUsers(members);
                    return null;
                }
            })(o),
    },
);

rule(
    "claims until getMissingSessions returns nothing, before the share",
    async (make) => {
        const h = await setup(make);
        await hybridRoom(h);
        const c1 = h.core.request("keys-claim");
        const c2 = h.core.request("keys-claim");
        h.core.claims = [c1, c2, null];
        h.core.log.length = 0;
        const prepared = must(await h.d.prepareRoom(ROOM, ["@bob:test"]));
        assert.equal(prepared.claimRounds, 2);
        const shared = h.core.log.indexOf(`shareRoomKey:${ROOM}`);
        assert.ok(h.core.log.indexOf(`markRequestAsSent:${c2.id}`) >= 0, "the second claim was sent");
        assert.ok(h.core.log.indexOf(`markRequestAsSent:${c2.id}`) < shared, "both claims were answered before the share");
        assert.equal(h.core.calls("getMissingSessions"), 3);
    },
    {
        "one claim only": (o) =>
            new (class extends CryptoDriver {
                protected override async claimLoop(core: CryptoCore, users: readonly string[]): Promise<number> {
                    const claim = await core.getMissingSessions(users);
                    if (claim) await this.sendRequired(core, claim);
                    return claim ? 1 : 0;
                }
            })(o),
    },
);

rule(
    "never encrypts after a share that did not go out",
    async (make) => {
        const h = await setup(make);
        await hybridRoom(h);
        h.core.shareRequests = [h.core.toDevice()];
        h.respond = (r) => (r.kind === "to-device" ? fail() : { ok: true, body: "{}" });
        failed(await h.d.encryptRoomEvent(encryptInput()), "transport-failed");
        assert.equal(h.core.calls("encryptRoomEvent"), 0);
    },
    {
        "share failures ignored": (o) =>
            new (class extends CryptoDriver {
                protected override async sendRequired(core: CryptoCore, r: OutgoingRequest): Promise<void> {
                    await this.sendAndMark(core, r);
                }
            })(o),
    },
);

rule(
    "prepares again once after room-key-not-shared, and only once",
    async (make) => {
        const h = await setup(make);
        await hybridRoom(h);
        h.core.encryptErrors = [new CoreError("room-key-not-shared", "share first")];
        must(await h.d.encryptRoomEvent(encryptInput()));
        assert.equal(h.core.calls("shareRoomKey"), 2);
        assert.equal(h.core.calls("encryptRoomEvent"), 2);

        h.core.log.length = 0;
        h.core.encryptErrors = [1, 2, 3].map(() => new CoreError("room-key-not-shared", "share first"));
        failed(await h.d.encryptRoomEvent(encryptInput()), "room-key-not-shared");
        assert.equal(h.core.calls("encryptRoomEvent"), 2);
    },
    {
        "no second preparation": (o) =>
            new (class extends CryptoDriver {
                protected override retryAfterNotShared(): boolean {
                    return false;
                }
            })(o),
    },
);

// ---------------------------------------------------------------- room settings

rule(
    "room settings are written once",
    async (make) => {
        const h = await setup(make);
        assert.deepEqual(must(await h.d.setRoomEncryption(ROOM, { ...HYBRID, rotation_period_msgs: 100 })), { status: "stored" });
        const again = must(await h.d.setRoomEncryption(ROOM, { ...HYBRID, rotation_period_msgs: 5 }));
        assert.equal(again.status, "kept-stored");
        assert.equal((again as { stored: RoomEncryptionSettings }).stored.rotationPeriodMessages, 100);
        assert.deepEqual(must(await h.d.setRoomEncryption(ROOM, { ...HYBRID, rotation_period_msgs: 100 })), { status: "unchanged" });
        assert.equal(h.core.calls("setRoomEncryption"), 1);
    },
    {
        "settings written every time": (o) =>
            new (class extends CryptoDriver {
                protected override settingsDecision(): null {
                    return null;
                }
            })(o),
    },
);

rule(
    "a room under another algorithm is unsupported for good",
    async (make) => {
        const storage = memoryStorageFactory();
        const params = { ...ALICE, storeName: "unsupported-rooms", passphrase: "p" };
        const h = await setup(make, { storage, params });
        assert.deepEqual(must(await h.d.setRoomEncryption(ROOM, { algorithm: "m.megolm.v1.aes-sha2" })), { status: "unsupported", algorithm: "m.megolm.v1.aes-sha2" });
        // A later event naming the hybrid algorithm does not turn it into a hybrid room.
        assert.equal(must(await h.d.setRoomEncryption(ROOM, HYBRID)).status, "unsupported");
        failed(await h.d.encryptRoomEvent(encryptInput()), "room-unsupported");
        must(await h.d.close());
        // Nor does a restart.
        const again = await setup(make, { storage, params, core: new ScriptedCore() });
        assert.equal(must(await again.d.roomSupport(ROOM)).status, "unsupported");
        assert.equal(h.core.calls("setRoomEncryption") + again.core.calls("setRoomEncryption"), 0);
        must(await again.d.close());
    },
    {
        "the room not marked": (o) =>
            new (class extends CryptoDriver {
                protected override async markUnsupported(): Promise<void> {}
            })(o),
    },
);

// ---------------------------------------------------------------- decryption

const roomEvent = (eventId: string, sender = "@bob:test") => ({
    roomId: ROOM,
    event: { type: "m.room.encrypted", event_id: eventId, sender, origin_server_ts: 1, content: { algorithm: HYBRID_ROOM_ALGORITHM, ciphertext: "x" } },
});

rule(
    "a sender mismatch is tried again once, after the sender's devices are fetched",
    async (make) => {
        const h = await setup(make);
        h.core.decrypt = (_room, _event, attempt) => {
            if (attempt === 0) throw new CoreError("sender-mismatch", "unknown device");
            return decrypted("S", 0);
        };
        const out = must(await h.d.decryptRoomEvent(roomEvent("$a")));
        assert.equal(out.kind, "decrypted");
        assert.ok(h.sent.some((r) => r.kind === "keys-query" && r.body.includes("@bob:test")), "the sender's keys were queried");

        const g = await setup(make);
        g.core.decrypt = () => {
            throw new CoreError("sender-mismatch", "spoofed");
        };
        const refused = must(await g.d.decryptRoomEvent(roomEvent("$b")));
        assert.deepEqual([refused.kind, (refused as { reason?: string }).reason], ["undecryptable", "sender-mismatch"]);
        assert.equal(g.core.calls("decryptRoomEvent"), 2);
    },
    {
        "no retry": (o) =>
            new (class extends CryptoDriver {
                protected override decryptOnce(core: CryptoCore, room: string, text: string) {
                    return core.decryptRoomEvent(room, text);
                }
            })(o),
    },
);

rule(
    "a replayed ciphertext under another event id is reported, across restarts",
    async (make) => {
        const storage = memoryStorageFactory();
        const params = { ...ALICE, storeName: "replays", passphrase: "p" };
        const h = await setup(make, { storage, params });
        h.core.decrypt = () => decrypted("S", 7);
        assert.equal(must(await h.d.decryptRoomEvent(roomEvent("$first"))).kind, "decrypted");
        // The same event again (a re-render) is not a replay.
        assert.equal(must(await h.d.decryptRoomEvent(roomEvent("$first"))).kind, "decrypted");
        const replay = must(await h.d.decryptRoomEvent(roomEvent("$copy")));
        assert.equal(replay.kind, "replay");
        // The client finds the other copy by session and index, and is told which claims to be earlier.
        assert.deepEqual(replay.kind === "replay" && [replay.sessionId, replay.messageIndex, replay.earlierThanFirstSeen, replay.earlierCopy], ["S", 7, false, null]);
        const events = must(await h.d.takeEvents());
        assert.ok(events.some((e) => e.type === "replay-detected" && e.eventId === "$copy" && e.messageIndex === 7));
        must(await h.d.close());

        const core = new ScriptedCore();
        core.decrypt = () => decrypted("S", 7);
        const again = await setup(make, { storage, params, core });
        assert.equal(must(await again.d.decryptRoomEvent(roomEvent("$later"))).kind, "replay");
        must(await again.d.close());
    },
    {
        "no replay record": (o) =>
            new (class extends CryptoDriver {
                protected override async replayCheck() {
                    return { verdict: "first" as const };
                }
            })(o),
    },
);

test("the replay records' event-id digest is keyed by the store passphrase (a server cannot compute it)", async () => {
    const record = async (passphrase: string) => {
        const storage = new MemoryDriverStorage();
        const guard = new ReplayGuard(storage, (await driverKeys(passphrase)).digests);
        assert.equal((await guard.check(ROOM, "S0", 3, "$the-event", 1_000)).verdict, "first");
        const [entry] = [...storage.data.values()];
        return JSON.parse(entry as string) as string;
    };
    const [a1, a2, b] = [await record("passphrase a"), await record("passphrase a"), await record("passphrase b")];
    assert.equal(a1, a2, "the same key gives the same record");
    assert.notEqual(a1, b, "another passphrase gives another digest: the digest depends on the key");
    // Nor is it a plain hash of the event id.
    const plain = await Promise.all([digest("$the-event", 8), digest("$the-event", 43)]);
    for (const p of plain) assert.ok(!a1.includes(p.slice(0, 8)), "the record holds a plain hash of the event id");
});

test("the replay records: a flood of other sessions hides nothing, and the size per session is bounded", async () => {
    const storage = new MemoryDriverStorage();
    const key = (await driverKeys(null)).digests;
    const guard = new ReplayGuard(storage, key);
    assert.equal((await guard.check(ROOM, "S0", 0, "$a", 1_000)).verdict, "first");
    // 2,000 other sessions (one sender rotating every message): nothing is evicted.
    for (let i = 1; i <= 2_000; i++) await guard.check(ROOM, `S${i}`, 0, `$x${i}`, 1_000);
    assert.equal((await guard.check(ROOM, "S0", 0, "$a", 1_000)).verdict, "same", "the same event, re-rendered after the flood");
    assert.equal((await guard.check(ROOM, "S0", 1, "$b", 2_000)).verdict, "first", "a new message in the old session");
    assert.equal((await guard.check(ROOM, "S0", 0, "$copy", 500)).verdict, "replay");
    // A full session (10,000 messages) is 40 records of at most 256 entries; each entry is about 20 characters.
    const full = new ReplayGuard(new MemoryDriverStorage(), key);
    const fullStorage = new MemoryDriverStorage();
    const big = new ReplayGuard(fullStorage, key);
    for (let i = 0; i < MAX_INDEX; i += 1) await big.check(ROOM, "S", i, `$e${i}`, 1_700_000_000_000 + i);
    const bytes = [...fullStorage.data.values()].reduce((n, v) => n + v.length, 0);
    assert.equal(fullStorage.data.size, Math.ceil(MAX_INDEX / BUCKET));
    assert.ok(bytes / MAX_INDEX < 24, `${(bytes / MAX_INDEX).toFixed(1)} bytes per message`);
    assert.equal((await full.check(ROOM, "S", MAX_INDEX, "$past", 1)).verdict, "unverifiable");
});

rule(
    "an index past the records' bound decrypts with the verdict unverifiable, never as recorded",
    async (make) => {
        const h = await setup(make);
        h.core.decrypt = () => decrypted("S", MAX_INDEX + 5);
        const out = must(await h.d.decryptRoomEvent(roomEvent("$far")));
        assert.equal(out.kind, "decrypted");
        assert.equal(out.kind === "decrypted" && out.replayCheck, "unverifiable");
    },
    {
        "the verdict not honoured": (o) =>
            new (class extends CryptoDriver {
                protected override async replayCheck() {
                    return { verdict: "first" as const };
                }
            })(o),
    },
);

rule(
    "a failed replay-record write hands out no plaintext: storage-failed, and the same event decrypts once storage works",
    async (make) => {
        const h = await setup(make);
        h.core.decrypt = () => decrypted("S", 3);
        const store = h.storage.stores.get("(memory)") as MemoryDriverStorage;
        store.failWrites = 1;
        failed(await h.d.decryptRoomEvent(roomEvent("$w")), "storage-failed");
        const out = must(await h.d.decryptRoomEvent(roomEvent("$w")));
        assert.equal(out.kind === "decrypted" && out.replayCheck, "recorded");
    },
    {
        "a write failure swallowed": (o) =>
            new (class extends CryptoDriver {
                protected override async replayCheck(room: string, session: string, index: number, eventId: string, ts: number | null) {
                    return super.replayCheck(room, session, index, eventId, ts).catch(() => ({ verdict: "first" as const }));
                }
            })(o),
    },
);

rule(
    "a share's rotation stays within what the replay records cover",
    async (make) => {
        const h = await setup(make);
        must(await h.d.setRoomEncryption(ROOM, { ...HYBRID, rotation_period_msgs: 50_000 }));
        must(await h.d.prepareRoom(ROOM, ["@bob:test"]));
        assert.equal(h.core.shareSettings[0]?.rotationPeriodMessages, MAX_INDEX);
    },
    {
        "the room's rotation passed as it is": (o) =>
            new (class extends CryptoDriver {
                protected override shareSettings(s: RoomEncryptionSettings): RoomEncryptionSettings {
                    return s;
                }
            })(o),
    },
);

rule(
    "syncs in order: an older or a skipped sync is refused; an initial sync is accepted",
    async (make) => {
        const h = await setup(make);
        must(await h.d.receiveSync(sync(null, "s1")));
        must(await h.d.receiveSync(sync("s1", "s2")));
        const older = failed(await h.d.receiveSync(sync("s1", "s2b")), "sync-out-of-order") as Extract<CryptoError, { code: "sync-out-of-order" }>;
        assert.equal(older.expectedSince, "s2");
        failed(await h.d.receiveSync(sync("s9", "s10")), "sync-out-of-order");
        assert.equal(h.core.calls("receiveSyncChanges"), 2);
        must(await h.d.receiveSync(sync("s2", "s3")));
        must(await h.d.receiveSync(sync(null, "t1")));
    },
    {
        "the stored position ignored": (o) =>
            new (class extends CryptoDriver {
                protected override syncGate(input: SyncInput): CryptoError | null {
                    return super.syncGate(input, null);
                }
            })(o),
    },
);

rule(
    "a sync fed again after its answer was lost gets the same events, from storage, across a restart",
    async (make) => {
        const storage = memoryStorageFactory();
        const params = { ...ALICE, storeName: "lost-answer", passphrase: "p" };
        const event = { kind: "decrypted" as const, event: { type: "org.example.ping", content: { n: 1 } }, sender: "@bob:test", senderDevice: "BOB" };
        const h = await setup(make, { storage, params });
        h.core.syncs = [[event]];
        assert.equal(must(await h.d.receiveSync(sync(null, "s1"))).toDevice.length, 1);
        // The answer never reached the client (the worker was stopped): it feeds the same sync again, in a new instance.
        must(await h.d.close());
        const core = new ScriptedCore();
        const again = await setup(make, { storage, params, core });
        const out = must(await again.d.receiveSync(sync(null, "s1")));
        assert.deepEqual([out.fromStore, out.toDevice.map((e) => e.content)], [true, [{ n: 1 }]]);
        assert.equal(core.calls("receiveSyncChanges"), 0, "the machine did not see it twice");
        must(await again.d.receiveSync(sync("s1", "s2")));
        must(await again.d.close());
    },
    {
        "no stored result": (o) =>
            new (class extends CryptoDriver {
                protected override async storedResult(): Promise<null> {
                    return null;
                }
            })(o),
    },
);

test("a failed write of the sync's result: storage-failed, and the same sync fed again gets the result", async () => {
    const h = await setup(real);
    const event = { kind: "decrypted" as const, event: { type: "org.example.ping", content: { n: 2 } }, sender: "@bob:test", senderDevice: "BOB" };
    h.core.syncs = [[event]];
    const store = h.storage.stores.get("(memory)") as MemoryDriverStorage;
    // The release write fails (the one after the machine's processing).
    h.core.beforeSync = () => {
        store.failWrites = 1;
    };
    failed(await h.d.receiveSync(sync(null, "s1")), "storage-failed");
    h.core.beforeSync = null;
    failed(await h.d.receiveSync(sync("s1", "s2")), "sync-out-of-order");
    const out = must(await h.d.receiveSync(sync(null, "s1")));
    assert.deepEqual([out.fromStore, out.toDevice.length], [true, 1]);
    assert.equal(h.core.calls("receiveSyncChanges"), 1);
});

// ---------------------------------------------------------------- large syncs

const ping = (n: number, extra: Record<string, unknown> = {}) => ({ sender: "@bob:test", type: "org.example.ping", content: { n, ...extra } });
const pings = (count: number) => Array.from({ length: count }, (_, i) => ping(i));
const plain = (e: Record<string, unknown>): CoreToDevice => ({ kind: "plaintext", event: e });

rule(
    "a sync is fed to the machine in slices (by count and by size); device lists and key counts go with the last",
    async (make) => {
        const h = await setup(make);
        h.core.echo = plain;
        const input = { ...sync(null, "s1", pings(1_200)), deviceLists: { changed: ["@bob:test"], left: [] } };
        const out = must(await h.d.receiveSync(input));
        assert.equal(out.toDevice.length, 1_200);
        assert.deepEqual(
            h.core.syncInputs.map((i) => [i.toDevice.length, i.changed.length, i.unusedFallback === null]),
            [
                [500, 0, true],
                [500, 0, true],
                [200, 1, false],
            ],
        );
        // By size: 900 KB events, four to a slice of at most 4 MiB.
        const g = await setup(make);
        g.core.echo = plain;
        const big = Array.from({ length: 9 }, (_, i) => ping(i, { pad: "x".repeat(900_000) }));
        must(await g.d.receiveSync(sync(null, "s1", big)));
        assert.deepEqual(
            g.core.syncInputs.map((i) => i.toDevice.length),
            [4, 4, 1],
        );
    },
    { "one call for the whole sync": (o) => new CryptoDriver({ ...o, limits: { sliceEvents: 1e9, sliceBytes: 1e12 } }) },
);

rule(
    "a worker killed between slices: the same sync fed again resumes, and every event is handed out once",
    async (make) => {
        const storage = memoryStorageFactory();
        const params = { ...ALICE, storeName: "slices", passphrase: "p" };
        // The machine's store: an event it has processed is refused as a duplicate if fed again.
        const machine = new Set<unknown>();
        const echo = (e: Record<string, unknown>): CoreToDevice => {
            const n = (e.content as { n: number }).n;
            if (machine.has(n)) return { kind: "undecryptable", event: e };
            machine.add(n);
            return { kind: "decrypted", event: e, sender: "@bob:test", senderDevice: "BOB" };
        };
        const h = await setup(make, { storage, params });
        h.core.echo = echo;
        const third = deferred();
        h.core.beforeSync = (n) => {
            if (n !== 2) return;
            third.resolve();
            return new Promise<void>(() => undefined); // the worker is killed during the third slice
        };
        const input = sync(null, "s1", pings(1_200));
        void h.d.receiveSync(input);
        await third.promise;
        must(await h.d.close());
        const core = new ScriptedCore();
        core.echo = echo;
        const again = await setup(make, { storage, params, core });
        const out = must(await again.d.receiveSync(input));
        const handed = out.toDevice.map((e) => (e.content as { n: number }).n).sort((a, b) => a - b);
        assert.deepEqual(handed, pings(1_200).map((p) => p.content.n), "every event handed out exactly once");
        assert.equal(
            core.syncInputs.reduce((n, i) => n + i.toDevice.length, 0),
            200,
            "the new machine was given only the slices the old one never stored",
        );
        assert.equal(out.undecryptableToDevice, 0);
        must(await again.d.close());
    },
    {
        "no progress kept between slices": (o) =>
            new (class extends CryptoDriver {
                protected override async keepProgress(): Promise<void> {}
            })(o),
    },
);

/**
 * A driver whose every open (and `recreate()`) gets a new scripted core,
 * all on one machine store (`taken`): an event processed once comes back
 * undecryptable when fed again, as an Olm message does. `stop(core)` stops
 * the module the way a trap does.
 */
let machines = 0;
async function machine(make: Make, storage = memoryStorageFactory()) {
    const name = `machine-${machines++}`;
    const taken = new Set<string>();
    const cores: ScriptedCore[] = [];
    const hooks: {
        before: ((input: CoreSyncInput, core: ScriptedCore) => Promise<void> | void) | null;
        after: ((input: CoreSyncInput, core: ScriptedCore) => Promise<void> | void) | null;
    } = { before: null, after: null };
    const echo = (e: Record<string, unknown>): CoreToDevice => {
        const id = JSON.stringify(e.content);
        if (taken.has(id)) return { kind: "undecryptable", event: e };
        taken.add(id);
        return { kind: "decrypted", event: e, sender: "@bob:test", senderDevice: "BOB" };
    };
    const d = make({
        core: async () => {
            const c = new ScriptedCore();
            c.echo = echo;
            c.beforeSync = (_n, input) => hooks.before?.(input, c);
            c.afterSync = (_n, input) => hooks.after?.(input, c);
            cores.push(c);
            return c;
        },
        transport: { send: async () => ({ ok: true, body: "{}" }) },
        storage,
        recreateAfterStop: true,
    });
    must(await d.open({ ...ALICE, storeName: name, passphrase: "p" }));
    return {
        d,
        name,
        /** The driver's storage of this store. */
        store: () => storage.stores.get(name) as MemoryDriverStorage,
        taken,
        cores,
        hooks,
        storage,
        /** Events the machines were given, in all. */
        fed: () => cores.reduce((n, c) => n + c.syncInputs.reduce((m, i) => m + i.toDevice.length, 0), 0),
        /** The sizes of each feed, in order. */
        feeds: () => cores.flatMap((c) => c.syncInputs.map((i) => i.toDevice.length)),
    };
}

/** A trap in the machine's sync call: the core attributes the stop to it. */
const stop = (core: ScriptedCore): never => {
    core.stopped = "trap (test)";
    core.stoppedCall = "receiveSyncChanges";
    throw new CoreError("module-stopped", "trap (test)");
};
/** A stop the core does not attribute to the sync call (another call's trap; a page timeout or reload looks the same after recreate()). */
const unattributed = (core: ScriptedCore): never => {
    core.stopped = "another call's trap (test)";
    core.stoppedCall = "decryptRoomEvent";
    throw new CoreError("module-stopped", "another call's trap (test)");
};
const has = (input: CoreSyncInput, n: number) => input.toDevice.some((e) => (e as { content: { n?: number } }).content.n === n);
const numbers = (out: SyncOutput) => out.toDevice.map((e) => (e.content as { n: number }).n).sort((a, b) => a - b);
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

/** A driver that keys the feed's progress on the response itself (the round-2 driver): a re-fetch starts again. */
const progressPerResponse: Make = (o) =>
    new (class extends CryptoDriver {
        private response = "";
        protected override async feedSync(...a: Parameters<CryptoDriver["feedSync"]>): ReturnType<CryptoDriver["feedSync"]> {
            const [core, input, digest, dropped, state] = a;
            const fresh = state.progress.since !== null && this.response !== `${input.nextBatch}|${digest}`;
            this.response = `${input.nextBatch}|${digest}`;
            return super.feedSync(core, input, digest, dropped, fresh ? { progress: { ...state.progress, chunks: 0, inFlight: null }, isolation: state.isolation, chunks: [], stored: 0 } : state);
        }
    })(o);

rule(
    "a re-fetch for the same since (a new nextBatch, more events) skips what was fed and hands each event out once",
    async (make) => {
        const m = await machine(make);
        must(await m.d.receiveSync(sync(null, "s0")));
        let refuse = true;
        m.hooks.before = (input) => {
            if (refuse && has(input, 500)) {
                refuse = false;
                throw new CoreError("failed", "the machine refused the slice (test)");
            }
        };
        failed(await m.d.receiveSync(sync("s0", "s1", pings(1_000))), "sync-failed");
        // The client fetches again: the server answers with another nextBatch and 100 more events.
        const out = must(await m.d.receiveSync(sync("s0", "s1-again", pings(1_100))));
        assert.deepEqual(numbers(out), range(0, 1_100), "every event handed out exactly once");
        assert.deepEqual([out.undecryptableToDevice, out.possiblyProcessedToDevice], [0, 0]);
        assert.equal(m.fed(), 500 + 500 + 600, "the slice taken is never fed again");
        // A re-fetch that leaves out events already fed: their results are still handed out.
        const n = await machine(make);
        must(await n.d.receiveSync(sync(null, "s0")));
        refuse = true;
        n.hooks.before = m.hooks.before;
        failed(await n.d.receiveSync(sync("s0", "s1", pings(1_000))), "sync-failed");
        const short = must(await n.d.receiveSync(sync("s0", "s1-short", pings(1_000).slice(500))));
        assert.deepEqual(numbers(short), range(0, 1_000));
    },
    { "progress kept per response": progressPerResponse },
);

rule(
    "a re-fetch after the module stopped and recreate(): each event once, nothing fed twice that the machine took",
    async (make) => {
        const m = await machine(make);
        must(await m.d.receiveSync(sync(null, "s0")));
        let trap = true;
        m.hooks.before = (input, core) => {
            if (trap && has(input, 500)) {
                trap = false;
                stop(core);
            }
        };
        failed(await m.d.receiveSync(sync("s0", "s1", pings(1_000))), "module-stopped");
        must(await m.d.recreate());
        const out = must(await m.d.receiveSync(sync("s0", "s1-again", pings(1_000))));
        assert.deepEqual(numbers(out), range(0, 1_000));
        assert.deepEqual([out.undecryptableToDevice, out.possiblyProcessedToDevice], [0, 0]);
        assert.equal(m.fed(), 500 + 500 + 500);
    },
    { "progress kept per response": progressPerResponse },
);

rule(
    "a stop after the machine stored a slice: fed again, what comes back undecryptable is counted as possibly processed",
    async (make) => {
        // After the machine's write.
        const m = await machine(make);
        let after = true;
        m.hooks.after = (input, core) => {
            if (after && has(input, 0)) {
                after = false;
                stop(core);
            }
        };
        const input = sync(null, "s1", pings(1_200));
        failed(await m.d.receiveSync(input), "module-stopped");
        must(await m.d.recreate());
        const out = must(await m.d.receiveSync(input));
        assert.deepEqual(numbers(out), range(500, 1_200));
        assert.deepEqual([out.possiblyProcessedToDevice, out.undecryptableToDevice], [500, 0], "the 500 the machine took unreported are counted apart");
        // Before the machine's write: nothing is lost.
        const n = await machine(make);
        let before = true;
        n.hooks.before = (i, core) => {
            if (before && has(i, 500)) {
                before = false;
                stop(core);
            }
        };
        failed(await n.d.receiveSync(input), "module-stopped");
        must(await n.d.recreate());
        const whole = must(await n.d.receiveSync(input));
        assert.deepEqual(numbers(whole), range(0, 1_200));
        assert.deepEqual([whole.possiblyProcessedToDevice, whole.undecryptableToDevice], [0, 0]);
    },
    {
        "no in-flight record": (o) =>
            new (class extends CryptoDriver {
                protected override keepProgress(...a: Parameters<CryptoDriver["keepProgress"]>): Promise<void> {
                    return super.keepProgress({ ...a[0], inFlight: null }, a[1], a[2], a[3]);
                }
            })(o),
    },
);

rule(
    "an event's key counts its occurrence: a second identical event after a stop is still fed and handed out",
    async (make) => {
        const m = await machine((o) => make({ ...o, limits: { ...o.limits, sliceEvents: 1 } }));
        let once = true;
        m.hooks.before = (_input, core) => {
            core.echo = plain;
            // The second copy's slice: stopped before the machine sees it.
            if (once && m.feeds().length === 2) {
                once = false;
                stop(core);
            }
        };
        const input = sync(null, "s1", [ping(0), ping(0), ping(1)]);
        failed(await m.d.receiveSync(input), "module-stopped");
        must(await m.d.recreate());
        const out = must(await m.d.receiveSync(input));
        assert.deepEqual(numbers(out), [0, 0, 1], "both identical events handed out");
    },
    {
        "the key ignores the occurrence": (o) =>
            new (class extends CryptoDriver {
                protected override async syncProgress(since: string | null): ReturnType<CryptoDriver["syncProgress"]> {
                    const s = await super.syncProgress(since);
                    // As if each key were the event's digest alone: a fed `#0` makes its `#1` read as fed.
                    const strip = (k: string) => k.replace(/\.\d+$/, "");
                    const twin = (keys: readonly string[]) => keys.flatMap((k) => [k, `${strip(k)}.1`]);
                    return { ...s, chunks: s.chunks.map((c) => ({ ...c, fed: twin(c.fed) })) };
                }
            })(o),
    },
);

rule(
    "an event's key is its canonical JSON: a re-fetch that serializes the same event with its fields in another order skips it",
    async (make) => {
        const m = await machine((o) => make({ ...o, limits: { ...o.limits, sliceEvents: 2 } }));
        let once = true;
        m.hooks.before = (input, core) => {
            if (once && has(input, 2)) {
                once = false;
                stop(core);
            }
        };
        const input = sync(null, "s1", pings(4));
        failed(await m.d.receiveSync(input), "module-stopped");
        must(await m.d.recreate());
        // The server sends the same events again, its JSON fields in another order.
        const reordered = input.toDevice.map((e) => ({ content: e.content, type: e.type, sender: e.sender }));
        const out = must(await m.d.receiveSync({ ...input, nextBatch: "s1-again", toDevice: reordered }));
        assert.deepEqual(numbers(out), [0, 1, 2, 3]);
        assert.deepEqual([out.undecryptableToDevice, out.possiblyProcessedToDevice], [0, 0], "the two fed before were not fed again");
    },
    {
        "the key from JSON.stringify": (o) =>
            new (class extends CryptoDriver {
                protected override async syncProgress(since: string | null): ReturnType<CryptoDriver["syncProgress"]> {
                    const s = await super.syncProgress(since);
                    // A key of the text as sent never matches the reordered text: nothing reads as fed.
                    return { ...s, chunks: s.chunks.map((c) => ({ ...c, fed: c.fed.map((k) => `stringified:${k}`) })) };
                }
            })(o),
    },
);

rule(
    "events in flight at a stop are fed again first, before anything else",
    async (make) => {
        const m = await machine((o) => make({ ...o, limits: { ...o.limits, sliceEvents: 4 } }));
        let once = true;
        m.hooks.after = (input, core) => {
            if (once && has(input, 4)) {
                once = false;
                stop(core);
            }
        };
        const input = sync(null, "s1", pings(12));
        failed(await m.d.receiveSync(input), "module-stopped");
        must(await m.d.recreate());
        must(await m.d.receiveSync(input));
        const first = (m.cores.at(-1) as ScriptedCore).syncInputs[0] as CoreSyncInput;
        assert.deepEqual(
            first.toDevice.map((e) => (e as { content: { n: number } }).content.n),
            [4, 5, 6, 7],
            "the slice in flight goes first",
        );
    },
    {
        "in flight fed last": (o) =>
            new (class extends CryptoDriver {
                protected override feedOrder<T extends { readonly key: string }>(items: readonly T[], unknown: ReadonlySet<string>): T[] {
                    return [...items.filter((x) => !unknown.has(x.key)), ...items.filter((x) => unknown.has(x.key))];
                }
            })(o),
    },
);

rule(
    "drop details are bounded at 32, in what the driver holds and in what it hands out; a sender or type over 255 characters is named null",
    async (make) => {
        const seen: number[] = [];
        const m = await machine((o) => {
            const d = make(o);
            type Spy = (core: unknown, input: unknown, part: { details: unknown[] }, dropped: { details: unknown[] }) => unknown;
            const afterSync = (d as unknown as { afterSync: Spy }).afterSync.bind(d);
            (d as unknown as { afterSync: Spy }).afterSync = (core, input, part, dropped) => {
                seen.push(part.details.length, dropped.details.length);
                return afterSync(core, input, part, dropped);
            };
            return d;
        });
        // 40 malformed (no content) and 40 the machine refuses alone.
        const malformed = Array.from({ length: 40 }, (_, i) => ({ sender: "@bob:test", type: `org.example.broken.${i}` }));
        const refused = Array.from({ length: 40 }, (_, i) => ping(1000 + i));
        m.hooks.before = (input) => {
            if (input.toDevice.some((e) => ((e as { content: { n?: number } }).content?.n ?? 0) >= 1000)) throw new CoreError("failed", "refused (test)");
        };
        const input = sync(null, "s1", [...malformed, ...refused] as unknown as SyncInput["toDevice"]);
        let out: SyncOutput | null = null;
        for (let i = 0; i < 6 && !out; i++) {
            const r = await m.d.receiveSync(input);
            if (r.ok) out = r.value;
        }
        const done = out as SyncOutput;
        assert.deepEqual([done.droppedToDevice.malformed, done.droppedToDevice.refused], [40, 40]);
        assert.equal(done.droppedToDevice.details.length, 32, "what is handed out names 32");
        assert.ok(seen.length > 0 && seen.every((n) => n <= 32), `what the driver holds names at most 32 each (${seen.join(",")})`);
        // The long sender (256 characters) is named null; the type at 255 is kept.
        const m2 = await machine(make);
        m2.hooks.before = (i) => {
            if (i.toDevice.length > 0) throw new CoreError("failed", "refused (test)");
        };
        const long = sync(null, "s1", [{ sender: "@b".padEnd(256, "x"), type: "t".repeat(255), content: { n: 1 } }, { sender: "@b".padEnd(255, "y"), type: "u".repeat(256), content: { n: 2 } }] as SyncInput["toDevice"]);
        let got: SyncOutput | null = null;
        for (let i = 0; i < 6 && !got; i++) {
            const r = await m2.d.receiveSync(long);
            if (r.ok) got = r.value;
        }
        assert.deepEqual(
            (got as SyncOutput).droppedToDevice.details.map((d) => [d.sender?.length ?? null, d.type?.length ?? null]),
            [
                [null, 255],
                [255, null],
            ],
        );
    },
    {},
);

test("the driver's documented defaults are what it uses (README, \"Large syncs\")", () => {
    assert.deepEqual(
        {
            sliceEvents: DEFAULT_LIMITS.sliceEvents,
            sliceBytes: DEFAULT_LIMITS.sliceBytes,
            maxEventBytes: DEFAULT_LIMITS.maxEventBytes,
            isolateAfterFailures: DEFAULT_LIMITS.isolateAfterFailures,
            trapsPerEvent: DEFAULT_LIMITS.trapsPerEvent,
            stopsPerEvent: DEFAULT_LIMITS.stopsPerEvent,
            maxHeldEvents: DEFAULT_LIMITS.maxHeldEvents,
            maxHeldBytes: DEFAULT_LIMITS.maxHeldBytes,
        },
        { sliceEvents: 500, sliceBytes: 4 * 1_048_576, maxEventBytes: 1_048_576, isolateAfterFailures: 3, trapsPerEvent: 2, stopsPerEvent: 8, maxHeldEvents: 50_000, maxHeldBytes: 64 * 1_048_576 },
    );
});

test("an event just over 1 MiB as JSON is dropped as too large, one just under is kept (the default threshold)", async () => {
    const m = await machine(real);
    const sized = (bytes: number, n: number) => {
        const e = { sender: "@bob:test", type: "org.example.big", content: { n, pad: "" } };
        e.content.pad = "a".repeat(bytes - JSON.stringify(e).length);
        assert.equal(JSON.stringify(e).length, bytes);
        return e;
    };
    const out = must(await m.d.receiveSync(sync(null, "s1", [sized(1_048_576, 1), sized(1_048_577, 2)])));
    assert.deepEqual(numbers(out), [1]);
    assert.equal(out.droppedToDevice.tooLarge, 1);
});

rule(
    "a to-device event that stops the module: fed alone after two stops, dropped as trapped after two more; the events before it are kept",
    async (make) => {
        const m = await machine(make);
        m.hooks.before = (input, core) => {
            if (has(input, 5)) stop(core);
        };
        const input = sync(null, "s1", pings(10));
        const codes: string[] = [];
        let out: SyncOutput | null = null;
        for (let i = 0; i < 8 && !out; i++) {
            const r = await m.d.receiveSync(input);
            codes.push(r.ok ? "ok" : r.error.code);
            if (r.ok) out = r.value;
            else if (r.error.code === "module-stopped") must(await m.d.recreate());
        }
        assert.deepEqual(codes, ["module-stopped", "module-stopped", "module-stopped", "module-stopped", "ok"]);
        const done = out as SyncOutput;
        assert.deepEqual(numbers(done), [0, 1, 2, 3, 4, 6, 7, 8, 9]);
        assert.deepEqual([done.undecryptableToDevice, done.possiblyProcessedToDevice], [0, 0]);
        assert.deepEqual(done.droppedToDevice, { tooLarge: 0, malformed: 0, refused: 0, trapped: 1, details: [{ sender: "@bob:test", type: "org.example.ping", reason: "trapped" }] });
    },
    { "never dropped": (o) => new CryptoDriver({ ...o, limits: { stopsPerEvent: 1e9, trapsPerEvent: 1e9 } }) },
);

rule(
    "a lone event is dropped as trapped only after four stops attributed to its own feed; stops from elsewhere never drop it",
    async (make) => {
        // Four stops not attributed to the feed (another call's trap; after recreate() a page timeout or a reload
        // looks the same), as many as drop an event that traps: the lone event is fed again and delivered.
        const m = await machine(make);
        let left = 4;
        m.hooks.before = (input, core) => {
            if (has(input, 0) && left > 0) {
                left -= 1;
                unattributed(core);
            }
        };
        const codes: string[] = [];
        let out: SyncOutput | null = null;
        for (let i = 0; i < 8 && !out; i++) {
            const r = await m.d.receiveSync(sync(null, "s1", pings(1)));
            codes.push(r.ok ? "ok" : r.error.code);
            if (r.ok) out = r.value;
            else must(await m.d.recreate());
        }
        assert.deepEqual(codes, ["module-stopped", "module-stopped", "module-stopped", "module-stopped", "ok"]);
        assert.deepEqual(numbers(out as SyncOutput), [0], "the event is delivered");
        assert.equal((out as SyncOutput).droppedToDevice.trapped, 0);
        // Its own traps: four, as for an event in a larger slice (two in its slice of one, two alone).
        const t = await machine(make);
        t.hooks.before = (input, core) => {
            if (has(input, 0)) stop(core);
        };
        const tcodes: string[] = [];
        let tout: SyncOutput | null = null;
        for (let i = 0; i < 8 && !tout; i++) {
            const r = await t.d.receiveSync(sync(null, "s1", pings(1)));
            tcodes.push(r.ok ? "ok" : r.error.code);
            if (r.ok) tout = r.value;
            else must(await t.d.recreate());
        }
        assert.deepEqual(tcodes, ["module-stopped", "module-stopped", "module-stopped", "module-stopped", "ok"]);
        assert.equal((tout as SyncOutput).droppedToDevice.trapped, 1);
    },
    {
        "every stop counted as the event's own": (o) =>
            new (class extends CryptoDriver {
                protected override keepProgress(...a: Parameters<CryptoDriver["keepProgress"]>): Promise<void> {
                    return super.keepProgress({ ...a[0], inFlightTrap: a[0].inFlight !== null }, a[1], a[2], a[3]);
                }
            })(o),
        "a lone event isolated at its first stop, dropped at its second (round 3)": (o) => new CryptoDriver({ ...o, limits: { stopsPerEvent: 1, trapsPerEvent: 1 } }),
    },
);

rule(
    "a re-fetch that leaves out the events in flight at a stop counts them as possibly processed",
    async (make) => {
        const m = await machine(make, undefined);
        let once = true;
        m.hooks.after = (input, core) => {
            if (once && has(input, 0)) {
                once = false;
                stop(core);
            }
        };
        const input = sync(null, "s1", pings(4));
        failed(await m.d.receiveSync(input), "module-stopped");
        must(await m.d.recreate());
        // The re-fetch no longer carries the four in flight; it carries two new ones.
        const out = must(await m.d.receiveSync({ ...input, nextBatch: "s1-refetched", toDevice: [ping(10), ping(11)] }));
        assert.deepEqual(numbers(out), [10, 11]);
        assert.deepEqual([out.possiblyProcessedToDevice, out.undecryptableToDevice], [4, 0], "the four left out are counted, not lost silently");
    },
    {
        "omitted in-flight events not counted": (o) =>
            new (class extends CryptoDriver {
                protected override async syncProgress(since: string | null): ReturnType<CryptoDriver["syncProgress"]> {
                    const s = await super.syncProgress(since);
                    return { ...s, progress: { ...s.progress, inFlight: null } };
                }
            })(o),
    },
);

/** A trap before the machine took the input: the stop is the sync call's, and nothing of the slice was processed. */
const stopBefore = (core: ScriptedCore): never => stop(core);

test("an event left out at a stop and carried again by a later re-fetch is fed, and its count taken back (the stop after the omission was written)", async () => {
        const m = await machine(real, undefined);
        let first = true;
        let second = true;
        m.hooks.before = (input, core) => {
            if (first && has(input, 0)) {
                first = false;
                stopBefore(core);
            }
            if (second && has(input, 10)) {
                second = false;
                stopBefore(core);
            }
        };
        const input = sync(null, "s1", pings(4));
        failed(await m.d.receiveSync(input), "module-stopped");
        must(await m.d.recreate());
        // A re-fetch without the four (counted as left out, written), stopped on its own new events.
        failed(await m.d.receiveSync({ ...input, nextBatch: "s1-a", toDevice: [ping(10), ping(11)] }), "module-stopped");
        must(await m.d.recreate());
        // A re-fetch that carries the four again: fed, and delivered; the count given when they were left out is taken back.
        const out = must(await m.d.receiveSync({ ...input, nextBatch: "s1-b", toDevice: [...pings(4), ping(10), ping(11)] }));
        assert.deepEqual(numbers(out), [0, 1, 2, 3, 10, 11], "the four left out, then carried again, were fed");
        assert.deepEqual([out.possiblyProcessedToDevice, out.undecryptableToDevice], [0, 0], "counted once: delivered, not also possibly processed");
});

test("an event left out at a stop, where the stop came before the omission was written: carried again, it is fed as in flight and counted once", async () => {
    let stopAtWrite = false;
    let core: ScriptedCore | null = null;
    const make: Make = (o) =>
        new (class extends CryptoDriver {
            protected override keepProgress(...a: Parameters<CryptoDriver["keepProgress"]>): Promise<void> {
                if (stopAtWrite && core) {
                    stopAtWrite = false;
                    // The worker ends during the write: nothing of it lands.
                    core.stopped = "the page timeout ended the worker (test)";
                    return Promise.reject(new CoreError("module-stopped", "the worker ended (test)"));
                }
                return super.keepProgress(...a);
            }
        })(o);
    const m = await machine(make, undefined);
    let first = true;
    m.hooks.before = (input, c) => {
        if (first && has(input, 0)) {
            first = false;
            stopBefore(c);
        }
    };
    const input = sync(null, "s1", pings(4));
    failed(await m.d.receiveSync(input), "module-stopped");
    must(await m.d.recreate());
    core = m.cores.at(-1) as ScriptedCore;
    stopAtWrite = true;
    failed(await m.d.receiveSync({ ...input, nextBatch: "s1-a", toDevice: [ping(10), ping(11)] }), "module-stopped");
    must(await m.d.recreate());
    const out = must(await m.d.receiveSync({ ...input, nextBatch: "s1-b", toDevice: [...pings(4), ping(10), ping(11)] }));
    assert.deepEqual(numbers(out), [0, 1, 2, 3, 10, 11]);
    assert.deepEqual([out.possiblyProcessedToDevice, out.undecryptableToDevice], [0, 0], "never counted: the omission was not written");
});

rule(
    "what a sync not released holds is bounded: past it, sync-unprocessable and the held results cleared; release clears them too",
    async (make) => {
        const m = await machine((o) => make({ ...o, limits: { ...o.limits, maxHeldEvents: 100 } }));
        must(await m.d.receiveSync(sync(null, "s0")));
        const baseline = m.store().data.size;
        // Every re-fetch for the same since brings 20 new events and a new one the machine refuses: the refused
        // slice is isolated, fed alone at the next re-fetch (and held), while the new slice is refused again.
        const bad = (e: unknown) => ((e as { content: { n?: number } }).content.n ?? 0) >= 900;
        m.hooks.before = (input) => {
            if (input.toDevice.some(bad)) throw new CoreError("failed", "refused (test)");
        };
        const codes: string[] = [];
        const events: ReturnType<typeof ping>[] = [];
        for (let round = 0; round < 20; round++) {
            events.push(...range(round * 20, round * 20 + 20).map((n) => ping(n)), ping(900 + round));
            const r = await m.d.receiveSync(sync("s0", `s1-${round}`, [...events]));
            codes.push(r.ok ? "ok" : r.error.code);
            if (!r.ok && r.error.code === "sync-unprocessable") break;
        }
        assert.equal(codes.at(-1), "sync-unprocessable", `the bound ends the growth: ${codes.join(",")}`);
        assert.ok(m.store().data.size <= baseline + 2, `the held results were cleared (${m.store().data.size} entries, ${baseline} before)`);
        // The way out: an initial sync, accepted and released; nothing held after.
        m.hooks.before = null;
        must(await m.d.receiveSync(sync(null, "s9", [ping(5000)])));
        assert.ok(m.store().data.size <= baseline + 2, "released: nothing held");
    },
    { "no bound": (o) => new CryptoDriver({ ...o, limits: { maxHeldEvents: 1e9, maxHeldBytes: 1e12 } }) },
);

test("held results are sealed under the passphrase, and destroy() deletes them", async () => {
    const m = await machine(real);
    m.hooks.before = (input) => {
        if (input.toDevice.some((e) => (e as { content: { n?: number } }).content.n === 7)) throw new CoreError("failed", "refused (test)");
    };
    const r = await m.d.receiveSync(sync(null, "s1", [{ sender: "@bob:test", type: "org.example.secret", content: { n: 1, words: "attack at dawn" } }, ping(7)]));
    assert.equal(!r.ok && r.error.code, "sync-failed");
    const raw = [...m.store().data].join("\n");
    assert.ok(m.store().data.size > 0);
    assert.doesNotMatch(raw, /attack at dawn|org\.example\.secret|sync:chunk|sync:progress/, "nothing held is in the clear");
    must(await m.d.destroy(m.name));
    assert.equal(m.storage.stores.has(m.name), false, "destroy() deleted the driver's storage, held results included");
});

rule(
    "only the machine's refusals count toward isolation, and only the refused slice is fed one event at a time",
    async (make) => {
        const m = await machine(make);
        let stopOnce = false;
        m.hooks.before = (input, core) => {
            if (!has(input, 700)) return;
            if (stopOnce) {
                stopOnce = false;
                stop(core);
            }
            throw new CoreError("failed", "the machine refused the event (test)");
        };
        const input = sync(null, "s1", pings(1_200));
        const codes: string[] = [];
        const step = async () => {
            const r = await m.d.receiveSync(input);
            codes.push(r.ok ? "ok" : r.error.code);
            return r;
        };
        await step(); // refused (1)
        stopOnce = true;
        await step(); // a stop: not a refusal
        must(await m.d.recreate());
        m.store().failWrites = 1;
        await step(); // a storage failure: not a refusal
        await step(); // refused (2)
        const before = m.feeds().length;
        await step(); // refused (3): from here the refused slice goes one event at a time
        const last = await step();
        assert.deepEqual(codes, ["sync-failed", "module-stopped", "storage-failed", "sync-failed", "sync-failed", "ok"]);
        assert.ok(last.ok);
        const out = (last as { value: SyncOutput }).value;
        assert.deepEqual(numbers(out), range(0, 1_200).filter((n) => n !== 700));
        assert.equal(out.droppedToDevice.refused, 1);
        // The last call: the refused slice's 500 events one by one, then the last slice whole, then the lists.
        const lastFeeds = m.feeds().slice(before + 1);
        assert.deepEqual([lastFeeds.length, lastFeeds.filter((n) => n === 1).length, lastFeeds.at(-2), lastFeeds.at(-1)], [502, 500, 200, 0]);
    },
    { "every failure counts": (o) => new CryptoDriver({ ...o, limits: { isolateAfterFailures: 1 } }) },
);

test("a to-device event too large, not an event, or not Unicode is dropped, counted and named; the sync goes on", async () => {
    const h = await setup(real);
    h.core.echo = plain;
    const huge = ping(1, { pad: "x".repeat(2 * 1_048_576) });
    const lone = { sender: "@carol:test", type: "org.example.text", content: { body: "a\ud800b" } };
    const out = must(await h.d.receiveSync(sync(null, "s1", [huge, { type: 1 } as unknown as SyncInput["toDevice"][number], lone, ping(2)])));
    assert.deepEqual([out.nextBatch, out.toDevice.length], ["s1", 1]);
    assert.deepEqual(out.droppedToDevice, {
        tooLarge: 1,
        malformed: 2,
        refused: 0,
        trapped: 0,
        details: [
            { sender: "@bob:test", type: "org.example.ping", reason: "too-large" },
            { sender: null, type: null, reason: "malformed" },
            { sender: "@carol:test", type: "org.example.text", reason: "lone-surrogate" },
        ],
    });
    assert.equal(h.core.syncInputs.flatMap((i) => i.toDevice).length, 1, "only the event that fits reached the machine");
});

rule(
    "a slice the machine keeps refusing is fed event by event after three failures, and the event refused alone is dropped",
    async (make) => {
        const h = await setup(make);
        h.core.echo = plain;
        h.core.beforeSync = (_n, input) => {
            if (input.toDevice.some((e) => ((e as { content: { poison?: boolean } }).content).poison)) throw new CoreError("failed", "the machine refused the batch");
        };
        const events = [...pings(5), ping(5, { poison: true }), ...pings(4).map((p) => ping(p.content.n + 6))];
        const input = sync(null, "s1", events);
        for (let i = 0; i < 3; i++) failed(await h.d.receiveSync(input), "sync-failed");
        const out = must(await h.d.receiveSync(input));
        assert.deepEqual([out.toDevice.length, out.droppedToDevice.refused], [9, 1]);
    },
    { "never isolated": (o) => new CryptoDriver({ ...o, limits: { isolateAfterFailures: 1e9 } }) },
);

rule(
    "a sync that fails even event by event answers sync-unprocessable (not sync-failed), and an initial sync is the way out",
    async (make) => {
        const h = await setup(make);
        h.core.echo = plain;
        must(await h.d.receiveSync(sync(null, "s1", [ping(1)])));
        // The machine refuses this sync's device lists, whatever events come with them.
        h.core.beforeSync = (_n, input) => {
            if (input.changed.includes("@poison:test")) throw new CoreError("failed", "the machine refused the device lists");
        };
        const stuck = { ...sync("s1", "s2", [ping(2)]), deviceLists: { changed: ["@poison:test"], left: [] } };
        const codes: string[] = [];
        for (let i = 0; i < 5; i++) {
            const r = await h.d.receiveSync(stuck);
            codes.push(r.ok ? "ok" : r.error.code);
        }
        assert.deepEqual(codes, ["sync-failed", "sync-failed", "sync-failed", "sync-unprocessable", "sync-unprocessable"]);
        // The event went through on its own in the fourth attempt; the fifth fed only the lists again.
        const fedTwo = h.core.syncInputs.filter((i) => i.toDevice.some((e) => (e as { content: { n?: number } }).content.n === 2)).length;
        assert.equal(fedTwo, 4, "three refused batches and one isolated feed: never fed again once the machine took it");
        // Starting over: what the abandoned sync's isolated feed handed back is not lost.
        const restart = must(await h.d.receiveSync(sync(null, "t1")));
        assert.equal(restart.nextBatch, "t1");
        assert.deepEqual(restart.toDevice.map((e) => e.content), [{ n: 2 }]);
        assert.equal(must(await h.d.receiveSync(sync("t1", "t2"))).nextBatch, "t2");
    },
    {
        "the same code for both": (o) =>
            new (class extends CryptoDriver {
                protected override syncFailed(s: SyncInput, e: CryptoError): Result<SyncOutput> {
                    return super.syncFailed(s, e, false);
                }
            })(o),
    },
);

rule(
    "an initial sync is always accepted: after a failure, and once the server forgot the position (M_UNKNOWN_POS)",
    async (make) => {
        const h = await setup(make);
        must(await h.d.receiveSync(sync(null, "s1")));
        must(await h.d.receiveSync(sync("s1", "s2")));
        h.core.syncs = [new CoreError("failed", "the store refused the write")];
        failed(await h.d.receiveSync(sync("s2", "s3")), "sync-failed");
        failed(await h.d.receiveSync(sync("s9", "s10")), "sync-out-of-order");
        // Starting over: the server answered M_UNKNOWN_POS, or the client gives up on the failing sync.
        assert.equal(must(await h.d.receiveSync(sync(null, "t1"))).nextBatch, "t1");
        assert.equal(must(await h.d.receiveSync(sync("t1", "t2"))).nextBatch, "t2");
    },
    {
        "a failed sync blocks an initial one": (o) =>
            new (class extends CryptoDriver {
                protected override syncGate(s: SyncInput, p: Parameters<CryptoDriver["syncGate"]>[1]): CryptoError | null {
                    if (this.failedSince && this.failedSince.since !== s.since) return { code: "sync-out-of-order", message: "control", expectedSince: this.failedSince.since };
                    return super.syncGate(s, p);
                }
            })(o),
    },
);

rule(
    "a sync at the same position with other contents is processed, not answered from storage",
    async (make) => {
        const h = await setup(make);
        h.core.echo = plain;
        must(await h.d.receiveSync(sync(null, "s1")));
        // The server answered with the same token twice (nothing happened, then something did).
        must(await h.d.receiveSync(sync("s1", "s1")));
        const out = must(await h.d.receiveSync(sync("s1", "s1", [ping(7)])));
        assert.deepEqual([out.fromStore, out.toDevice.map((e) => e.content)], [false, [{ n: 7 }]]);
    },
    {
        "matched by position only": (o) =>
            new (class extends CryptoDriver {
                protected override syncDigest(): Promise<string> {
                    return Promise.resolve("same");
                }
            })(o),
    },
);

rule(
    "a kept to-device event is handed to the client once, across restarts",
    async (make) => {
        const storage = memoryStorageFactory();
        const params = { ...ALICE, storeName: "to-device", passphrase: "p" };
        const event = { kind: "decrypted" as const, event: { type: "org.example.ping", content: { n: 1 } }, sender: "@bob:test", senderDevice: "BOB" };
        const h = await setup(make, { storage, params });
        h.core.syncs = [[event], [event]];
        assert.equal(must(await h.d.receiveSync(sync(null, "s1"))).toDevice.length, 1);
        assert.equal(must(await h.d.receiveSync(sync("s1", "s2"))).toDevice.length, 0);
        must(await h.d.close());
        const core = new ScriptedCore();
        core.syncs = [[event]];
        const again = await setup(make, { storage, params, core });
        assert.equal(must(await again.d.receiveSync(sync("s2", "s3"))).toDevice.length, 0);
        must(await again.d.close());
    },
    {
        "no dedupe": (o) =>
            new (class extends CryptoDriver {
                protected override dedupeToDevice(events: readonly ClientToDeviceEvent[], window: readonly string[]) {
                    return { events: [...events], window };
                }
            })(o),
    },
);

test("plaintext to-device events are never merged, even with identical content", async () => {
    const h = await setup(real);
    const event = { kind: "plaintext" as const, event: { sender: "@bob:test", type: "org.example.ping", content: { n: 1 } } };
    h.core.syncs = [[event, event], [event]];
    assert.equal(must(await h.d.receiveSync(sync(null, "s1"))).toDevice.length, 2);
    assert.equal(must(await h.d.receiveSync(sync("s1", "s2"))).toDevice.length, 1);
});

rule(
    "a response body that is not a JSON object is a failure, never handed to the machine",
    async (make) => {
        const h = await setup(make);
        const message = h.core.toDevice();
        h.core.queue = [message];
        h.respond = () => ({ ok: true, body: "[1]" });
        const report = must(await h.d.flushRequests());
        assert.equal(report.failed, 1);
        assert.equal(h.core.calls(`markRequestAsSent:${message.id}`), 0);
    },
    {
        "any body accepted": (o) =>
            new (class extends CryptoDriver {
                protected override isAnswer(): boolean {
                    return true;
                }
            })(o),
    },
);

rule(
    "one share at a time per room",
    async (make) => {
        const h = await setup(make);
        await hybridRoom(h);
        let inShare = 0;
        let most = 0;
        h.core.shareGate = async () => {
            inShare += 1;
            most = Math.max(most, inShare);
            // Held across several turns, long enough for a second preparation to reach its share.
            await settled(10);
            inShare -= 1;
        };
        const [a, b] = await Promise.all([h.d.encryptRoomEvent(encryptInput()), h.d.encryptRoomEvent(encryptInput())]);
        must(a);
        must(b);
        assert.equal(most, 1, "two shares in one room at once");
    },
    {
        "no room queue": (o) =>
            new (class extends CryptoDriver {
                protected override inRoom<T>(_room: string, fn: () => Promise<T>): Promise<T> {
                    return fn();
                }
            })(o),
    },
);

rule(
    "decrypt-only sends nothing and writes nothing to the driver's storage",
    async (make) => {
        const storage = memoryStorageFactory();
        const params = { ...ALICE, storeName: "shared", passphrase: "p" };
        const main = await setup(real, { storage, params });
        main.core.decrypt = () => decrypted("S", 1);
        must(await main.d.setRoomEncryption(ROOM, HYBRID));
        must(await main.d.decryptRoomEvent(roomEvent("$seen")));
        const store = storage.stores.get("shared") as MemoryDriverStorage;
        const before = JSON.stringify([...store.data]);
        const core = new ScriptedCore();
        core.decrypt = (_room, event) => decrypted("S", JSON.parse(event).event_id === "$seen" ? 1 : 2);
        const sent: OutgoingRequest[] = [];
        const reader = make({ core: async () => core, transport: { send: async (r) => (sent.push(r), { ok: true, body: "{}" }) }, storage, recreateAfterStop: true });
        assert.equal(must(await reader.open({ ...params, mode: "decrypt-only" })).mode, "decrypt-only");
        failed(await reader.receiveSync(sync("s1", "s2")), "read-only");
        failed(await reader.encryptRoomEvent(encryptInput()), "read-only");
        failed(await reader.flushRequests(), "read-only");
        failed(await reader.bootstrapCrossSigning(), "read-only");
        const seen = must(await reader.decryptRoomEvent(roomEvent("$seen")));
        assert.equal(seen.kind === "decrypted" && seen.replayCheck, "same");
        const unseen = must(await reader.decryptRoomEvent(roomEvent("$new")));
        assert.equal(unseen.kind === "decrypted" && unseen.replayCheck, "not-recorded");
        assert.deepEqual(sent, [], "decrypt-only sent a request");
        assert.equal(JSON.stringify([...store.data]), before, "decrypt-only wrote to the storage");
        must(await reader.close());
        must(await main.d.close());
    },
    {
        "the mode not enforced": (o) =>
            new (class extends CryptoDriver {
                protected override writable(): void {}
            })(o),
    },
);

test("decrypt-only: the transport is shut behind the methods too, whatever reaches it (the request loop, and the send itself)", async () => {
    const storage = memoryStorageFactory();
    const params = { ...ALICE, storeName: "shut", passphrase: "p" };
    const main = await setup(real, { storage, params });
    must(await main.d.close());
    // A path past the methods' own refusal: the request loop called directly.
    class Reader extends CryptoDriver {
        drain() {
            return this.flush(this.core as CryptoCore);
        }
        sendOne(r: OutgoingRequest) {
            return this.sendAndMark(this.core as CryptoCore, r);
        }
    }
    const core = new ScriptedCore();
    core.queue = [core.toDevice(), core.request("keys-upload"), core.request("keys-query")];
    const sent: OutgoingRequest[] = [];
    const reader = new Reader({ core: async () => core, transport: { send: async (r) => (sent.push(r), { ok: true, body: "{}" }) }, storage, recreateAfterStop: true });
    must(await reader.open({ ...params, mode: "decrypt-only" }));
    await reader.drain();
    assert.deepEqual(sent, [], "a decrypt-only process sent a request (the request loop)");
    // Each layer on its own: the send itself refuses too.
    for (const r of [core.toDevice(), core.request("keys-upload"), core.request("keys-query")]) {
        const res = await reader.sendOne(r);
        assert.equal(res.ok, false);
    }
    assert.deepEqual(sent, [], "a decrypt-only process sent a request (the send itself)");
    assert.equal(core.log.filter((l) => l.startsWith("markRequestAsSent")).length, 0);
    must(await reader.close());
});

test("decrypt-only refuses a store the main process never opened", async () => {
    const storage = memoryStorageFactory();
    const d = new CryptoDriver({ core: async () => new ScriptedCore(), transport: { send: async () => ({ ok: true, body: "{}" }) }, storage, recreateAfterStop: true });
    failed(await d.open({ ...ALICE, storeName: "never", passphrase: "p", mode: "decrypt-only" }), "store-unavailable");
});

// ---------------------------------------------------------------- prekeys

rule(
    "retirement only when health asks or after a named restore; problems surfaced",
    async (make) => {
        const h = await setup(make);
        failed(await h.d.retireAfterRestore({ afterKnownRestore: false }), "retirement-not-needed");
        assert.equal(h.core.calls("retireAfterRestore"), 0);

        h.core.health = { ...h.core.health, waitingReports: 3 };
        must(await h.d.receiveSync(sync(null, "s1")));
        const stuck = must(await h.d.takeEvents()).find((e) => e.type === "prekey-health") as { health: PrekeyHealthReport } | undefined;
        assert.ok(stuck?.health.problems.includes("upload-stuck"), "an upload stuck is reported");

        h.core.health = { ...h.core.health, waitingReports: 0, needsRetirement: true };
        must(await h.d.receiveSync(sync("s1", "s2")));
        assert.equal(h.core.calls("retireAfterRestore:false"), 1, "retired when health asked");
        assert.ok(must(await h.d.takeEvents()).some((e) => e.type === "prekeys-retired"));

        must(await h.d.retireAfterRestore({ afterKnownRestore: true }));
        assert.equal(h.core.calls("retireAfterRestore:true"), 1);
    },
    {
        "retirement always allowed": (o) =>
            new (class extends CryptoDriver {
                protected override retirementAllowed(): boolean {
                    return true;
                }
            })(o),
        "health not read after a sync": (o) =>
            new (class extends CryptoDriver {
                protected override async checkHealth(): Promise<void> {}
            })(o),
    },
);

// ---------------------------------------------------------------- identities

rule(
    "a share stopped by an identity change is a typed result naming the users; acknowledging resumes",
    async (make) => {
        const h = await setup(make);
        await hybridRoom(h);
        h.core.identities.set("@bob:test", { own: false, masterKey: "M2", verified: false, needsApproval: true, verificationViolation: false });
        h.core.identities.set("@carol:test", { own: false, masterKey: "C1", verified: true, needsApproval: false, verificationViolation: true });
        h.core.shareErrors = [new CoreError("identity-changed", "one or more users that were verified have changed their identity")];
        const e = failed(await h.d.encryptRoomEvent(encryptInput(["@bob:test", "@carol:test"])), "identity-needs-acknowledgement");
        assert.deepEqual((e as unknown as { users: string[] }).users, ["@bob:test", "@carol:test"]);
        assert.equal(must(await h.d.identityState("@carol:test")).kind, "changed");

        assert.equal(must(await h.d.acknowledgeIdentityChange("@bob:test")).action, "pinned");
        assert.equal(must(await h.d.acknowledgeIdentityChange("@carol:test")).action, "withdrawn");
        assert.equal(h.core.calls("withdrawVerification:@carol:test"), 1);
        must(await h.d.encryptRoomEvent(encryptInput(["@bob:test", "@carol:test"])));
    },
    {
        "identity failures not typed": (o) =>
            new (class extends CryptoDriver {
                protected override async shareFailure(_core: CryptoCore, _members: readonly string[], e: unknown): Promise<CryptoError> {
                    return this.failure(e);
                }
            })(o),
    },
);

// ---------------------------------------------------------------- a stopped module

rule(
    "a stopped module is dead: every call answers module-stopped without reaching it, until recreate()",
    async (make) => {
        let opened = 0;
        const cores: ScriptedCore[] = [];
        const d = make({
            core: async () => {
                opened += 1;
                const c = new ScriptedCore();
                cores.push(c);
                return c;
            },
            transport: { send: async () => ({ ok: true, body: "{}" }) },
            storage: memoryStorageFactory(),
            recreateAfterStop: true,
        });
        must(await d.open(ALICE));
        const core = cores[0] as ScriptedCore;
        core.stopped = "trap (test)";
        failed(await d.flushRequests(), "module-stopped");
        const reached = core.log.length;
        failed(await d.prekeyHealth(), "module-stopped");
        failed(await d.receiveSync(sync(null, "s1")), "module-stopped");
        failed(await d.encryptRoomEvent(encryptInput()), "module-stopped");
        assert.equal(core.log.length, reached, "a call reached the stopped module");
        const health = must(await d.health());
        assert.equal(health.moduleStopped, true);
        assert.ok(must(await d.takeEvents()).some((e) => e.type === "module-stopped"));
        must(await d.recreate());
        assert.equal(opened, 2);
        must(await d.flushRequests());
    },
    {
        "not marked dead": (o) =>
            new (class extends CryptoDriver {
                protected override markDead(): void {}
            })(o),
    },
);

test("a realm that cannot reload the module answers recreate() with restartRealm", async () => {
    const h = await setup(real, { recreateAfterStop: false });
    h.core.stopped = "trap (test)";
    failed(await h.d.flushRequests(), "module-stopped");
    const e = failed(await h.d.recreate(), "module-stopped");
    assert.equal((e as { restartRealm: boolean }).restartRealm, true);
});

test("one machine per store in a realm", async () => {
    const storage = memoryStorageFactory();
    const params = { ...ALICE, storeName: "single", passphrase: "p" };
    const first = await setup(real, { storage, params });
    const second = new CryptoDriver({ core: async () => new ScriptedCore(), transport: { send: async () => ({ ok: true, body: "{}" }) }, storage, recreateAfterStop: true });
    failed(await second.open(params), "store-in-use");
    must(await first.d.close());
    must(await second.open(params));
    must(await second.close());
});

test("arguments are checked before anything reaches the core", async () => {
    const h = await setup(real);
    h.core.log.length = 0;
    const bad: [string, Promise<Result<unknown>>][] = [
        ["roomId", h.d.prepareRoom("not-a-room", [])],
        ["members[0]", h.d.prepareRoom(ROOM, ["bob"])],
        ["content", h.d.encryptRoomEvent({ ...encryptInput(), content: { f: undefined } as unknown as Record<string, unknown> })],
        ["event.sender", h.d.decryptRoomEvent({ roomId: ROOM, event: { ...roomEvent("$x").event, sender: 42 } })],
        ["afterKnownRestore", h.d.retireAfterRestore({ afterKnownRestore: "yes" as unknown as boolean })],
        ["nextBatch", h.d.receiveSync({ ...sync(null, "s1"), nextBatch: 5 as unknown as string })],
        ["userId", h.d.identityState("@bob")],
        // A port past 65535 (the server-name grammar allows 1 to 5 digits; a port is at most 65535).
        ["userId", h.d.identityState("@bob:b.test:99999")],
        // Lone UTF-16 surrogates (not Unicode: they cannot be encoded as UTF-8 for the machine).
        ["roomId", h.d.prepareRoom("!q\ud800:x.test", [])],
        ["roomId", h.d.prepareRoom("!q\udc00:x.test", [])],
    ];
    for (const [argument, call] of bad) {
        const e = failed(await call, "invalid-argument");
        assert.equal((e as { argument: string }).argument, argument);
    }
    assert.deepEqual(h.core.log, []);
    // Controls for the checks just above: the same ids, well-formed and with a real port, pass validation.
    must(await h.d.identityState("@bob:b.test:65535"));
    failed(await h.d.prepareRoom("!q\ud83d\ude00:x.test", []), "room-not-encrypted");
});

// ---------------------------------------------------------------- identity, errors, deletion

test("a changed identity carries the master key last accepted here", async () => {
    const h = await setup(real);
    h.core.identities.set("@bob:test", { own: false, masterKey: "M1", verified: false, needsApproval: false, verificationViolation: false });
    assert.equal(must(await h.d.identityState("@bob:test")).kind, "pinned");
    h.core.identities.set("@bob:test", { own: false, masterKey: "M2", verified: false, needsApproval: true, verificationViolation: false });
    const changed = must(await h.d.identityState("@bob:test"));
    assert.deepEqual(changed.kind === "changed" && [changed.previousMasterKey, changed.masterKey, changed.was], ["M1", "M2", "pinned"]);
    must(await h.d.acknowledgeIdentityChange("@bob:test"));
    assert.equal(must(await h.d.identityState("@bob:test")).kind, "pinned");
    h.core.identities.set("@bob:test", { own: false, masterKey: "M3", verified: false, needsApproval: true, verificationViolation: false });
    const again = must(await h.d.identityState("@bob:test"));
    assert.equal(again.kind === "changed" && again.previousMasterKey, "M2");
});

test("an unexpected failure is named by its kind only: no text from the crypto module reaches the client", async () => {
    const h = await setup(real);
    for (const thrown of [new CoreError("failed", "upstream says: the plaintext was 'attack at dawn'"), new Error("upstream says: the plaintext was 'attack at dawn'")]) {
        h.core.decrypt = () => {
            throw thrown;
        };
        const e = failed(await h.d.decryptRoomEvent(roomEvent("$x")), "internal");
        assert.doesNotMatch(e.message, /dawn|plaintext|upstream/);
    }
    h.core.syncs = [new CoreError("failed", "a store error quoting 'attack at dawn'")];
    const s = failed(await h.d.receiveSync(sync(null, "s1")), "sync-failed");
    assert.doesNotMatch(s.message, /dawn/);
});

const ownIdentity = (masterKey: string) => ({ own: true, masterKey, verified: false, needsApproval: false, verificationViolation: false });


/**
 * The gate, written out again here (not imported): a row changed in the
 * source without changing this one fails, and so does a method added to
 * the port without a row.
 */
const EXPECTED_UNACCEPTED_POLICY: Record<string, "allowed" | "refused"> = {
    open: "allowed",
    close: "allowed",
    destroy: "allowed",
    health: "allowed",
    recreate: "allowed",
    receiveSync: "allowed",
    flushRequests: "allowed",
    setRoomEncryption: "allowed",
    roomSupport: "allowed",
    prepareRoom: "refused",
    encryptRoomEvent: "refused",
    discardRoomKey: "allowed",
    setRefusedUsers: "allowed",
    decryptRoomEvent: "allowed",
    userDevices: "allowed",
    identityState: "allowed",
    acknowledgeIdentityChange: "refused",
    withdrawVerification: "refused",
    crossSigningStatus: "allowed",
    bootstrapCrossSigning: "allowed",
    startVerification: "refused",
    acceptVerification: "refused",
    startSas: "refused",
    acceptSas: "refused",
    confirmSas: "refused",
    rejectSas: "allowed",
    cancelVerification: "allowed",
    showQrCode: "refused",
    scanQrCode: "refused",
    confirmQrScanned: "refused",
    verification: "allowed",
    verifications: "allowed",
    prekeyHealth: "allowed",
    retireAfterRestore: "refused",
    takeEvents: "allowed",
};

const ALICE_STORE = () => ({ ...ALICE, storeName: `own-${machines++}`, passphrase: "p" });

test("the driver's replay records use the store's own digest key: one event, two passphrases, two digests, each the keyed digest of its store", async () => {
    const digests: string[] = [];
    for (const passphrase of ["p-one", "p-two"]) {
        const params = { ...ALICE, storeName: `replay-key-${machines++}`, passphrase };
        const storage = memoryStorageFactory();
        const h = await setup(real, { params, storage });
        h.core.decrypt = () => decrypted("S", 3);
        must(await h.d.decryptRoomEvent(roomEvent("$same")));
        const keys = await driverKeys(passphrase);
        const bucket = await new SealedDriverStorage(await storage.open(params.storeName), keys).get(`replay:${ROOM}\u0001S\u00010`);
        const stored = typeof bucket === "string" ? (bucket.split(":")[1] ?? "") : "";
        assert.ok(stored.length > 0, "the record was written");
        assert.equal(stored, await keyedDigest(keys.digests, "$same", stored.length), "the digest under this store's key");
        digests.push(stored);
    }
    assert.notEqual(digests[0], digests[1]);
});

test("the own-keys answer is untrusted: one that is not a JSON object fails the read (nothing uploaded); a master key that is not an object reads as none", async () => {
    for (const body of ["[]", "null", "not json", "\"text\""]) {
        const { h } = await unaccepted();
        let queries = 0;
        // The bootstrap's own read of the server is its second own-keys query.
        h.respond = (r) => (r.kind === "keys-query" && ++queries === 2 ? { ok: true, body } : serverAnswer(h.core, r));
        const e = failed(await h.d.bootstrapCrossSigning(), "transport-failed");
        assert.equal((e as { request: string | null }).request, "keys-query", body);
        assert.deepEqual(signingUploadsOf(h), ["NEW-1"], `${body}: nothing uploaded on an answer that is not one`);
    }
    for (const master of ["text", 7, ["k"], null, { keys: { "ed25519:X": 7 } }]) {
        const { h } = await unaccepted();
        let queries = 0;
        h.respond = (r) => {
            if (r.kind === "signing-keys-upload") return { ok: true, body: "{}" };
            return r.kind === "keys-query" && ++queries === 2 ? { ok: true, body: JSON.stringify({ master_keys: { "@alice:test": master } }) } : serverAnswer(h.core, r);
        };
        must(await h.d.bootstrapCrossSigning());
        assert.deepEqual(signingUploadsOf(h), ["NEW-1", "NEW-1"], `${JSON.stringify(master)}: read as no identity, the same keys sent`);
    }
});

/** A first identity (NEW-1) whose upload the server refused: the machine holds keys the server never saw. */
async function unaccepted(make: Make = real, params: OpenParams = ALICE_STORE(), storage = memoryStorageFactory(), core?: ScriptedCore) {
    const h = await setup(make, { params, storage, core });
    h.core.bootstrap = {
        keysUpload: null,
        signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1") },
        signatures: { kind: "signature-upload", id: "sig", body: "{}" },
    };
    h.respond = (r) => (r.kind === "signing-keys-upload" ? fail("the upload did not go through") : serverAnswer(h.core, r));
    const e = failed(await h.d.bootstrapCrossSigning(), "transport-failed");
    assert.equal((e as { request: string | null }).request, "signing-keys-upload");
    h.respond = (r) => serverAnswer(h.core, r);
    const state = must(await h.d.crossSigningStatus());
    const held: HeldIdentity = state.heldIdentity;
    assert.deepEqual([state.status, held, h.core.heldMaster], ["needs-bootstrap", "unaccepted", "NEW-1"]);
    return { h, params, storage };
}

const signingUploadsOf = (h: Harness) => h.sent.filter((r) => r.kind === "signing-keys-upload").map((r) => Object.values((JSON.parse(r.body) as { master_key: { keys: Record<string, string> } }).master_key.keys)[0]);

const GATE_MESSAGE = /this device's identity is not on the server yet: (\w+) waits until bootstrapCrossSigning has uploaded it/;

describe("the device acts only on an identity the server holds (one row per port method)", () => {
    test("the source's table has exactly one row per port method, each as specified here", () => {
        assert.deepEqual(Object.keys(UNACCEPTED_IDENTITY_POLICY).sort(), [...PORT_METHODS].sort(), "a method without a row (or a row without a method)");
        assert.deepEqual(Object.keys(EXPECTED_UNACCEPTED_POLICY).sort(), [...PORT_METHODS].sort(), "this test's table is missing a method: add its row, with a reason in the source");
        for (const method of PORT_METHODS) assert.equal(UNACCEPTED_IDENTITY_POLICY[method], EXPECTED_UNACCEPTED_POLICY[method], method);
    });

    test("while the identity is not accepted, every method behaves as its row says: a refused one reaches nothing (no machine call, no request)", async () => {
        for (const method of PORT_METHODS) {
            const { h } = await unaccepted();
            const calls = h.core.log.length;
            const sent = h.sent.length;
            const call = (h.d as unknown as Record<string, () => Promise<Result<unknown>>>)[method] as () => Promise<Result<unknown>>;
            const r = await call.call(h.d);
            const refused = !r.ok && r.error.code === "own-identity-not-ready" && GATE_MESSAGE.test(r.error.message);
            assert.equal(refused ? "refused" : "allowed", EXPECTED_UNACCEPTED_POLICY[method], `${method}: ${JSON.stringify(r)}`);
            if (refused) {
                const e = (r as { error: CryptoError & { reason?: OwnIdentityNotReadyReason } }).error;
                assert.deepEqual([e.reason, GATE_MESSAGE.exec(e.message)?.[1]], ["identity-not-accepted", method], "the answer names the reason and the method");
                assert.deepEqual([h.core.log.length, h.sent.length], [calls, sent], `${method}: refused before reaching the machine or the transport`);
            }
        }
    });

    test("a method with no row is refused (the allow-list is closed by default)", async () => {
        const { h } = await unaccepted();
        const gated = (h.d as unknown as { gated(m: string): CryptoError | null }).gated.bind(h.d);
        assert.equal(gated("aMethodAddedLater")?.code, "own-identity-not-ready");
        assert.equal(gated("crossSigningStatus"), null);
    });

    test("nothing is gated with no identity held or an accepted one; a first bootstrap that goes through is accepted at once", async () => {
        const h = await setup(real, { params: ALICE_STORE() });
        assert.equal(must(await h.d.crossSigningStatus()).heldIdentity, "none");
        assert.ok((await h.d.startVerification("@alice:test", null)).ok, "no identity held: a verification of this device may start");
        h.core.bootstrap = {
            keysUpload: null,
            signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1") },
            signatures: { kind: "signature-upload", id: "sig", body: "{}" },
        };
        h.respond = (r) => {
            if (r.kind === "signing-keys-upload") h.core.identities.set("@alice:test", { ...ownIdentity("NEW-1"), verified: true });
            return serverAnswer(h.core, r);
        };
        const state = must(await h.d.bootstrapCrossSigning());
        assert.equal(state.heldIdentity, "accepted");
        assert.ok((await h.d.startVerification("@alice:test", null)).ok);
    });
});

rule(
    "an identity the server does not hold: reported not verified and not trusted, whatever the machine says",
    async (make) => {
        const { h } = await unaccepted(make);
        // The machine holds its identity as ours and verified, and this device signed with it.
        h.core.identities.set("@alice:test", { ...ownIdentity("NEW-1"), verified: true });
        h.core.deviceSigned = true;
        const s = must(await h.d.crossSigningStatus());
        assert.deepEqual([s.status, s.heldIdentity, s.ownIdentityVerified, s.thisDeviceSigned, s.thisDeviceTrusted], ["needs-bootstrap", "unaccepted", false, true, false]);
        const own = must(await h.d.identityState("@alice:test"));
        assert.equal(own.kind === "own" && own.verified, false);
    },
    {
        "the record not kept in memory": (o) =>
            new (class extends CryptoDriver {
                protected override async keepOwnIdentity(record: Parameters<CryptoDriver["keepOwnIdentity"]>[0]): Promise<void> {
                    await super.keepOwnIdentity(record);
                    this.heldIdentity = "none";
                }
            })(o),
    },
);

test("the bootstrap again sends the same keys, never a second identity; then the gate is lifted", async () => {
    const { h } = await unaccepted();
    // The scripted bootstrap would make NEW-2 if the machine held nothing: it must reuse NEW-1.
    h.core.bootstrap = { ...(h.core.bootstrap as NonNullable<ScriptedCore["bootstrap"]>), signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-2") } };
    h.respond = (r) => {
        if (r.kind === "signing-keys-upload") h.core.identities.set("@alice:test", { ...ownIdentity("NEW-1"), verified: true });
        return serverAnswer(h.core, r);
    };
    must(await h.d.bootstrapCrossSigning());
    assert.deepEqual(signingUploadsOf(h), ["NEW-1", "NEW-1"], "refused once, then the same keys");
    assert.equal(must(await h.d.crossSigningStatus()).heldIdentity, "accepted");
    assert.ok((await h.d.startVerification("@alice:test", null)).ok, "the gate is lifted");
    // Accepted: a bootstrap again (for this device's signature) does not upload the identity a second time.
    must(await h.d.bootstrapCrossSigning());
    assert.deepEqual(signingUploadsOf(h), ["NEW-1", "NEW-1"], "an accepted identity is not uploaded again");
});

test("the record survives a restart: reopened, the identity is still not accepted, and the gate shut at once", async () => {
    const { h, params, storage } = await unaccepted();
    must(await h.d.close());
    const g = await setup(real, { params, storage, core: h.core });
    assert.equal(must(await g.d.crossSigningStatus()).heldIdentity, "unaccepted");
    failed(await g.d.startVerification("@alice:test", null), "own-identity-not-ready");
});

test("reopened while the server cannot be read: keys the record does not say were accepted stay not accepted", async () => {
    const { h, params, storage } = await unaccepted();
    must(await h.d.close());
    const g = await setup(real, { params, storage, core: h.core });
    g.respond = (r) => (r.kind === "keys-query" ? fail("the server is not reachable") : serverAnswer(g.core, r));
    must(await g.d.receiveSync(sync(null, "s1")));
    assert.ok(g.sent.some((r) => r.kind === "keys-query"), "the check tried to read the server");
    assert.equal(must(await g.d.crossSigningStatus()).heldIdentity, "unaccepted");
    failed(await g.d.startVerification("@alice:test", null), "own-identity-not-ready");
});

test("closed, the port answers not-open, never the gate of the identity it held", async () => {
    const { h } = await unaccepted();
    must(await h.d.close());
    failed(await h.d.encryptRoomEvent(encryptInput()), "not-open");
    failed(await h.d.startVerification("@alice:test", null), "not-open");
});

/** A bootstrap started while a sync's own-identity check waits for the server's (stale) answer; the answer released once the bootstrap went as far as it could. */
async function bootstrapDuringCheck(make: Make) {
    const { h } = await unaccepted(make);
    let release: (() => void) | null = null;
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    h.respond = async (r) => {
        if (r.kind === "signing-keys-upload") h.core.identities.set("@alice:test", { ...ownIdentity("NEW-1"), verified: true });
        if (r.kind === "keys-query" && release === null) {
            const stale = serverAnswer(h.core, r); // the server before the bootstrap: no identity
            await new Promise<void>((resolve) => {
                release = resolve;
                reached();
            });
            return stale;
        }
        return serverAnswer(h.core, r);
    };
    const syncing = h.d.receiveSync(sync(null, "s1"));
    await atRead;
    const booting = h.d.bootstrapCrossSigning();
    // Done while the check is held, or waiting once nothing else is left to run.
    const bootedDuringCheck = (await raceIdle(booting)).done;
    (release as unknown as () => void)();
    must(await syncing);
    must(await booting);
    return { h, bootedDuringCheck };
}

test("a bootstrap accepted while a sync's check reads the server is not undone by that check: the two run one at a time", async () => {
    const { h, bootedDuringCheck } = await bootstrapDuringCheck(real);
    assert.equal(bootedDuringCheck, false, "the bootstrap waited for the check");
    assert.equal(must(await h.d.crossSigningStatus()).heldIdentity, "accepted");
    assert.ok((await h.d.startVerification("@alice:test", null)).ok, "the gate stays lifted");
    // The control: the same interleaving without the turn reproduces the stale write.
    const unordered: Make = (o) =>
        new (class extends CryptoDriver {
            protected override inIdentityTurn<T>(fn: () => Promise<T>): Promise<T> {
                return fn();
            }
        })(o);
    const c = await bootstrapDuringCheck(unordered);
    assert.equal(c.bootedDuringCheck, true);
    assert.equal(must(await c.h.d.crossSigningStatus()).heldIdentity, "unaccepted", "control: the check's stale answer undid the bootstrap");
});

test("an upload delivered whose answer was lost, then a server demanding interactive auth: the next bootstrap reads the server first and uploads nothing", async () => {
    const { h } = await unaccepted();
    // The first upload went through (the server holds NEW-1); only its answer was lost.
    h.core.identities.set("@alice:test", { ...ownIdentity("NEW-1"), verified: true });
    // From now on the server demands interactive auth for any signing-keys upload.
    h.respond = (r) => {
        if (r.kind === "signing-keys-upload") return { ok: false, retryable: false, message: "interactive auth required" };
        if (r.kind === "signature-upload") h.core.deviceSigned = true;
        return serverAnswer(h.core, r);
    };
    const state = must(await h.d.bootstrapCrossSigning());
    assert.deepEqual([state.status, state.heldIdentity], ["ready", "accepted"]);
    assert.deepEqual(signingUploadsOf(h), ["NEW-1"], "no second upload");
});

test("open survives a failure inside the own-identity check: the state is not accepted, and the next sync decides", async () => {
    // The server holds another identity (another of our devices set one up first); the query that would move
    // the machine to it fails, so the machine still holds NEW-1 when open ends.
    {
        const { h, params, storage } = await unaccepted();
        must(await h.d.close());
        h.core.ownAnswerDiscards = true;
        h.core.identities.set("@alice:test", { ...ownIdentity("OTHER"), verified: false });
        let queries = 0;
        const respond: Harness["respond"] = (r) => {
            if (r.kind === "keys-query" && ++queries === 2) return fail("the network dropped");
            return serverAnswer(h.core, r);
        };
        const g = await setup(real, { params, storage, core: h.core, respond });
        assert.equal(queries, 2, "the check read the server, then its second query failed");
        assert.equal(must(await g.d.crossSigningStatus()).heldIdentity, "unaccepted");
        failed(await g.d.startVerification("@alice:test", null), "own-identity-not-ready");
        // The next sync checks again, the server reachable: the machine moved to OTHER and let go of NEW-1.
        must(await g.d.receiveSync(sync(null, "s1")));
        const after = must(await g.d.crossSigningStatus());
        assert.deepEqual([after.status, after.heldIdentity], ["verify-this-device", "none"]);
        assert.deepEqual(signingUploadsOf(g), [], "nothing uploaded over the other identity");
    }
    // The check's write of the record fails: still not accepted, and the next sync writes it.
    {
        const { h, params, storage } = await unaccepted();
        must(await h.d.close());
        const store = [...storage.stores.values()][0] as MemoryDriverStorage;
        const bootstrap = h.core.bootstrapCrossSigning.bind(h.core);
        // The check reads the keys held through a bootstrap, then writes the record: that write fails.
        h.core.bootstrapCrossSigning = async () => ((store.failWrites = 1), bootstrap());
        const g = await setup(real, { params, storage, core: h.core });
        h.core.bootstrapCrossSigning = bootstrap;
        assert.equal(store.failWrites, 0, "the injected write failure was used");
        assert.equal(must(await g.d.crossSigningStatus()).heldIdentity, "unaccepted");
        failed(await g.d.startVerification("@alice:test", null), "own-identity-not-ready");
        must(await g.d.receiveSync(sync(null, "s1")));
        assert.equal(must(await g.d.crossSigningStatus()).heldIdentity, "unaccepted");
    }
});

test("an upload accepted whose answer was lost: the next check reads the server, finds our master key, and accepts it without a second upload", async () => {
    const { h } = await unaccepted();
    // The server holds NEW-1 (the upload went through; the answer was lost).
    h.respond = (r) => (r.kind === "keys-query" ? { ok: true, body: JSON.stringify({ master_keys: { "@alice:test": { user_id: "@alice:test", usage: ["master"], keys: { "ed25519:NEW-1": "NEW-1" } } } }) } : { ok: true, body: "{}" });
    must(await h.d.receiveSync(sync(null, "s1")));
    assert.equal(must(await h.d.crossSigningStatus()).heldIdentity, "accepted");
    assert.deepEqual(signingUploadsOf(h), ["NEW-1"], "no second upload");
});

test("identity keys that arrive from another device (secrets after a verification) are the server's: accepted after one read", async () => {
    const h = await setup(real, { params: ALICE_STORE() });
    h.core.identities.set("@alice:test", { ...ownIdentity("SERVER"), verified: true });
    h.core.heldMaster = "SERVER";
    h.core.bootstrap = { keysUpload: null, signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("SERVER") }, signatures: { kind: "signature-upload", id: "sig", body: "{}" } };
    must(await h.d.receiveSync(sync(null, "s1")));
    assert.equal(must(await h.d.crossSigningStatus()).heldIdentity, "accepted");
    const reads = h.sent.filter((r) => r.kind === "keys-query").length;
    must(await h.d.receiveSync(sync("s1", "s2")));
    assert.equal(h.sent.filter((r) => r.kind === "keys-query").length, reads, "once accepted, no read per sync");
});

rule(
    "while the identity is not accepted, the request loop never sends a signature upload: it is discarded (marked sent), and counted",
    async (make) => {
        const { h } = await unaccepted(make);
        h.core.queue.push({ kind: "signature-upload", id: "made-while-unaccepted", body: JSON.stringify({ "@bob:test": {} }) });
        must(await h.d.flushRequests());
        assert.deepEqual(h.sent.filter((r) => r.kind === "signature-upload"), [], "nothing signed with keys the server does not hold went out");
        const health = must(await h.d.health());
        assert.equal(health.discardedSignatures, 1, "reported to the client in health()");
        assert.deepEqual(JSON.parse(JSON.stringify(health)), health, "JSON-safe");
        assert.ok(!h.core.queue.some((r) => r.id === "made-while-unaccepted"), "marked sent: the machine does not hand it out again");
    },
    {
        "the record not kept in memory": (o) =>
            new (class extends CryptoDriver {
                protected override async keepOwnIdentity(record: Parameters<CryptoDriver["keepOwnIdentity"]>[0]): Promise<void> {
                    await super.keepOwnIdentity(record);
                    this.heldIdentity = "none";
                }
            })(o),
    },
);

describe("another of our devices set up an identity first (the server holds another one)", () => {
    test("the bootstrap uploads nothing over it: identity-exists, the machine let go of its own, and the status is verify-this-device", async () => {
        const { h } = await unaccepted();
        h.core.ownAnswerDiscards = true;
        h.core.identities.set("@alice:test", ownIdentity("OTHER"));
        const e = failed(await h.d.bootstrapCrossSigning(), "identity-exists");
        assert.match(e.message, /verify this device from another one/);
        assert.deepEqual(signingUploadsOf(h), ["NEW-1"], "nothing uploaded over the other identity");
        const s = must(await h.d.crossSigningStatus());
        assert.deepEqual([s.status, s.heldIdentity, s.hasMaster, h.core.heldMaster], ["verify-this-device", "none", false, null]);
        assert.ok((await h.d.startVerification("@alice:test", null)).ok, "this device can now be verified from the other");
    });

    test("found by a sync's check: the machine is given our own keys and lets go; if it does not, the gate stays shut and nothing is uploaded", async () => {
        const { h } = await unaccepted();
        h.core.identities.set("@alice:test", ownIdentity("OTHER"));
        // A machine that ignores the answer (a replayed one): it keeps NEW-1, so the gate stays shut.
        h.core.ownAnswerDiscards = false;
        must(await h.d.receiveSync(sync(null, "s1")));
        assert.deepEqual([must(await h.d.crossSigningStatus()).heldIdentity, h.core.heldMaster], ["unaccepted", "NEW-1"]);
        failed(await h.d.encryptRoomEvent({ roomId: ROOM, members: ["@alice:test"], type: "m.room.message", content: { body: "x" } }), "own-identity-not-ready");
        // A machine that takes it: it lets go, and the device is one to verify.
        h.core.ownAnswerDiscards = true;
        must(await h.d.receiveSync(sync("s1", "s2")));
        const s = must(await h.d.crossSigningStatus());
        assert.deepEqual([s.status, s.heldIdentity, h.core.heldMaster], ["verify-this-device", "none", null]);
        assert.deepEqual(signingUploadsOf(h), ["NEW-1"], "nothing uploaded over the other identity");
    });

    test("the bootstrap with the machine still holding its keys: the server read first, nothing uploaded over OTHER, never accepted", async () => {
        const { h } = await unaccepted();
        // A machine that keeps NEW-1 whatever the own-keys answer says (seat B's reproduction).
        h.core.ownAnswerDiscards = false;
        h.core.identities.set("@alice:test", ownIdentity("OTHER"));
        failed(await h.d.bootstrapCrossSigning(), "identity-exists");
        assert.deepEqual(signingUploadsOf(h), ["NEW-1"], "nothing uploaded over the other identity");
        assert.deepEqual([must(await h.d.crossSigningStatus()).heldIdentity, h.core.heldMaster], ["unaccepted", "NEW-1"], "not let go: the gate stays shut");
        // The control: a machine that takes the answer lets go, and the device is one to verify.
        const c = (await unaccepted()).h;
        c.core.ownAnswerDiscards = true;
        c.core.identities.set("@alice:test", ownIdentity("OTHER"));
        failed(await c.d.bootstrapCrossSigning(), "identity-exists");
        assert.deepEqual([must(await c.d.crossSigningStatus()).heldIdentity, c.core.heldMaster, signingUploadsOf(c)], ["none", null, ["NEW-1"]]);
    });

    test("another identity that appears while the device keys upload (a lenient server): read just before the identity upload, nothing uploaded over it", async () => {
        const { h } = await unaccepted();
        h.core.ownAnswerDiscards = true;
        h.core.bootstrap = { ...(h.core.bootstrap as NonNullable<ScriptedCore["bootstrap"]>), keysUpload: { kind: "keys-upload", id: "device-keys", body: "{}" } };
        // A server that would let any identity upload through (no interactive auth): only the driver keeps it.
        h.respond = (r) => {
            if (r.kind === "keys-upload") h.core.identities.set("@alice:test", ownIdentity("OTHER"));
            if (r.kind === "keys-upload" || r.kind === "signing-keys-upload") return { ok: true, body: JSON.stringify({ one_time_key_counts: {} }) };
            return serverAnswer(h.core, r);
        };
        failed(await h.d.bootstrapCrossSigning(), "identity-exists");
        assert.deepEqual(signingUploadsOf(h), ["NEW-1"], "nothing uploaded over OTHER (only the first, failed upload)");
        const kinds = h.sent.map((r) => r.kind);
        assert.ok(kinds.indexOf("keys-upload") < kinds.lastIndexOf("keys-query"), "the server read after the device keys");
    });

    test("the bootstrap whose read of the server fails uploads nothing: transport-failed, keys-query", async () => {
        const { h } = await unaccepted();
        let queries = 0;
        // The bootstrap's first query (given to the machine) goes through; its read of the server fails.
        h.respond = (r) => (r.kind === "keys-query" && ++queries === 2 ? fail("the server is not reachable") : serverAnswer(h.core, r));
        const e = failed(await h.d.bootstrapCrossSigning(), "transport-failed");
        assert.equal((e as { request: string | null }).request, "keys-query");
        assert.deepEqual(signingUploadsOf(h), ["NEW-1"], "no upload blind");
        assert.equal(must(await h.d.crossSigningStatus()).heldIdentity, "unaccepted");
    });
});

test("an identity upload carries no hint of interactive auth, and a 401 asking for it is a failure, never answered", async () => {
    const h = await setup(real, { params: ALICE_STORE() });
    h.core.bootstrap = { keysUpload: null, signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1") }, signatures: { kind: "signature-upload", id: "sig", body: "{}" } };
    // A transport double that would complete interactive auth if the request asked for it: it answers the
    // homeserver's challenge as a failure, and records whether anything came back expecting auth.
    h.respond = (r) => (r.kind === "signing-keys-upload" ? { ok: false, retryable: false, message: "401: interactive auth flows m.login.password" } : serverAnswer(h.core, r));
    const e = failed(await h.d.bootstrapCrossSigning(), "transport-failed");
    assert.equal((e as { request: string | null }).request, "signing-keys-upload");
    const uploads = h.sent.filter((r) => r.kind === "signing-keys-upload");
    assert.equal(uploads.length, 1, "not sent again after the challenge");
    for (const r of uploads) {
        assert.deepEqual(Object.keys(r).sort(), ["body", "id", "kind"], "no field asks the transport for auth");
        assert.equal(r.body, signingKeysBody("NEW-1"), "the body as the machine wrote it: nothing added");
        assert.equal("auth" in (JSON.parse(r.body) as Record<string, unknown>), false, "no auth in the body");
    }
    assert.equal(must(await h.d.crossSigningStatus()).heldIdentity, "unaccepted");
});

/** Unaccepted, closed, a signature queued in the machine, reopened with a gated call issued during the open. */
async function reopenWithQueuedSignature(driver: typeof CryptoDriver, deleteRecord = false) {
    const { h, params, storage } = await unaccepted();
    must(await h.d.close());
    if (deleteRecord) {
        // The record lost (or never written): only the machine's keys say anything.
        const sealed = new SealedDriverStorage(await storage.open(params.storeName), await driverKeys(params.passphrase));
        await sealed.write([["identity:own", null]]);
        assert.equal(await sealed.get("identity:own"), null);
    }
    h.core.queue.push({ kind: "signature-upload", id: "late-sig", body: "{}" });
    const during: Promise<Result<unknown>>[] = [];
    const make: Make = (o) => {
        const d = new driver(o);
        // Once the machine is handed in and our user tracked, still inside open.
        h.core.onTrack = () => {
            during.push(d.encryptRoomEvent({ roomId: ROOM, members: ["@alice:test"], type: "m.room.message", content: { body: "x" } }));
        };
        return d;
    };
    const g = await setup(make, { params, storage, core: h.core });
    h.core.onTrack = () => undefined;
    assert.equal(during.length, 1, "a call was issued during open");
    return { g, call: await (during[0] as Promise<Result<unknown>>) };
}

test("keys held and no record at all: shut by default at open (a call during open refused, a queued signature discarded)", async () => {
    const shut = (r: Awaited<ReturnType<typeof reopenWithQueuedSignature>>) => ({
        call: !r.call.ok && r.call.error.code,
        sent: r.g.sent.filter((x) => x.kind === "signature-upload").length,
        discarded: r.g.d.discardedSignatures,
    });
    assert.deepEqual(shut(await reopenWithQueuedSignature(CryptoDriver, true)), { call: "own-identity-not-ready", sent: 0, discarded: 1 });
    // The controls: a missing record read as accepted, or as no identity, lets the call through and sends the signature.
    const missingAs = (state: "accepted" | "none") =>
        class extends CryptoDriver {
            protected override async restoreOwnIdentity(core: CryptoCore): Promise<void> {
                await super.restoreOwnIdentity(core);
                if (this.heldIdentity === "unaccepted") this.heldIdentity = state;
            }
        };
    for (const state of ["accepted", "none"] as const) {
        const c = shut(await reopenWithQueuedSignature(missingAs(state), true));
        assert.notEqual(c.call, "own-identity-not-ready", `control (${state}): the call passed`);
        assert.deepEqual([c.sent, c.discarded], [1, 0], `control (${state}): the signature went out`);
    }
});

test("open restores the gate from the record before anything is flushed or any call admitted", async () => {
    const { g, call } = await reopenWithQueuedSignature(CryptoDriver);
    assert.equal(!call.ok && call.error.code, "own-identity-not-ready", "the call during open was gated");
    assert.deepEqual(g.sent.filter((r) => r.kind === "signature-upload"), [], "the queued signature was not sent");
    assert.equal(g.d.discardedSignatures, 1);
    assert.equal(must(await g.d.crossSigningStatus()).heldIdentity, "unaccepted");
    // The control: without the restore, the signature goes out and the call passes the gate (seat B's reproduction).
    const c = await reopenWithQueuedSignature(
        class extends CryptoDriver {
            protected override async restoreOwnIdentity(): Promise<void> {}
        },
    );
    assert.equal(c.g.sent.filter((r) => r.kind === "signature-upload").length, 1, "control: sent");
    assert.equal(c.g.d.discardedSignatures, 0);
    assert.notEqual(!c.call.ok && c.call.error.code, "own-identity-not-ready", "control: not gated");
});

test("a genuine change of our own identity (another device replaced it) is an event", async () => {
    const h = await setup(real, { params: ALICE_STORE() });
    const ownQuery = () => h.core.queue.push(h.core.request("keys-query", { device_keys: { "@alice:test": [] } }));
    h.core.identities.set("@alice:test", ownIdentity("OLD"));
    ownQuery();
    must(await h.d.receiveSync(sync(null, "s1")));
    must(await h.d.takeEvents());
    h.core.identities.set("@alice:test", ownIdentity("NEW"));
    ownQuery();
    must(await h.d.receiveSync(sync("s1", "s2")));
    const changed = must(await h.d.takeEvents()).filter((e) => e.type === "identity-changed");
    assert.deepEqual(
        changed.map((e) => e.type === "identity-changed" && [e.userId, e.state.kind === "own" && e.state.masterKey]),
        [["@alice:test", "NEW"]],
    );
});

test("a transport failure's own text never reaches an answer: a URL with an access token, thrown or answered, gives the fixed message of its request kind", async () => {
    const LEAK = "https://hs.example/_matrix/client/v3/keys/query?access_token=syt_SECRET_TOKEN failed: 502";
    for (const how of ["throws", "answers"] as const) {
        const h = await setup(real);
        h.core.identities.set("@alice:test", ownIdentity("OLD"));
        h.respond = () => {
            if (how === "throws") throw new Error(LEAK);
            return { ok: false, retryable: true, message: LEAK };
        };
        const answers: unknown[] = [];
        // The identity upload's own path: only it fails, with the same text.
        const upload = await setup(real, { params: { ...ALICE, storeName: `leak-${machines++}`, passphrase: "p" } });
        upload.core.bootstrap = { keysUpload: null, signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1") }, signatures: { kind: "signature-upload", id: "sig", body: "{}" } };
        upload.respond = (r) => {
            if (r.kind !== "signing-keys-upload") return serverAnswer(upload.core, r);
            if (how === "throws") throw new Error(LEAK);
            return { ok: false, retryable: true, message: LEAK };
        };
        const up = failed(await upload.d.bootstrapCrossSigning(), "transport-failed");
        assert.deepEqual([up.message, (up as { request: string | null }).request], ["the transport could not deliver the signing-keys-upload request", "signing-keys-upload"], how);
        answers.push(up, await upload.d.crossSigningStatus(), await upload.d.takeEvents());
        const boot = failed(await h.d.bootstrapCrossSigning(), "transport-failed");
        assert.deepEqual([boot.message, (boot as { request: string | null }).request], ["the transport could not deliver the keys-query request", "keys-query"], how);
        answers.push(boot);
        h.core.queue.push(h.core.request("keys-upload"));
        answers.push(await h.d.flushRequests());
        answers.push(await h.d.receiveSync({ since: null, nextBatch: "s1", toDevice: [], deviceLists: { changed: [], left: [] }, oneTimeKeyCounts: {}, unusedFallbackKeyTypes: null }));
        answers.push(await h.d.health());
        answers.push(h.d.takeEvents ? await h.d.takeEvents() : null);
        const all = JSON.stringify(answers);
        for (const secret of ["access_token", "SECRET", "https://", "hs.example"]) assert.ok(!all.includes(secret), `${how}: "${secret}" reached an answer: ${all}`);
    }
});

/** The driver's own storage, read in a test (by its key names, which are the driver's, not the port's). */
const storeOf = (d: CryptoDriver) => (d as unknown as { store: { get(k: string): Promise<unknown> } }).store;

test("the default bound on stops from any cause: an event in flight at eight stops not attributed to its feed is fed alone, and dropped at eight more", async () => {
    const m = await machine(real);
    m.hooks.before = (input, core) => {
        if (has(input, 5)) unattributed(core);
    };
    const codes: string[] = [];
    let out: SyncOutput | null = null;
    for (let i = 0; i < 20 && !out; i++) {
        const r = await m.d.receiveSync(sync(null, "s1", pings(10)));
        codes.push(r.ok ? "ok" : r.error.code);
        if (r.ok) out = r.value;
        else must(await m.d.recreate());
    }
    assert.deepEqual(codes, [...Array(16).fill("module-stopped"), "ok"], `${DEFAULT_LIMITS.stopsPerEvent} in its slice, ${DEFAULT_LIMITS.stopsPerEvent} alone`);
    assert.deepEqual(numbers(out as SyncOutput), [0, 1, 2, 3, 4, 6, 7, 8, 9]);
    assert.equal((out as SyncOutput).droppedToDevice.trapped, 1);
});

rule(
    "the bound on events held for a sync not released (a small configured bound: 20, slices of 5): 20 held fit, 25 are sync-unprocessable",
    async (make) => {
        // Held: the events of the steps before the one that stops; the event after them stops the module.
        const STOPPER = 1_000_000;
        const run = async (count: number) => {
            const m = await machine((o) => make({ ...o, limits: { ...o.limits, sliceEvents: 5, maxHeldEvents: 20, maxHeldBytes: 1e12 } }));
            m.hooks.before = (input, core) => {
                if (has(input, STOPPER)) stop(core);
            };
            const r = await m.d.receiveSync(sync(null, "s1", [...pings(count), ping(STOPPER)]));
            return r.ok ? "ok" : r.error.code;
        };
        assert.equal(await run(20), "module-stopped", "20 held: within the bound, the stop is reported");
        assert.equal(await run(25), "sync-unprocessable", "25 held: past the bound");
    },
    { "no event bound": (o) => new CryptoDriver({ ...o, limits: { ...o.limits, maxHeldEvents: 1e9 } }) },
);

test("a driver given no limits holds at most the default 50,000 events for a sync not released", () => {
    const d = new CryptoDriver({ core: async () => new ScriptedCore(), storage: memoryStorageFactory(), transport: { send: async () => ({ ok: true, body: "{}" }) }, recreateAfterStop: false });
    assert.equal((d as unknown as { limits: { maxHeldEvents: number } }).limits.maxHeldEvents, 50_000);
});

rule(
    "the bytes held for a sync not released are bounded too (a small configured bound): past it, sync-unprocessable",
    async (make) => {
        const m = await machine((o) => make({ ...o, limits: { ...o.limits, sliceEvents: 10, maxHeldEvents: 1e9, maxHeldBytes: 8 * 1024 } }));
        // Each event's results are kept in its chunk: forty events of 1 KiB each are over 8 KiB.
        const big = (n: number) => ping(n, { pad: "x".repeat(1024) });
        const r = await m.d.receiveSync(sync(null, "s1", range(0, 40).map(big)));
        assert.equal(!r.ok && r.error.code, "sync-unprocessable", "past the byte bound");
        const small = await machine((o) => make({ ...o, limits: { ...o.limits, sliceEvents: 10, maxHeldEvents: 1e9, maxHeldBytes: 8 * 1024 } }));
        must(await small.d.receiveSync(sync(null, "s1", range(0, 4).map(big))));
    },
    { "no byte bound": (o) => new CryptoDriver({ ...o, limits: { ...o.limits, maxHeldBytes: 1e12 } }) },
);

test("a sync's digest is of its canonical JSON: the same sync again, its events' fields in another order, is answered from the store", async () => {
    const m = await machine(real);
    const first = must(await m.d.receiveSync(sync(null, "s1", [{ sender: "@bob:test", type: "org.example.ping", content: { n: 1, m: 2 } }])));
    assert.equal(first.fromStore, false);
    const again = await m.d.receiveSync(sync(null, "s1", [{ content: { m: 2, n: 1 }, type: "org.example.ping", sender: "@bob:test" }]));
    assert.ok(again.ok, `the same sync, serialized otherwise: ${again.ok ? "" : again.error.code}`);
    assert.equal(again.value.fromStore, true, "its answer, from the store");
});

test("a trapped drop stores at most 32 details, whatever the number trapped (read from storage)", async () => {
    // Forty events at their limit of traps at once (written into the stored isolation): all dropped in one step.
    const m = await machine(
        (o) =>
            new (class extends CryptoDriver {
                protected override async syncProgress(since: string | null): ReturnType<CryptoDriver["syncProgress"]> {
                    const s = await super.syncProgress(since);
                    const keys = s.progress.inFlight ?? [];
                    if (keys.length < 40) return s;
                    const at = Object.fromEntries(keys.map((k) => [k, DEFAULT_LIMITS.trapsPerEvent]));
                    return { ...s, progress: { ...s.progress, inFlight: null }, isolation: { isolate: [...keys], stops: {}, traps: at } };
                }
            })(o),
    );
    let first = true;
    m.hooks.before = (input, core) => {
        if (first && has(input, 0)) {
            first = false;
            stop(core);
        }
        if (has(input, 99)) stop(core);
    };
    failed(await m.d.receiveSync(sync(null, "s1", pings(40))), "module-stopped");
    must(await m.d.recreate());
    // The forty are dropped together; the new event 99 stops the sync before it is released.
    failed(await m.d.receiveSync(sync(null, "s1", [...pings(40), ping(99)])), "module-stopped");
    must(await m.d.recreate());
    const progress = (await storeOf(m.d).get("sync:progress")) as { chunks: number };
    const parts: { trapped: number; details: unknown[] }[] = [];
    for (let i = 0; i < progress.chunks; i++) parts.push(((await storeOf(m.d).get(`sync:chunk:${i}`)) as { part: { trapped: number; details: unknown[] } }).part);
    const trapped = parts.filter((p) => p.trapped > 0);
    assert.deepEqual(trapped.map((p) => [p.trapped, p.details.length]), [[40, 32]], "forty trapped, thirty-two details stored");
});

test("release clears the stop counts and the held chunks (read from storage)", async () => {
    const m = await machine((o) => new CryptoDriver({ ...o, limits: { ...o.limits, sliceEvents: 2 } }));
    // Two stops: the second sync counts the first's events in flight (the stop counts) and stops later on.
    const left = new Set([3, 7]);
    m.hooks.before = (input, core) => {
        for (const n of left) {
            if (has(input, n)) {
                left.delete(n);
                stop(core);
            }
        }
    };
    const input = sync(null, "s1", pings(10));
    failed(await m.d.receiveSync(input), "module-stopped");
    must(await m.d.recreate());
    failed(await m.d.receiveSync(input), "module-stopped");
    must(await m.d.recreate());
    const held = (await storeOf(m.d).get("sync:progress")) as { chunks: number };
    assert.ok(held.chunks > 0, "chunks held before the release");
    const isolationBefore = (await storeOf(m.d).get("sync:isolation")) as { stops: Record<string, number> } | null;
    assert.ok(isolationBefore && Object.keys(isolationBefore.stops).length > 0, "stop counts held before the release");
    must(await m.d.receiveSync(input));
    assert.equal(await storeOf(m.d).get("sync:progress"), null, "progress cleared");
    assert.equal(await storeOf(m.d).get("sync:isolation"), null, "stop counts cleared");
    for (let i = 0; i < held.chunks; i++) assert.equal(await storeOf(m.d).get(`sync:chunk:${i}`), undefined, `chunk ${i} cleared`);
});

test("the isolation record is written only when it changed (a stop), not with every step", async () => {
    const writes: (string | null)[] = [];
    const m = await machine(
        (o) =>
            new (class extends CryptoDriver {
                protected override keepProgress(...a: Parameters<CryptoDriver["keepProgress"]>): Promise<void> {
                    writes.push(a[3] === null ? null : "isolation");
                    return super.keepProgress(...a);
                }
            })({ ...o, limits: { ...o.limits, sliceEvents: 2 } }),
    );
    must(await m.d.receiveSync(sync(null, "s1", pings(6))));
    assert.ok(writes.length >= 3, `one write per step (${writes.length})`);
    assert.deepEqual([...new Set(writes)], [null], "no stop: the isolation record is never written by a step");
    let once = true;
    m.hooks.before = (input, core) => {
        if (once && has(input, 13)) {
            once = false;
            stop(core);
        }
    };
    writes.length = 0;
    const input = sync("s1", "s2", range(10, 16).map((n) => ping(n)));
    failed(await m.d.receiveSync(input), "module-stopped");
    must(await m.d.recreate());
    writes.length = 0;
    must(await m.d.receiveSync(input));
    assert.equal(writes.filter((w) => w !== null).length, 1, `after a stop, written once, with the first step (${writes.join(",")})`);
    assert.equal(writes[0], "isolation");
});

test("the identity upload's answer must be a JSON object, like every other answer", async () => {
    const h = await setup(real);
    h.core.bootstrap = {
        keysUpload: null,
        signingKeys: { kind: "signing-keys-upload", id: null, body: "{}" },
        signatures: { kind: "signature-upload", id: "sig", body: "{}" },
    };
    h.respond = (r) => (r.kind === "signing-keys-upload" ? { ok: true, body: "<html>proxy error</html>" } : { ok: true, body: "{}" });
    const e = failed(await h.d.bootstrapCrossSigning(), "transport-failed");
    assert.match(e.message, /not a JSON object/);
    assert.equal(h.sent.filter((r) => r.kind === "signature-upload").length, 0, "nothing was signed with keys the server may not hold");
});

test("cross-signing status and health say whether this device is trusted", async () => {
    const h = await setup(real);
    const cs = must(await h.d.crossSigningStatus());
    assert.equal(cs.thisDeviceTrusted, false);
    const health = must(await h.d.health());
    assert.deepEqual([health.thisDeviceTrusted, health.mode], [false, "full"]);
});

test("destroy() deletes the crypto store and the driver's storage; idempotent; never calls a stopped module", async () => {
    const storage = memoryStorageFactory();
    const deleted: string[] = [];
    const core = new ScriptedCore();
    const d = new CryptoDriver({
        core: async () => core,
        destroyCoreStore: async (name) => void deleted.push(name),
        transport: { send: async () => ({ ok: true, body: "{}" }) },
        storage,
        recreateAfterStop: false,
    });
    must(await d.open({ ...ALICE, storeName: "doomed", passphrase: "p" }));
    assert.ok(storage.stores.has("doomed"));
    core.stopped = "trap (test)";
    failed(await d.flushRequests(), "module-stopped");
    const reached = core.log.length;
    must(await d.destroy("doomed"));
    must(await d.destroy("doomed"));
    assert.deepEqual(deleted, ["doomed", "doomed"]);
    assert.equal(storage.stores.has("doomed"), false);
    assert.equal(core.log.length, reached, "destroy() called into the stopped module");
    failed(await d.destroy(null as unknown as string), "invalid-argument");
});

test("the driver's storage is sealed under the passphrase: no name or value in the clear", async () => {
    const storage = memoryStorageFactory();
    const h = await setup(real, { storage, params: { ...ALICE, storeName: "sealed", passphrase: "a random per-device secret" } });
    // Long markers: random ciphertext cannot contain them by chance.
    h.core.decrypt = () => decrypted("session-id-in-the-clear", 4);
    must(await h.d.setRoomEncryption("!room-id-in-the-clear:test", { algorithm: "algorithm-in-the-clear" }));
    must(await h.d.decryptRoomEvent(roomEvent("$visible")));
    must(await h.d.receiveSync(sync(null, "sync-token-in-the-clear")));
    const dump = JSON.stringify([...(storage.stores.get("sealed") as MemoryDriverStorage).data]);
    for (const clear of ["in-the-clear", "replay:", "sync:", "room:unsupported", "dedupe:"]) assert.ok(!dump.includes(clear), `"${clear}" is stored in the clear`);
    must(await h.d.close());
    // The same passphrase reads it back; another does not.
    const again = await setup(real, { storage, params: { ...ALICE, storeName: "sealed", passphrase: "a random per-device secret" } });
    assert.equal(must(await again.d.roomSupport("!room-id-in-the-clear:test")).status, "unsupported");
    must(await again.d.close());
    // Another passphrase finds nothing (the names are keyed too), and is told so: never read as a missing store.
    const before = JSON.stringify([...(storage.stores.get("sealed") as MemoryDriverStorage).data]);
    const wrong = new CryptoDriver({ core: async () => new ScriptedCore(), transport: { send: async () => ({ ok: true, body: "{}" }) }, storage, recreateAfterStop: true });
    failed(await wrong.open({ ...ALICE, storeName: "sealed", passphrase: "another" }), "wrong-passphrase");
    assert.equal(JSON.stringify([...(storage.stores.get("sealed") as MemoryDriverStorage).data]), before, "nothing written under the wrong passphrase");
});

/** Storage that another tab can delete (as IndexedDB's versionchange does): then every read and write throws. */
class DeletableStorage extends MemoryDriverStorage {
    gone = false;
    get deleted(): boolean {
        return this.gone;
    }
    override async get(key: string): Promise<unknown> {
        if (this.gone) throw new StoreDeleted("test");
        return super.get(key);
    }
    override async write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
        if (this.gone) throw new StoreDeleted("test");
        return super.write(entries);
    }
}

rule(
    "a store deleted under the instance: every call answers store-deleted, the machine is let go, close() is the way out",
    async (make) => {
        const storage = memoryStorageFactory();
        const raw = new DeletableStorage();
        storage.stores.set("doomed", raw);
        const h = await setup(make, { storage, params: { ...ALICE, storeName: "doomed", passphrase: "p" } });
        await hybridRoom(h);
        raw.gone = true;
        const coreCalls = h.core.log.length;
        // Every kind of call, twice: the same typed answer each time, never a retry of the machine.
        const codes: string[] = [];
        for (let round = 0; round < 2; round++) {
            for (const r of [
                await h.d.encryptRoomEvent(encryptInput()),
                await h.d.decryptRoomEvent(roomEvent("$e")),
                await h.d.flushRequests(),
                await h.d.receiveSync(sync(null, "s1")),
                await h.d.health(),
                await h.d.recreate(),
                await h.d.open({ ...ALICE, storeName: "other", passphrase: "p" }),
            ]) {
                codes.push(r.ok ? "ok" : r.error.code);
            }
        }
        assert.deepEqual(codes, Array(14).fill("store-deleted"), "the deletion is latched: every call, twice over, answers store-deleted");
        await settled();
        assert.deepEqual(h.core.log.slice(coreCalls), ["close"], "the machine was closed once, and nothing else reached it");
        // The way out: close(), then a store may be opened (here a new one).
        must(await h.d.close());
        must(await h.d.open({ ...ALICE, storeName: "fresh", passphrase: "p" }));
    },
    {
        "the deletion is not latched": (o) =>
            new (class extends CryptoDriver {
                protected override storeDeleted(): boolean {
                    return false;
                }
            })(o),
    },
);

/** Storage whose connection can be closed under it (another tab's upgrade, the browser): reads and writes are unavailable until a reopen. */
class DroppableStorage extends MemoryDriverStorage {
    dropped = false;
    override async get(key: string): Promise<unknown> {
        if (this.dropped) throw new StorageUnavailable("test");
        return super.get(key);
    }
    override async write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
        if (this.dropped) throw new StorageUnavailable("test");
        return super.write(entries);
    }
}

test("a connection closed under the instance (an upgrade elsewhere, the browser): store-unavailable, never store-deleted; recreate() reopens", async () => {
    const storage = memoryStorageFactory();
    const raw = new DroppableStorage();
    storage.stores.set("dropped", raw);
    const h = await setup(real, { storage, params: { ...ALICE, storeName: "dropped", passphrase: "p" } });
    must(await h.d.receiveSync(sync(null, "s1")));
    raw.dropped = true;
    failed(await h.d.receiveSync(sync("s1", "s2")), "store-unavailable");
    failed(await h.d.receiveSync(sync("s1", "s2")), "store-unavailable");
    // The reopen gets a new connection; the data was never touched.
    raw.dropped = false;
    must(await h.d.recreate());
    assert.equal(must(await h.d.receiveSync(sync("s1", "s2"))).nextBatch, "s2");
});

rule(
    "a full open of a crypto store whose driver storage is gone (a destroy that did not finish) is refused with store-incomplete; destroy() again finishes it",
    async (make) => {
        const storage = memoryStorageFactory();
        const coreStores = new Set<string>();
        const params = { ...ALICE, storeName: `incomplete-${machines++}`, passphrase: "p" };
        const options = (failDelete: boolean): DriverOptions => ({
            core: async (p: OpenParams) => {
                if (p.storeName) coreStores.add(p.storeName);
                return new ScriptedCore();
            },
            destroyCoreStore: async (name: string) => {
                if (failDelete) throw new StorageUnavailable("the crypto store could not be deleted in time (test)");
                coreStores.delete(name);
            },
            coreStoreExists: async (name: string) => coreStores.has(name),
            transport: { send: async () => ({ ok: true, body: "{}" }) },
            storage,
            recreateAfterStop: true,
        });
        const first = make(options(false));
        must(await first.open(params));
        must(await first.close());
        // A store opened before has its crypto store: reopened, never taken for a half-destroyed one.
        must(await first.open(params));
        must(await first.close());
        // The destroy deletes the driver's storage, then fails on the crypto store.
        failed(await make(options(true)).destroy(params.storeName), "store-unavailable");
        const opened = make(options(false));
        failed(await opened.open(params), "store-incomplete");
        assert.equal(coreStores.has(params.storeName), true, "the crypto store is still there, not opened");
        // The way out: destroy again, then a new store opens.
        must(await opened.destroy(params.storeName));
        must(await opened.open(params));
        must(await opened.close());
    },
    {
        "not checked": (o) =>
            new (class extends CryptoDriver {
                protected override async storeIncomplete(): Promise<boolean> {
                    return false;
                }
            })(o),
    },
);

test("the markers are written sealed first, then unsealed: a stop between the two leaves a store the right passphrase opens (never wrong-passphrase)", async () => {
    const storage = memoryStorageFactory();
    const params = { ...ALICE, storeName: `markers-${machines++}`, passphrase: "p" };
    // The open's second write fails (the page closed between the two markers).
    let writes = 0;
    class StopsAtSecondWrite extends MemoryDriverStorage {
        override async write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
            writes += 1;
            if (writes === 2) throw new Error("the page closed (test)");
            return super.write(entries);
        }
    }
    storage.stores.set(params.storeName, new StopsAtSecondWrite());
    const d = new CryptoDriver({ core: async () => new ScriptedCore(), transport: { send: async () => ({ ok: true, body: "{}" }) }, storage, recreateAfterStop: true });
    assert.equal((await d.open(params)).ok, false, "the first open stopped between the markers");
    const again = await d.open(params);
    assert.ok(again.ok, `the right passphrase opens it: ${JSON.stringify(again)}`);
    must(await d.close());
    failed(await d.open({ ...params, passphrase: "not it" }), "wrong-passphrase");
});

test("a first open stopped after the machine made its store is retried (the markers are written first), and a wrong passphrase is never store-incomplete", async () => {
    const storage = memoryStorageFactory();
    const coreStores = new Set<string>();
    let stop = true;
    const params = { ...ALICE, storeName: `interrupted-${machines++}`, passphrase: "p" };
    const d = new CryptoDriver({
        core: async (p: OpenParams) => {
            if (p.storeName) coreStores.add(p.storeName);
            if (stop) throw new CoreError("failed", "the page closed while the machine made its store (test)");
            return new ScriptedCore();
        },
        coreStoreExists: async (name: string) => coreStores.has(name),
        transport: { send: async () => ({ ok: true, body: "{}" }) },
        storage,
        recreateAfterStop: true,
    });
    failed(await d.open(params), "internal");
    assert.ok(coreStores.has(params.storeName), "the crypto store exists, made part way");
    failed(await d.open({ ...params, passphrase: "not it" }), "wrong-passphrase");
    stop = false;
    must(await d.open(params));
    must(await d.close());
});

rule(
    "a destroy that fails before the crypto store is deleted leaves a store a decrypt-only open refuses",
    async (make) => {
        const storage = memoryStorageFactory();
        const params = { ...ALICE, storeName: `half-${machines++}`, passphrase: "p" };
        const h = await setup(make, { storage, params });
        must(await h.d.close());
        const d = make({
            core: async () => new ScriptedCore(),
            destroyCoreStore: async () => {
                throw new StorageUnavailable("the crypto store could not be deleted in time (test)");
            },
            transport: { send: async () => ({ ok: true, body: "{}" }) },
            storage,
            recreateAfterStop: true,
        });
        failed(await d.destroy(params.storeName), "store-unavailable");
        failed(await d.open({ ...params, mode: "decrypt-only" }), "store-unavailable");
    },
    {
        "the crypto store deleted first": (o) =>
            new (class extends CryptoDriver {
                protected override async destroyStores(name: string): Promise<void> {
                    await this.options.destroyCoreStore?.(name);
                    await this.options.storage.destroy(name);
                }
            })(o),
    },
);

describe("an open that ended: what still waits from it stops, and writes nothing to the next open", () => {
    const BOB_PARAMS = (): OpenParams => ({ userId: "@bob:test", deviceId: "BOB", storeName: `bob-${machines++}`, passphrase: "p" });
    const scriptBootstrap = (core: ScriptedCore) => {
        core.bootstrap = { keysUpload: null, signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1") }, signatures: { kind: "signature-upload", id: "sig", body: "{}" } };
    };

    test("a bootstrap held at its identity upload: the next open of the same instance answers at once; the late answer changes nothing", async () => {
        const params = ALICE_STORE();
        const storage = memoryStorageFactory();
        const h = await setup(real, { params, storage });
        scriptBootstrap(h.core);
        const upload = deferred();
        h.respond = async (r) => {
            if (r.kind !== "signing-keys-upload") return serverAnswer(h.core, r);
            await upload.promise;
            h.core.identities.set("@alice:test", { ...ownIdentity("NEW-1"), verified: true });
            return { ok: true, body: "{}" };
        };
        const boot = h.d.bootstrapCrossSigning();
        await sentWhen(h, (r) => r.kind === "signing-keys-upload");
        assert.equal(h.sent.filter((r) => r.kind === "signing-keys-upload").length, 1, "the upload is in flight");
        must(await h.d.close());
        // Were the open to wait for the old upload, this await would never end (the test's timeout reports it).
        must(await h.d.open(params));
        assert.equal(must(await h.d.crossSigningStatus()).heldIdentity, "unaccepted");
        upload.resolve();
        failed(await boot, "not-open");
        await settled();
        assert.equal(must(await h.d.crossSigningStatus()).heldIdentity, "unaccepted", "the old answer accepted nothing in this open");
        assert.equal(h.sent.filter((r) => r.kind === "signature-upload").length, 0, "nothing signed went out for the old open");
    });

    /** Alice's bootstrap held at its upload; the instance closed and opened as Bob; Alice's upload then answered. */
    async function lateAnswerToAnotherUser(make: Make) {
        const bob = new ScriptedCore("@bob:test", "BOB");
        const alice = new ScriptedCore();
        scriptBootstrap(alice);
        const storage = memoryStorageFactory();
        const h = await setup((o) => make({ ...o, core: async (p) => (p.userId === "@bob:test" ? bob : alice) }), { params: ALICE_STORE(), storage, core: alice });
        const upload = deferred();
        h.respond = async (r) => {
            if (r.kind !== "signing-keys-upload") return serverAnswer(r.body.includes("@bob:test") ? bob : alice, r);
            await upload.promise;
            return { ok: true, body: "{}" };
        };
        const boot = h.d.bootstrapCrossSigning();
        await sentWhen(h, (r) => r.kind === "signing-keys-upload");
        assert.ok(h.sent.some((r) => r.kind === "signing-keys-upload"), "Alice's upload is in flight");
        must(await h.d.close());
        must(await h.d.open(BOB_PARAMS()));
        const before = must(await h.d.crossSigningStatus());
        upload.resolve();
        const old = await boot;
        await settled();
        return { h, old, before, after: must(await h.d.crossSigningStatus()) };
    }

    test("a different user opened in between: the old bootstrap's late answer neither opens the gate nor writes anything in the new open", async () => {
        const { old, before, after } = await lateAnswerToAnotherUser(real);
        assert.equal(!old.ok && old.error.code, "not-open");
        assert.deepEqual([before.heldIdentity, after.heldIdentity], ["none", "none"], "Bob's open untouched by Alice's answer");
        // The control: with the transport's answer not bound to its open, the old bootstrap writes "accepted" into Bob's open.
        const unbound: Make = (o) =>
            new (class extends CryptoDriver {
                protected override transportSend(r: OutgoingRequest): Promise<TransportResponse> {
                    return this.options.transport.send(r);
                }
            })(o);
        const c = await lateAnswerToAnotherUser(unbound);
        assert.equal(c.after.heldIdentity, "accepted", "control: the old session's write reached the new one");
    });

    test("a sync held in the machine when the store closes: it answers not-open, stores nothing, and the next open's sync stays the only one", async () => {
        const params = ALICE_STORE();
        const storage = memoryStorageFactory();
        const h = await setup(real, { params, storage });
        const oldGate = deferred();
        const inMachine = deferred();
        h.core.beforeSync = async () => {
            inMachine.resolve();
            await oldGate.promise;
        };
        const old = h.d.receiveSync(sync(null, "old-1"));
        await inMachine.promise;
        must(await h.d.close());
        must(await h.d.open(params));
        const nextGate = deferred();
        h.core.beforeSync = async () => nextGate.promise;
        const next = h.d.receiveSync(sync(null, "new-1"));
        await settled();
        oldGate.resolve();
        failed(await old, "not-open");
        // The old sync's end left the next open's single-flight flag set.
        failed(await h.d.receiveSync(sync(null, "new-1")), "sync-in-flight");
        h.core.beforeSync = null;
        nextGate.resolve();
        must(await next);
        // The position is the next open's: the old sync's nextBatch was never stored.
        must(await h.d.receiveSync(sync("new-1", "new-2")));
        failed(await h.d.receiveSync(sync("old-1", "x")), "sync-out-of-order");
    });

    test("a key upload in flight when the store closes: its late answer does not free the next open's upload slot", async () => {
        const params = ALICE_STORE();
        const storage = memoryStorageFactory();
        const h = await setup(real, { params, storage });
        const gates = [deferred(), deferred()];
        let uploads = 0;
        h.respond = async (r) => {
            if (r.kind !== "keys-upload") return serverAnswer(h.core, r);
            const gate = gates[uploads++];
            if (gate) await gate.promise;
            return { ok: true, body: JSON.stringify({ one_time_key_counts: {} }) };
        };
        h.core.queue.push({ kind: "keys-upload", id: "u1", body: "{}" });
        const oldFlush = h.d.flushRequests();
        await settled();
        must(await h.d.close());
        // The machine of the next open hands out its own upload (not the old one again).
        h.core.queue.length = 0;
        must(await h.d.open(params));
        h.core.queue.push({ kind: "keys-upload", id: "u2", body: "{}" });
        const nextFlush = h.d.flushRequests();
        await settled();
        assert.equal(uploads, 2, "the next open's upload is in flight");
        (gates[0] as { resolve: () => void }).resolve();
        failed(await oldFlush, "not-open");
        await settled();
        // The slot that keeps a second upload from starting is still the next open's.
        assert.equal((h.d as unknown as { uploadInFlight: boolean }).uploadInFlight, true, "the old answer did not free the slot");
        (gates[1] as { resolve: () => void }).resolve();
        must(await nextFlush);
    });

    /**
     * Alice's bootstrap held at one kind of wait (inside the machine, or at
     * a read of the driver's storage); the instance closed and opened as Bob;
     * the wait then released. What Bob's open holds afterwards.
     */
    async function heldThenAnotherUser(holdAt: "machine" | "storage") {
        const bob = new ScriptedCore("@bob:test", "BOB");
        const alice = new ScriptedCore();
        scriptBootstrap(alice);
        const storage = memoryStorageFactory();
        const params = ALICE_STORE();
        const h = await setup((o) => real({ ...o, core: async (p) => (p.userId === "@bob:test" ? bob : alice) }), { params, storage, core: alice });
        h.respond = (r) => serverAnswer(r.body.includes("@bob:test") ? bob : alice, r);
        const gate = deferred();
        const reached = deferred();
        if (holdAt === "machine") {
            alice.beforeBootstrap = async () => {
                reached.resolve();
                await gate.promise;
            };
        } else {
            // The next read after the machine made the identity: the record's, just before it is written.
            const s = storage.stores.get(params.storeName) as MemoryDriverStorage;
            const read = s.get.bind(s);
            let hold = false;
            alice.beforeBootstrap = async () => {
                hold = true;
            };
            s.get = async (key) => {
                if (hold) {
                    hold = false;
                    reached.resolve();
                    await gate.promise;
                }
                return read(key);
            };
        }
        const boot = h.d.bootstrapCrossSigning();
        await reached.promise;
        must(await h.d.close());
        must(await h.d.open({ userId: "@bob:test", deviceId: "BOB", storeName: `bob-${machines++}`, passphrase: "p" }));
        gate.resolve();
        const old = await boot;
        await settled();
        return { old, bob: must(await h.d.crossSigningStatus()), sent: h.sent };
    }

    test("held inside the machine when the open ended: the machine's late answer writes nothing in the next open", async () => {
        const { old, bob, sent } = await heldThenAnotherUser("machine");
        assert.equal(!old.ok && old.error.code, "not-open");
        assert.equal(bob.heldIdentity, "none", "Bob's open has no record of Alice's identity");
        assert.equal(sent.filter((r) => r.kind === "signing-keys-upload").length, 0, "nothing of Alice's identity went out");
    });

    test("held at a read of the driver's storage when the open ended: the read's late answer writes nothing in the next open", async () => {
        const { old, bob, sent } = await heldThenAnotherUser("storage");
        assert.equal(!old.ok && old.error.code, "not-open");
        assert.equal(bob.heldIdentity, "none", "Bob's open has no record of Alice's identity");
        assert.equal(sent.filter((r) => r.kind === "signing-keys-upload").length, 0, "nothing of Alice's identity went out");
    });

    test("closed with nothing opened after: a bootstrap held at its upload answers not-open, and nothing more goes out", async () => {
        const h = await setup(real, { params: ALICE_STORE() });
        scriptBootstrap(h.core);
        const upload = deferred();
        h.respond = async (r) => {
            if (r.kind !== "signing-keys-upload") return serverAnswer(h.core, r);
            await upload.promise;
            return { ok: true, body: "{}" };
        };
        const boot = h.d.bootstrapCrossSigning();
        await sentWhen(h, (r) => r.kind === "signing-keys-upload");
        must(await h.d.close());
        const sentAtClose = h.sent.length;
        upload.resolve();
        failed(await boot, "not-open");
        await settled();
        assert.equal(h.sent.length, sentAtClose, "nothing was sent for the closed open");
    });

    test("closed while a sync reads its digest, with nothing opened after: the sync answers not-open, not a storage failure", async () => {
        const h = await setup(real, { params: ALICE_STORE() });
        // The digest is the sync's first wait: closed at once, the sync is still in it.
        const s = h.d.receiveSync(sync(null, "s1"));
        must(await h.d.close());
        failed(await s, "not-open");
        assert.equal(h.core.calls("receiveSyncChanges"), 0, "the machine never saw the sync");
    });

    test("closed while the open's own first drain waits on the network: the open answers not-open, not opened", async () => {
        const params = ALICE_STORE();
        const h = await setup(real, { params });
        must(await h.d.close());
        const gate = deferred();
        h.respond = async (r) => {
            if (r.kind === "keys-upload") await gate.promise;
            return serverAnswer(h.core, r);
        };
        h.core.queue.push({ kind: "keys-upload", id: "u-open", body: "{}" });
        const opening = h.d.open(params);
        await sentWhen(h, (r) => r.id === "u-open");
        must(await h.d.close());
        gate.resolve();
        failed(await opening, "not-open");
        failed(await h.d.flushRequests(), "not-open");
    });

    test("a step queued in an open that ended never starts; in the same open it does (control)", async () => {
        class Queued extends CryptoDriver {
            queue<T>(before: Promise<unknown>, fn: () => Promise<T>): Promise<T> {
                return this.afterQueue(before, fn);
            }
        }
        const h = await setup((o) => new Queued(o), { params: ALICE_STORE() });
        const d = h.d as Queued;
        let ran = 0;
        const same = deferred();
        const inOpen = d.queue(same.promise, async () => (ran += 1));
        same.resolve();
        await inOpen;
        assert.equal(ran, 1, "control: a queued step of the current open runs");
        const held = deferred();
        const ended = d.queue(held.promise, async () => (ran += 1));
        must(await h.d.close());
        held.resolve();
        await assert.rejects(ended);
        assert.equal(ran, 1, "the step of the ended open never ran");
    });
});

// ---------------------------------------------------------------- lifecycle calls on one instance

describe("lifecycle calls on one instance (open, close, destroy, recreate) run one at a time; each overlapping pair answers as the README's table says", () => {
    const OPEN_HOLDS: Hold[] = ["storage-open", "storage-read", "machine", "restore"];
    let stores = 0;

    /** The serialisation taken away: each lifecycle call runs at once (the control). */
    const unserialised: Make = (o) =>
        new (class extends CryptoDriver {
            protected override inLifecycle<T>(fn: () => Promise<T>): Promise<T> {
                return fn();
            }
        })(o);

    /** Neither guard: no lifecycle turn, and an open never learns that it ended (the code before this change, in effect). */
    const unguarded: Make = (o) =>
        new (class extends CryptoDriver {
            protected override inLifecycle<T>(fn: () => Promise<T>): Promise<T> {
                return fn();
            }
            protected override openAlive(): boolean {
                return true;
            }
        })(o);

    /** The lifecycle rig (test/support/lifecycle-rig.ts) with a driver made by `make`. */
    function rig(make: Make = real) {
        const r = lifecycleRig();
        return { ...r, d: make(r.options()) };
    }

    const at = (name: string): OpenParams => ({ ...ALICE, storeName: name, passphrase: "p" });
    const code = (r: Result<unknown>) => (r.ok ? "ok" : r.error.code);

    /** Whether another instance in the realm can open `name` now (no entry left behind for it). */
    async function freeInRealm(mem: ReturnType<typeof memoryStorageFactory>, name: string): Promise<boolean> {
        const other = new CryptoDriver({ core: async () => new ScriptedCore(), transport: { send: async () => ({ ok: true, body: "{}" }) }, storage: mem, recreateAfterStop: true });
        const r = await other.open(at(name));
        if (r.ok) must(await other.close());
        return r.ok;
    }

    async function openPlusOpen(make: Make, hold: Hold) {
        const r = rig(make);
        const a = `a-${stores++}`;
        const b = `b-${stores++}`;
        r.arm(hold);
        const first = r.d.open(at(a));
        await r.reached;
        const second = r.d.open(at(b));
        r.release();
        const answers = [code(await first), code(await second)];
        const live = r.live();
        await r.d.close();
        return { answers, live, after: r.live(), bFree: await freeInRealm(r.mem, b), aFree: await freeInRealm(r.mem, a) };
    }

    async function openPlusClose(make: Make, hold: Hold) {
        const r = rig(make);
        const a = `a-${stores++}`;
        r.arm(hold);
        const opening = r.d.open(at(a));
        await r.reached;
        const closing = r.d.close();
        r.release();
        return { answers: [code(await opening), code(await closing)], live: r.live(), aFree: await freeInRealm(r.mem, a) };
    }

    async function openPlusDestroy(make: Make, hold: Hold) {
        const r = rig(make);
        const a = `a-${stores++}`;
        r.arm(hold);
        const opening = r.d.open(at(a));
        await r.reached;
        const destroying = r.d.destroy(a);
        r.release();
        const answers = [code(await opening), code(await destroying)];
        return { answers, live: r.live(), storeLeft: r.mem.stores.has(a), aFree: await freeInRealm(r.mem, a) };
    }

    async function openPlusRecreate(make: Make, hold: Hold) {
        const r = rig(make);
        const a = `a-${stores++}`;
        r.arm(hold);
        const opening = r.d.open(at(a));
        await r.reached;
        const recreating = r.d.recreate();
        r.release();
        const answers = [code(await opening), code(await recreating)];
        const live = r.live();
        await r.d.close();
        return { answers, live, after: r.live() };
    }

    for (const hold of OPEN_HOLDS) {
        test(`open + open, the first held at its ${hold}: the first opens, the second answers already-open; one machine, one connection, no store left marked open`, async () => {
            const o = await openPlusOpen(real, hold);
            assert.deepEqual(o.answers, ["ok", "already-open"]);
            assert.deepEqual(o.live, { machines: 1, connections: 1 });
            assert.deepEqual(o.after, { machines: 0, connections: 0 });
            assert.deepEqual([o.aFree, o.bFree], [true, true], "neither store is left marked open in the realm");
        });
        test(`open + close, the open held at its ${hold}: the close waits, then ends the open (not-open); nothing left`, async () => {
            const o = await openPlusClose(real, hold);
            assert.deepEqual(o.answers, ["not-open", "ok"]);
            assert.deepEqual(o.live, { machines: 0, connections: 0 });
            assert.equal(o.aFree, true);
        });
        test(`open + destroy of its store, the open held at its ${hold}: the destroy waits, ends the open (not-open) and deletes the store`, async () => {
            const o = await openPlusDestroy(real, hold);
            assert.deepEqual(o.answers, ["not-open", "ok"]);
            assert.deepEqual(o.live, { machines: 0, connections: 0 });
            assert.equal(o.storeLeft, false, "the destroyed store is gone");
            assert.equal(o.aFree, true);
        });
        test(`open + recreate, the open held at its ${hold}: the recreate waits, ends the open (not-open) and opens again; one machine, one connection`, async () => {
            const o = await openPlusRecreate(real, hold);
            assert.deepEqual(o.answers, ["not-open", "ok"]);
            assert.deepEqual(o.live, { machines: 1, connections: 1 });
            assert.deepEqual(o.after, { machines: 0, connections: 0 });
        });
    }

    test("controls: without the lifecycle turn (and, for destroy and recreate, without the open's own number too) each open pair goes wrong (the first open held at its storage)", async () => {
        const oo = await openPlusOpen(unserialised, "storage-open");
        assert.ok(oo.answers[1] !== "already-open" || oo.live.machines !== 1 || !oo.aFree || !oo.bFree, `open + open: ${JSON.stringify(oo)}`);
        const oc = await openPlusClose(unserialised, "storage-open");
        assert.ok(oc.answers[0] !== "not-open" || oc.live.machines !== 0 || oc.live.connections !== 0, `open + close: ${JSON.stringify(oc)}`);
        // Here the open's own number is a second guard (a destroy ends it at its next wait): the control takes both away.
        const od = await openPlusDestroy(unguarded, "storage-open");
        assert.ok(od.storeLeft || od.answers[0] === "ok" || od.live.connections !== 0, `open + destroy: ${JSON.stringify(od)}`);
        const or = await openPlusRecreate(unguarded, "storage-open");
        assert.ok(or.live.machines !== 1 || or.live.connections !== 1 || or.after.machines !== 0 || or.after.connections !== 0, `open + recreate: ${JSON.stringify(or)}`);
    });

    test("an open ended part way by its store deleted under it (seen by a call meanwhile) closes the machine it made and its connection", async () => {
        const r = rig();
        const name = `a-${stores++}`;
        r.arm("machine");
        const opening = r.d.open(at(name));
        await r.reached;
        r.deleteUnder();
        failed(await r.d.health(), "store-deleted");
        r.release();
        failed(await opening, "not-open");
        assert.deepEqual(r.live(), { machines: 0, connections: 0 }, "nothing the ended open made is left");
        assert.equal(await freeInRealm(r.mem, name), true, "and the store is free in the realm: another instance opens it");
    });

    test("a lifecycle call that throws does not hold up the next one", async () => {
        let throwOnClose = true;
        const d = new CryptoDriver({
            core: async () => {
                const c = new ScriptedCore();
                // Not a promise: the drop's own catch cannot take it, so close() itself throws.
                (c as unknown as { close: () => Promise<void> }).close = () => {
                    if (throwOnClose) throw new Error("close refused (test)");
                    return Promise.resolve();
                };
                return c;
            },
            transport: { send: async () => ({ ok: true, body: "{}" }) },
            storage: memoryStorageFactory(),
            recreateAfterStop: true,
        });
        must(await d.open(at(`t-${stores++}`)));
        const closing = d.close();
        const next = d.open(at(`t-${stores++}`));
        await assert.rejects(closing, /close refused/);
        throwOnClose = false;
        must(await next);
    });

    async function destroyPlusOpen(make: Make) {
        const r = rig(make);
        const a = `a-${stores++}`;
        must(await r.d.open(at(a)));
        // A mark the old store holds: a later open of a new store has none.
        await r.mem.stores.get(a)?.write([["old-mark", true]]);
        r.arm("destroy");
        const destroying = r.d.destroy(a);
        await r.reached;
        const opening = r.d.open(at(a));
        r.release();
        const answers = [code(await destroying), code(await opening)];
        const fresh = r.mem.stores.has(a) && (await r.mem.stores.get(a)?.get("old-mark")) === undefined;
        const live = r.live();
        return { answers, fresh, live };
    }

    test("destroy + open of the same store, the destroy held at the deletion: the open waits, then opens a new store", async () => {
        const o = await destroyPlusOpen(real);
        assert.deepEqual(o.answers, ["ok", "ok"]);
        assert.equal(o.fresh, true, "the open's store is a new one, made after the deletion");
        assert.deepEqual(o.live, { machines: 1, connections: 1 });
        const c = await destroyPlusOpen(unserialised);
        assert.ok(!c.fresh || c.answers.join() !== "ok,ok", `control: the open ran during the deletion: ${JSON.stringify(c)}`);
    });

    async function recreatePlusRecreate(make: Make) {
        const r = rig(make);
        const a = `a-${stores++}`;
        must(await r.d.open(at(a)));
        r.arm("machine");
        const first = r.d.recreate();
        await r.reached;
        const second = r.d.recreate();
        r.release();
        const answers = [code(await first), code(await second)];
        const live = r.live();
        await r.d.close();
        return { answers, live, after: r.live() };
    }

    test("recreate + recreate, the first held at its new machine: the second waits, ends the first's open (not-open) and opens again; one machine", async () => {
        const o = await recreatePlusRecreate(real);
        assert.deepEqual(o.answers, ["not-open", "ok"]);
        assert.deepEqual(o.live, { machines: 1, connections: 1 });
        assert.deepEqual(o.after, { machines: 0, connections: 0 });
        // The first open's own number is a second guard here too: the control takes both away.
        const c = await recreatePlusRecreate(unguarded);
        assert.ok(c.answers.join() !== "not-open,ok" || c.live.machines !== 1 || c.after.machines !== 0, `control: ${JSON.stringify(c)}`);
    });

    async function recreatePlusOpen(make: Make) {
        const r = rig(make);
        const a = `a-${stores++}`;
        must(await r.d.open(at(a)));
        r.arm("machine");
        const recreating = r.d.recreate();
        await r.reached;
        const opening = r.d.open(at(a));
        r.release();
        const answers = [code(await recreating), code(await opening)];
        const live = r.live();
        await r.d.close();
        return { answers, live };
    }

    test("recreate + open, the recreate held at its new machine: the open waits, then answers already-open", async () => {
        const o = await recreatePlusOpen(real);
        assert.deepEqual(o.answers, ["ok", "already-open"]);
        assert.deepEqual(o.live, { machines: 1, connections: 1 });
        const c = await recreatePlusOpen(unserialised);
        assert.notDeepEqual(c.answers, o.answers, `control: the open ran during the recreate: ${JSON.stringify(c)}`);
    });

    async function closePlusClose(make: Make, twice: boolean) {
        const r = rig(make);
        must(await r.d.open(at(`a-${stores++}`)));
        r.arm("machine-close");
        const first = r.d.close();
        await r.reached;
        const second = twice ? r.d.close() : null;
        r.release();
        return { answers: [code(await first), ...(second ? [code(await second)] : [])], live: r.live() };
    }

    test("close + close, the first held at its machine's close: the second waits, then answers not-open (nothing is open)", async () => {
        const o = await closePlusClose(real, true);
        assert.deepEqual(o.answers, ["ok", "not-open"]);
        assert.deepEqual(o.live, { machines: 0, connections: 0 });
        // The control: one close alone answers ok, so the second's not-open is the first's doing.
        const c = await closePlusClose(real, false);
        assert.deepEqual(c.answers, ["ok"]);
    });
});

// ---------------------------------------------------------------- per-open state

describe("nothing of one open reaches the next (another user's included): every per-open field is reset in one place", () => {
    /** The instance's own fields that outlive an open, each for a stated reason. */
    const INSTANCE_FIELDS = new Set([
        // Fixed at construction.
        "options",
        "limits",
        "now",
        "roomAlgorithm",
        // The number of the current open: it only ever grows.
        "session",
        // What recreate() reopens; cleared by close() and destroy().
        "params",
        "mode",
        // The module's stop: only recreate() (with recreateAfterStop) clears it.
        "dead",
        // Latched until close().
        "deletedStore",
        // A failed sync must be fed again after recreate(): cleared by close().
        "failedSince",
        // The order of lifecycle calls.
        "lifecycleTurn",
    ]);
    /** Every port method is an own field too (the gate wraps each at construction). */
    const isPortMethod = (k: string) => (PORT_METHODS as readonly string[]).includes(k);
    /** Set by an open itself (the open's machine, storage and replay records): null before any open. */
    const SET_BY_OPEN = new Set(["core", "rawCore", "storage", "replay"]);

    const dirty = (v: unknown): unknown => {
        if (v instanceof Map) return new Map([["dirty", "dirty"]]);
        if (v instanceof Set) return new Set(["dirty"]);
        if (Array.isArray(v)) return [{ dirty: true }];
        if (v instanceof Promise) return new Promise(() => undefined);
        if (typeof v === "number") return v + 7;
        if (typeof v === "boolean") return !v;
        if (typeof v === "string") return `${v}-dirty`;
        if (v === null) return { dirty: true };
        return { dirty: true };
    };
    const shape = async (v: unknown): Promise<unknown> => {
        if (v instanceof Map) return ["Map", [...v]];
        if (v instanceof Set) return ["Set", [...v]];
        // A promise field is reset to a settled one: told apart from a pending one without any wait on work.
        if (v instanceof Promise) return ["Promise", await Promise.race([v.then(() => "settled", () => "settled"), Promise.resolve().then(() => Promise.resolve()).then(() => "pending")])];
        return v;
    };

    /** The fields that keep an ended open's value after close(), each made to differ from its value before any open first. */
    async function walk(make: Make): Promise<{ left: string[]; perOpen: number }> {
        const h = await setup(make, { params: ALICE_STORE() });
        const fresh = new CryptoDriver({ core: async () => new ScriptedCore(), transport: { send: async () => ({ ok: true, body: "{}" }) }, storage: memoryStorageFactory(), recreateAfterStop: true }) as unknown as Record<string, unknown>;
        const d = h.d as unknown as Record<string, unknown>;
        const perOpen = Object.keys(d).filter((k) => !INSTANCE_FIELDS.has(k) && !isPortMethod(k));
        // The open's own resources already differ; every other per-open field is made to.
        for (const k of perOpen) if (!SET_BY_OPEN.has(k)) d[k] = dirty(fresh[k]);
        must(await h.d.close());
        const left: string[] = [];
        for (const k of perOpen) {
            const [now, before] = [await shape(d[k]), await shape(fresh[k])];
            if (JSON.stringify(now) !== JSON.stringify(before)) left.push(k);
        }
        return { left, perOpen: perOpen.length };
    }

    test("every own field is either reset by close() to its value before any open, or named here as the instance's own with its reason", async () => {
        const w = await walk(real);
        assert.deepEqual(w.left, [], "fields that keep an ended open's value: reset them in resetOpenState, or name them in INSTANCE_FIELDS with a reason");
        assert.ok(w.perOpen > 20, `the walk found the per-open fields (${w.perOpen})`);
        // The control: a field left out of the reset is found.
        assert.deepEqual((await walk(keeping("lastCounts"))).left, ["lastCounts"], "control");
    });

    /** Alice's open (on her machine), something done in it, closed; then Bob opened on the same instance (his own machine). */
    async function aliceThenBob(make: Make, inAlice: (h: Harness) => Promise<void>, limits: Partial<DriverOptions["limits"]> = {}) {
        const alice = new ScriptedCore();
        const bob = new ScriptedCore("@bob:test", "BOB");
        const h = await setup((o) => make({ ...o, limits: { ...o.limits, ...limits }, core: async (p) => (p.userId === "@bob:test" ? bob : alice) }), { params: ALICE_STORE(), core: alice });
        await inAlice(h);
        must(await h.d.close());
        must(await h.d.open({ userId: "@bob:test", deviceId: "BOB", storeName: `bob-${machines++}`, passphrase: "p" }));
        return { h, alice, bob };
    }

    /** The reset taken away for some fields (the control). */
    const keeping =
        (...fields: string[]): Make =>
        (o) =>
            new (class extends CryptoDriver {
                protected override resetOpenState(): void {
                    const self = this as unknown as Record<string, unknown>;
                    const kept = fields.map((f) => [f, self[f] instanceof Map ? new Map(self[f] as Map<unknown, unknown>) : Array.isArray(self[f]) ? [...(self[f] as unknown[])] : self[f]] as const);
                    super.resetOpenState();
                    for (const [f, v] of kept) {
                        if (self[f] instanceof Map) for (const [k, x] of v as Map<unknown, unknown>) (self[f] as Map<unknown, unknown>).set(k, x);
                        else self[f] = v;
                    }
                }
            })(o);

    async function aliceIdentityChangedThenBob(make: Make) {
        const { h } = await aliceThenBob(make, async (h) => {
            const ownQuery = () => h.core.queue.push(h.core.request("keys-query", { device_keys: { "@alice:test": [] } }));
            h.core.identities.set("@alice:test", ownIdentity("OLD"));
            ownQuery();
            must(await h.d.receiveSync(sync(null, "s1")));
            must(await h.d.takeEvents());
            h.core.identities.set("@alice:test", ownIdentity("NEW"));
            ownQuery();
            must(await h.d.receiveSync(sync("s1", "s2")));
            // Alice's identity-changed event is queued, not taken, when her store closes.
        });
        return must(await h.d.takeEvents()).map((e) => e.type);
    }

    test("events not taken when an open ends are dropped: Bob never receives Alice's identity-changed event", async () => {
        assert.deepEqual((await aliceIdentityChangedThenBob(real)).filter((t) => t === "identity-changed"), []);
        assert.ok((await aliceIdentityChangedThenBob(keeping("events"))).includes("identity-changed"), "control: kept, Bob receives it");
    });

    async function aliceFlowThenBob(make: Make) {
        const { h } = await aliceThenBob(make, async (h) => {
            // A verification of her own other devices (no device named): a flow of Alice's open.
            must(await h.d.startVerification("@alice:test", null));
        });
        const listed = must(await h.d.verifications()).length;
        must(await h.d.receiveSync(sync(null, "b1")));
        const events = must(await h.d.takeEvents()).filter((e) => e.type === "verification").length;
        return { listed, events };
    }

    test("Alice's verification flow is not Bob's: Bob lists none, and his first sync reports none", async () => {
        assert.deepEqual(await aliceFlowThenBob(real), { listed: 0, events: 0 });
        const c = await aliceFlowThenBob(keeping("flows", "flowSnapshots"));
        assert.ok(c.listed > 0 || c.events > 0, `control: Alice's flow reaches Bob: ${JSON.stringify(c)}`);
    });

    test("Alice's key counts never feed Bob's machine: the earlier slices of Bob's first sync carry none", async () => {
        const check = async (make: Make) => {
            const alice = new ScriptedCore();
            const b = new ScriptedCore("@bob:test", "BOB");
            const h = await setup((o) => make({ ...o, limits: { ...o.limits, sliceEvents: 1 }, core: async (p) => (p.userId === "@bob:test" ? b : alice) }), { params: ALICE_STORE(), core: alice });
            must(await h.d.receiveSync({ ...sync(null, "s1"), oneTimeKeyCounts: { signed_curve25519: 7 } }));
            must(await h.d.close());
            must(await h.d.open({ userId: "@bob:test", deviceId: "BOB", storeName: `bob-${machines++}`, passphrase: "p" }));
            must(await h.d.receiveSync({ ...sync(null, "b1", pings(2)), oneTimeKeyCounts: { signed_curve25519: 50 } }));
            return b.syncInputs[0]?.counts;
        };
        assert.deepEqual(await check(real), {}, "Bob's first slice carries no counts of Alice's");
        assert.deepEqual(await check(keeping("lastCounts")), { signed_curve25519: 7 }, "control: Alice's counts reach Bob's machine");
    });
});

// ---------------------------------------------------------------- an open that ended: each remaining guard on its own

describe("an open that ended, each remaining guard on its own: nothing waits for it and nothing of it lands in the next open", () => {
    test("a bootstrap waiting for the old open's key upload stops when that upload answers; it never waits on the next open's upload", async () => {
        const h = await setup(real);
        h.core.bootstrap = { keysUpload: { kind: "keys-upload", id: "boot-keys", body: "{}" }, signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1") }, signatures: { kind: "signature-upload", id: "sig", body: "{}" } };
        const gates = new Map<string, ReturnType<typeof deferred>>([
            ["old-upload", deferred()],
            ["next-upload", deferred()],
        ]);
        h.respond = async (r) => {
            const g = r.id ? gates.get(r.id) : undefined;
            if (g) await g.promise;
            return serverAnswer(h.core, r);
        };
        // While the machine makes the identity (past the bootstrap's own drain), a drain starts a key upload.
        let oldFlush: Promise<unknown> = Promise.resolve();
        h.core.beforeBootstrap = async () => {
            h.core.beforeBootstrap = null;
            h.core.queue = [{ kind: "keys-upload", id: "old-upload", body: "{}" }];
            oldFlush = h.d.flushRequests();
            await sentWhen(h, (r) => r.id === "old-upload");
        };
        const boot = h.d.bootstrapCrossSigning();
        await sentWhen(h, (r) => r.id === "old-upload");
        // The bootstrap's device keys now wait for that upload's answer (its record written first).
        await settledRecord(h);
        must(await h.d.close());
        h.core.queue = [];
        must(await h.d.open(ALICE));
        h.core.queue = [{ kind: "keys-upload", id: "next-upload", body: "{}" }];
        const nextFlush = h.d.flushRequests();
        await sentWhen(h, (r) => r.id === "next-upload");
        (gates.get("old-upload") as { resolve: () => void }).resolve();
        // Were it to wait on the next open's upload, this would never end (the test's timeout reports it).
        failed(await boot, "not-open");
        await oldFlush;
        assert.equal(h.sent.filter((r) => r.id === "boot-keys").length, 0, "the old bootstrap's device keys never went out");
        (gates.get("next-upload") as { resolve: () => void }).resolve();
        must(await nextFlush);
    });

    test("a drain queued in the old open stops when the old drain ends; it never joins the next open's", async () => {
        const h = await setup(real);
        const gates = new Map<string, ReturnType<typeof deferred>>([
            ["old", deferred()],
            ["next", deferred()],
        ]);
        h.respond = async (r) => {
            const g = r.id ? gates.get(r.id) : undefined;
            if (g) await g.promise;
            return serverAnswer(h.core, r);
        };
        h.core.queue = [h.core.toDevice()];
        h.core.queue[0] = { ...h.core.queue[0], id: "old" } as OutgoingRequest;
        const running = h.d.flushRequests();
        await sentWhen(h, (r) => r.id === "old");
        const queued = h.d.flushRequests();
        must(await h.d.close());
        h.core.queue = [];
        must(await h.d.open(ALICE));
        h.core.queue = [{ ...h.core.toDevice(), id: "next" } as OutgoingRequest];
        const next = h.d.flushRequests();
        await sentWhen(h, (r) => r.id === "next");
        (gates.get("old") as { resolve: () => void }).resolve();
        failed(await running, "not-open");
        // Were it to join the next open's drain, this would wait for it, which is still held.
        failed(await queued, "not-open");
        (gates.get("next") as { resolve: () => void }).resolve();
        must(await next);
    });

    test("a sync whose release write is held when the store closes: its failure is the end, and nothing of it is kept for the next open", async () => {
        const storage = memoryStorageFactory();
        const h = await setup(real, { storage });
        const mem = storage.stores.get("(memory)") as MemoryDriverStorage;
        const write = mem.write.bind(mem);
        const held = deferred();
        const atRelease = deferred();
        mem.write = async (entries) => {
            if (entries.some(([k]) => k === "sync:last")) {
                atRelease.resolve();
                await held.promise;
                // The write itself fails (a storage error) once the open has ended.
                throw new Error("refused");
            }
            return write(entries);
        };
        const s = h.d.receiveSync(sync(null, "s1"));
        await atRelease.promise;
        must(await h.d.close());
        mem.write = write;
        must(await h.d.open(ALICE));
        held.resolve();
        failed(await s, "not-open");
        assert.equal((h.d as unknown as { unsaved: unknown }).unsaved, null, "the old sync's result is not kept in the next open");
    });

    test("the identity record is written before the first request of a bootstrap leaves: while the device keys upload, the gate is shut", async () => {
        const h = await setup(real, { params: ALICE_STORE() });
        h.core.bootstrap = { keysUpload: { kind: "keys-upload", id: "boot-keys", body: "{}" }, signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1") }, signatures: { kind: "signature-upload", id: "sig", body: "{}" } };
        const gate = deferred();
        h.respond = async (r) => {
            if (r.id === "boot-keys") await gate.promise;
            return serverAnswer(h.core, r);
        };
        await hybridRoom(h);
        const boot = h.d.bootstrapCrossSigning();
        await sentWhen(h, (r) => r.id === "boot-keys");
        const refused = failed(await h.d.encryptRoomEvent(encryptInput()), "own-identity-not-ready");
        assert.equal(refused.code === "own-identity-not-ready" && refused.reason, "identity-not-accepted");
        gate.resolve();
        await boot;
    });

    test("a machine call of an ended open that fails is answered not-open, not as the machine's failure, and leaves no failed sync behind", async () => {
        const h = await setup(real);
        const inMachine = deferred();
        const gate = deferred();
        h.core.beforeSync = async () => {
            inMachine.resolve();
            await gate.promise;
        };
        h.core.syncs = [new CoreError("failed", "the machine refused the sync")];
        const s = h.d.receiveSync(sync(null, "s1"));
        await inMachine.promise;
        must(await h.d.close());
        h.core.beforeSync = null;
        must(await h.d.open(ALICE));
        gate.resolve();
        failed(await s, "not-open");
        assert.equal((h.d as unknown as { failedSince: unknown }).failedSince, null, "no failed sync of the old open in the next");
    });

    test("a room's share held in the old open: the next open's encryption in the same room does not wait for it", async () => {
        const h = await setup(real);
        await hybridRoom(h);
        h.core.shareRequests = [];
        const inShare = deferred();
        const gate = deferred();
        h.core.shareGate = async () => {
            h.core.shareGate = null;
            inShare.resolve();
            await gate.promise;
        };
        const old = h.d.encryptRoomEvent(encryptInput());
        await inShare.promise;
        must(await h.d.close());
        must(await h.d.open(ALICE));
        // Were it queued behind the old share, this would never end (the test's timeout reports it).
        must(await h.d.encryptRoomEvent(encryptInput()));
        gate.resolve();
        failed(await old, "not-open");
    });

    test("a request in flight in the old open does not keep the next open from sending one with the same id", async () => {
        const h = await setup(real);
        const gate = deferred();
        let sends = 0;
        h.respond = async (r) => {
            if (r.id === "same") {
                sends += 1;
                if (sends === 1) await gate.promise;
            }
            return serverAnswer(h.core, r);
        };
        h.core.queue = [{ ...h.core.toDevice(), id: "same" } as OutgoingRequest];
        const old = h.d.flushRequests();
        await sentWhen(h, (r) => r.id === "same");
        must(await h.d.close());
        h.core.queue = [];
        must(await h.d.open(ALICE));
        h.core.queue = [{ ...h.core.toDevice(), id: "same" } as OutgoingRequest];
        must(await h.d.flushRequests());
        assert.equal(sends, 2, "the next open's request went out");
        gate.resolve();
        failed(await old, "not-open");
    });
});

// ---------------------------------------------------------------- room events of the machine's

rule(
    "a room event the machine hands out (an in-room verification's, plaintext) never reaches the transport, for an encrypted room or any other",
    async (make) => {
        const h = await setup(make);
        await hybridRoom(h);
        const roomEvent = (id: string, eventType: string, body: Record<string, unknown>): OutgoingRequest => ({ kind: "room-message", id, roomId: ROOM, eventType, txnId: id, body: JSON.stringify(body) });
        h.core.queue = [
            roomEvent("r1", "m.room.message", { msgtype: "m.key.verification.request", to: "@bob:test", from_device: "ALICE", methods: ["m.sas.v1"] }),
            roomEvent("r2", "m.key.verification.start", { method: "m.sas.v1" }),
            h.core.toDevice("m.key.verification.request"),
        ];
        const report = must(await h.d.flushRequests());
        assert.deepEqual(h.sent.filter((r) => r.kind === "room-message"), [], "no room event was handed to the transport");
        assert.equal(h.sent.filter((r) => r.kind === "to-device").length, 1, "the to-device request still went");
        assert.deepEqual([report.refusedRoomEvents, report.failed, report.failedKinds], [2, 0, []], "reported apart from failures to deliver");
        assert.equal(h.core.log.filter((l) => l.startsWith("markRequestAsSent:r")).length, 0, "and none is marked sent");
        // Never marked sent, the machine hands the same two out again: counted once each, by id.
        assert.deepEqual(h.core.queue.map((r) => r.id), ["r1", "r2"]);
        assert.equal(must(await h.d.flushRequests()).refusedRoomEvents, 2, "each drain reports what it did not send");
        const health = must(await h.d.health());
        assert.equal(health.refusedRoomEvents, 2, "health counts distinct requests, not drains");
        assert.equal(JSON.parse(JSON.stringify(health)).refusedRoomEvents, 2, "JSON-safe");
    },
    {
        "room events sent as given": (o) =>
            new (class extends CryptoDriver {
                protected override refusedRequest(): string | null {
                    return null;
                }
            })(o),
    },
);

// ---------------------------------------------------------------- the identity gate while an open restores it

describe("while an open restores the identity gate, no call gets through: the machine is in place only after the restore", () => {
    /** Keys held and no record (so the gate must shut); the reopen held inside its restore; three calls made then. */
    async function callsDuringRestore(make: Make) {
        const params = ALICE_STORE();
        const storage = memoryStorageFactory();
        const h = await setup(make, { params, storage });
        await hybridRoom(h);
        must(await h.d.close());
        h.core.heldMaster = "HELD-1";
        h.core.bootstrap = { keysUpload: null, signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("HELD-1") }, signatures: { kind: "signature-upload", id: "sig", body: "{}" } };
        h.core.queue = [h.core.toDevice()];
        const inRestore = deferred();
        const gate = deferred();
        const status = h.core.crossSigningStatus.bind(h.core);
        let first = true;
        h.core.crossSigningStatus = async () => {
            if (first) {
                first = false;
                inRestore.resolve();
                await gate.promise;
            }
            return status();
        };
        const sentBefore = h.sent.length;
        const opening = h.d.open(params);
        await inRestore.promise;
        const answers = [await h.d.encryptRoomEvent(encryptInput()), await h.d.startVerification("@alice:test", null), await h.d.flushRequests()].map((r) => (r.ok ? "ok" : r.error.code));
        const sentInWindow = h.sent.slice(sentBefore).map((r) => r.kind);
        gate.resolve();
        must(await opening);
        return { answers, sentInWindow, held: must(await h.d.crossSigningStatus()).heldIdentity };
    }

    test("encryptRoomEvent, startVerification and flushRequests during the restore answer not-open, and nothing is sent", async () => {
        const o = await callsDuringRestore(real);
        assert.deepEqual(o.answers, ["not-open", "not-open", "not-open"]);
        assert.deepEqual(o.sentInWindow, []);
        assert.equal(o.held, "unaccepted", "after the open, the gate is shut");
        // The control: the machine put in place before the restore (the two lines swapped): calls get through the gate.
        const c = await callsDuringRestore(
            (o) =>
                new (class extends CryptoDriver {
                    protected override async restoreOwnIdentity(core: CryptoCore): Promise<void> {
                        this.core = core;
                        return super.restoreOwnIdentity(core);
                    }
                })(o),
        );
        assert.ok(c.answers.includes("ok") || c.sentInWindow.length > 0, `control: a call got through during the restore: ${JSON.stringify(c)}`);
    });
});

// ---------------------------------------------------------------- recipient refusal and room-key discard

rule(
    "listed refused recipients never receive a key share or query: prepareRoom and encryptRoomEvent fail with recipient-refused and no user ids in the message",
    async (make) => {
        const AGENT = "@a00000000000000000001:test";
        const h = await setup((o) => make({ ...o, refuseUsers: (u) => u.startsWith("@a") }));
        await hybridRoom(h);
        const sentBefore = h.sent.length;
        const logBefore = h.core.log.length;

        const prep = await h.d.prepareRoom(ROOM, ["@alice:test", AGENT]);
        const prepErr = failed(prep, "recipient-refused");
        assert.ok(!prepErr.message.includes(AGENT), "error message must not contain user ids");
        assert.ok(!prepErr.message.includes("@alice:test"), "error message must not contain user ids");

        const enc = await h.d.encryptRoomEvent(encryptInput(["@alice:test", AGENT]));
        const encErr = failed(enc, "recipient-refused");
        assert.ok(!encErr.message.includes(AGENT), "error message must not contain user ids");

        // Zero transport requests and zero core calls (no updateTrackedUsers, no queryMembers, no shareRoomKey).
        assert.equal(h.sent.length, sentBefore);
        assert.equal(h.core.log.length, logBefore);

        // userDevices and identityState remain allowed for refused users.
        assert.equal((await h.d.userDevices(AGENT)).ok, true);
        assert.equal((await h.d.identityState(AGENT)).ok, true);

        // OpenParams.refuseUsers and setRefusedUsers also enforce refusal, and close() resets per-open refusal.
        const DYN = "@bot:test";
        const g = await setup(make, { params: { ...ALICE, refuseUsers: { localpartPattern: "^agent_" } } });
        await hybridRoom(g);
        failed(await g.d.prepareRoom(ROOM, ["@alice:test", "@agent_1:test"]), "recipient-refused");
        must(await g.d.setRefusedUsers([DYN]));
        failed(await g.d.encryptRoomEvent(encryptInput(["@alice:test", DYN])), "recipient-refused");
        // recreate() preserves both OpenParams.refuseUsers and setRefusedUsers.
        must(await g.d.recreate());
        failed(await g.d.prepareRoom(ROOM, ["@alice:test", "@agent_1:test"]), "recipient-refused");
        failed(await g.d.prepareRoom(ROOM, ["@alice:test", DYN]), "recipient-refused");
        // close() resets per-open refusal state before the next open.
        must(await g.d.close());
        must(await g.d.open(ALICE));
        must(await g.d.setRoomEncryption(ROOM, { algorithm: HYBRID_ROOM_ALGORITHM }));
        must(await g.d.prepareRoom(ROOM, ["@alice:test", "@agent_1:test", DYN]));
    },
    {
        "no recipient refusal check": (o) =>
            new (class extends CryptoDriver {
                protected override checkRefusedUsers(): CryptoError | null {
                    return null;
                }
            })(o),
    },
);

describe("refuseUsers validation, fail-closed predicate, and setRefusedUsers isolation", () => {
    test("rejects pathological or non-linear localpartPattern values with invalid-argument and enforces safe flat patterns", async () => {
        const makeDriver = () =>
            real({
                core: async () => new ScriptedCore(),
                transport: { send: async () => ({ ok: true, body: "{}" }) },
                storage: memoryStorageFactory(),
                recreateAfterStop: true,
            });
        for (const bad of [
            "^(a+)+$",
            "(a|aa)+",
            "([a-z]+)+",
            "(a)\\1",
            "(?=a)",
            "a**",
            "a{1,10000}",
            "a+?",
            "[a[b]]",
            "a*a*a*a*b",
            "a{0,255}a{0,255}a{0,255}b",
            "a+a+a+b",
            "\\w+\\w+\\w+b",
            "a*a*a*b",
            "[a-z]+[a-z]+[a-z]+b",
            ".*.*.*b",
            "^a*a*a*b$",
            "^a+a+b$",
            "agent",
            "^$",
        ]) {
            const d = makeDriver();
            const r = await d.open({ ...ALICE, refuseUsers: { localpartPattern: bad } });
            failed(r, "invalid-argument");
        }

        const p1 = await setup(real, { params: { ...ALICE, refuseUsers: { localpartPattern: "^a[a-z2-7]{20}$" } } });
        await hybridRoom(p1);
        failed(await p1.d.prepareRoom(ROOM, ["@alice:test", "@a22222222222222222222:test"]), "recipient-refused");
        must(await p1.d.prepareRoom(ROOM, ["@alice:test", "@bob:test"]));
        must(await p1.d.close());

        const p2 = await setup(real, { params: { ...ALICE, refuseUsers: { localpartPattern: "^bot_[0-9]+$" } } });
        await hybridRoom(p2);
        failed(await p2.d.prepareRoom(ROOM, ["@alice:test", "@bot_42:test"]), "recipient-refused");
        must(await p2.d.prepareRoom(ROOM, ["@alice:test", "@bot_alpha:test"]));
        must(await p2.d.close());

        // A 255-char pattern containing '/' preserves its original text across recreate() instead of escaping to >255 chars via RegExp.source.
        const maxSlashPattern = `^a[${"/".repeat(250)}]$`;
        assert.equal(maxSlashPattern.length, 255);
        const p3 = await setup(real, { params: { ...ALICE, refuseUsers: { localpartPattern: maxSlashPattern } } });
        await hybridRoom(p3);
        must(await p3.d.recreate());
        failed(await p3.d.prepareRoom(ROOM, ["@alice:test", "@a/:test"]), "recipient-refused");
        must(await p3.d.close());
    });

    test("throwing DriverOptions.refuseUsers predicate fails closed without calling transport or leaking user ids", async () => {
        const sent: OutgoingRequest[] = [];
        const core = new ScriptedCore();
        const SECRET_USER = "@sensitive_target:test";
        const d = real({
            core: async () => core,
            transport: {
                send: async (r) => {
                    sent.push(r);
                    return { ok: true, body: "{}" };
                },
            },
            storage: memoryStorageFactory(),
            recreateAfterStop: true,
            refuseUsers: (u) => {
                throw new Error(`refusal lookup failed for ${u}`);
            },
        });
        must(await d.open(ALICE));
        await hybridRoom({ d, core, sent, respond: () => ({ ok: true, body: "{}" }), storage: memoryStorageFactory() });
        const sentBefore = sent.length;
        const logBefore = core.log.length;

        const prep = await d.prepareRoom(ROOM, ["@alice:test", SECRET_USER]);
        assert.equal(prep.ok, false);
        if (!prep.ok) {
            assert.equal(prep.error.code, "internal");
            assert.ok(!prep.error.message.includes(SECRET_USER), "error message must not leak user ids");
            assert.ok(!prep.error.message.includes("@alice:test"), "error message must not leak user ids");
        }
        const enc = await d.encryptRoomEvent(encryptInput(["@alice:test", SECRET_USER]));
        assert.equal(enc.ok, false);
        if (!enc.ok) {
            assert.equal(enc.error.code, "internal");
            assert.ok(!enc.error.message.includes(SECRET_USER), "error message must not leak user ids");
        }
        assert.equal(sent.length, sentBefore);
        assert.equal(core.log.length, logBefore);
        must(await d.close());
    });

    test("setRefusedUsers([]) does not clear DriverOptions.refuseUsers or OpenParams.refuseUsers", async () => {
        const OPT_USER = "@opt_blocked:test";
        const OPEN_USER = "@open_blocked:test";
        const BOT_USER = "@bot_99:test";
        const DYN_USER = "@dyn_blocked:test";
        const core = new ScriptedCore();
        const d = real({
            core: async () => core,
            transport: { send: async () => ({ ok: true, body: "{}" }) },
            storage: memoryStorageFactory(),
            recreateAfterStop: true,
            refuseUsers: (u) => u === OPT_USER,
        });
        must(await d.open({ ...ALICE, refuseUsers: { localpartPattern: "^bot_[0-9]+$", userIds: [OPEN_USER] } }));
        await hybridRoom({ d, core, sent: [], respond: () => ({ ok: true, body: "{}" }), storage: memoryStorageFactory() });

        must(await d.setRefusedUsers([DYN_USER]));
        failed(await d.prepareRoom(ROOM, ["@alice:test", DYN_USER]), "recipient-refused");

        // Clearing dynamic refused users leaves DriverOptions.refuseUsers and OpenParams.refuseUsers intact.
        must(await d.setRefusedUsers([]));
        must(await d.prepareRoom(ROOM, ["@alice:test", DYN_USER]));
        failed(await d.prepareRoom(ROOM, ["@alice:test", OPT_USER]), "recipient-refused");
        failed(await d.prepareRoom(ROOM, ["@alice:test", OPEN_USER]), "recipient-refused");
        failed(await d.prepareRoom(ROOM, ["@alice:test", BOT_USER]), "recipient-refused");
        must(await d.close());
    });
});

describe("discardRoomKey()", () => {
    test("validates roomId, requires open and writable mode, and serializes in the room queue", async () => {
        const closed = real({ core: async () => new ScriptedCore(), transport: { send: async () => ({ ok: true, body: "{}" }) }, storage: memoryStorageFactory(), recreateAfterStop: true });
        failed(await closed.discardRoomKey(ROOM), "not-open");

        const h = await setup(real);
        failed(await h.d.discardRoomKey("not-a-room"), "invalid-argument");

        // Serializes in roomQueues behind an in-flight share.
        await hybridRoom(h);
        const inShare = deferred();
        const releaseShare = deferred();
        h.core.shareGate = async () => {
            inShare.resolve();
            await releaseShare.promise;
        };
        const prep = h.d.prepareRoom(ROOM, ["@alice:test"]);
        await inShare.promise;
        const discarding = h.d.discardRoomKey(ROOM);
        await settled();
        assert.equal(h.core.calls("discardRoomKey"), 0, "discardRoomKey waits for the room's in-flight share");
        releaseShare.resolve();
        must(await prep);
        must(await discarding);
        assert.equal(h.core.calls("discardRoomKey"), 1);

        // Decrypt-only mode refuses discardRoomKey with read-only.
        const params = ALICE_STORE();
        const storage = memoryStorageFactory();
        const main = await setup(real, { params, storage });
        must(await main.d.close());
        const reader = await setup(real, { params: { ...params, mode: "decrypt-only" }, storage });
        failed(await reader.d.discardRoomKey(ROOM), "read-only");
        must(await reader.d.close());
    });
});

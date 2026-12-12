// The driver's caller rules. Each rule is a check run twice: against the
// real driver, where it must pass, and against a control (a subclass with
// that rule's enforcement removed, or the driver with the rule's limit
// set to the unsafe value), where the same check must FAIL. A control that
// passes means the check does not test the rule.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CoreError, type CoreSyncInput, type CoreToDevice, type CryptoCore } from "../src/core.ts";
import { CryptoDriver, DEFAULT_LIMITS, HYBRID_ROOM_ALGORITHM, type DriverOptions } from "../src/driver.ts";
import { ABANDON_RESET_CONFIRMATION, err, ok, PENDING_RESET_POLICY, PORT_METHODS, RESET_CONFIRMATION, type ClientToDeviceEvent, type CryptoError, type OpenParams, type PrekeyHealthReport, type Result, type RoomEncryptionSettings, type SyncInput, type SyncOutput } from "../src/port.ts";
import { BUCKET, MAX_INDEX, ReplayGuard } from "../src/replay.ts";
import { driverKeys } from "../src/sealed-storage.ts";
import { digest } from "../src/validate.ts";
import { memoryStorageFactory, MemoryDriverStorage, StorageUnavailable, StoreDeleted } from "../src/storage.ts";
import type { OutgoingRequest, TransportResponse } from "../src/transport.ts";
import { settled } from "./support/clock.ts";
import { decrypted, deferred, ScriptedCore, signingKeysBody } from "./support/scripted-core.ts";

type Make = (options: DriverOptions) => CryptoDriver;
const real: Make = (o) => new CryptoDriver(o);

/** Runs `check` on the real driver (must pass) and on each control (must fail with an assertion). */
/**
 * A check bounded in time: one waiting on a step the code under test never
 * reaches fails with an assertion (an ordinary timer keeps the event loop
 * alive), instead of leaving the loop empty, which makes the runner cancel
 * every test after it.
 */
function bounded(check: Promise<void>, ms = 20_000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new assert.AssertionError({ message: `the check did not finish within ${ms} ms (a step it waits for never came)` })), ms);
    });
    return Promise.race([check, late]).finally(() => clearTimeout(timer));
}

function rule(name: string, check: (make: Make) => Promise<void>, controls: Record<string, Make>): void {
    describe(name, () => {
        test("holds with the driver", () => bounded(check(real)));
        for (const [label, make] of Object.entries(controls)) {
            test(`fails without it: ${label}`, async (t) => {
                const failure = await bounded(check(make)).then(
                    () => null,
                    (e: unknown) => e,
                );
                assert.ok(failure instanceof assert.AssertionError, `the control was not caught by the check (${String(failure)})`);
                // What the check caught, shown in the report so a reader can see it is the rule.
                t.diagnostic(failure.message.split("\n")[0] ?? "");
            });
        }
    });
}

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

async function setup(make: Make, extra: { params?: OpenParams; storage?: ReturnType<typeof memoryStorageFactory>; core?: ScriptedCore; recreateAfterStop?: boolean } = {}): Promise<Harness> {
    const core = extra.core ?? new ScriptedCore();
    const storage = extra.storage ?? memoryStorageFactory();
    const h: Harness = {
        core,
        sent: [],
        respond: (r) => serverAnswer(core, r),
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
                    return ok({ nextBatch: s.nextBatch, toDevice: [], roomKeys: [], undecryptableToDevice: 0, possiblyProcessedToDevice: 0, droppedToDevice: { tooLarge: 0, malformed: 0, refused: 0, trapped: 0, details: [] }, requests: { sent: 0, failed: 0, failedKinds: [] }, followUpError: null, fromStore: false });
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
            signingKeys: { kind: "signing-keys-upload", id: null, body: "{}", interactiveAuth: null },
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
            signingKeys: { kind: "signing-keys-upload", id: null, body: "{}", interactiveAuth: null },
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
                protected override async sendUploadWaiting(r: OutgoingRequest): Promise<void> {
                    await this.sendRequired(r);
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
                    if (claim) await this.sendRequired(claim);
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
                protected override async sendRequired(r: OutgoingRequest): Promise<void> {
                    await this.sendAndMark(r);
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
            return this.flush();
        }
        sendOne(r: OutgoingRequest) {
            return this.sendAndMark(r);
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

test("an identity reset makes a new identity, and its upload asks the transport for interactive auth", async () => {
    const h = await setup(real);
    h.core.bootstrap = {
        keysUpload: null,
        signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1"), interactiveAuth: "identity-reset" },
        signatures: { kind: "signature-upload", id: "sig", body: "{}" },
    };
    // An identity exists that this device holds no keys of: a bootstrap is refused, a reset is not.
    h.core.identities.set("@alice:test", { own: true, masterKey: "OLD", verified: false, needsApproval: false, verificationViolation: false });
    failed(await h.d.bootstrapCrossSigning(), "identity-exists");
    // A reset needs the person's confirmation, as a literal.
    for (const wrong of [undefined, null, "yes", true]) failed(await h.d.resetCrossSigning(wrong as unknown as typeof RESET_CONFIRMATION), "invalid-argument");
    assert.equal(h.core.calls("bootstrapCrossSigning:true"), 0, "no new identity without the confirmation");
    must(await h.d.resetCrossSigning(RESET_CONFIRMATION));
    assert.equal(h.core.calls("bootstrapCrossSigning:true"), 1);
    const upload = h.sent.find((r) => r.kind === "signing-keys-upload");
    assert.equal(upload?.kind === "signing-keys-upload" && upload.interactiveAuth, "identity-reset");
});

const ownIdentity = (masterKey: string) => ({ own: true, masterKey, verified: false, needsApproval: false, verificationViolation: false });

/** A reset scripted to make the identity NEW-1 over OLD, whose signing-keys upload the transport refuses until `h.respond` changes. */
async function resetRefused(make: Make, params: OpenParams = { ...ALICE, storeName: `reset-${machines++}`, passphrase: "p" }, storage = memoryStorageFactory(), firstIdentity = false) {
    const h = await setup(make, { storage, params });
    h.core.bootstrap = {
        keysUpload: null,
        signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1"), interactiveAuth: "identity-reset" },
        signatures: { kind: "signature-upload", id: "sig", body: "{}" },
    };
    if (!firstIdentity) h.core.identities.set("@alice:test", ownIdentity("OLD"));
    h.respond = (r) => (r.kind === "signing-keys-upload" ? fail("the person did not finish the interactive auth") : serverAnswer(h.core, r));
    const e = failed(await h.d.resetCrossSigning(RESET_CONFIRMATION), "transport-failed");
    // Which request failed, typed: the identity upload (its interactive auth), so the UI asks the transport why.
    assert.equal((e as { request: string | null }).request, "signing-keys-upload");
    h.respond = (r) => serverAnswer(h.core, r);
    return { h, params, storage };
}

const signingUploads = (h: Harness) => h.sent.filter((r) => r.kind === "signing-keys-upload").map((r) => Object.values((JSON.parse(r.body) as { master_key: { keys: Record<string, string> } }).master_key.keys)[0]);

rule(
    "a reset whose upload failed is finished with the same keys, never new ones; across a restart too",
    async (make) => {
        const { h, params, storage } = await resetRefused(make);
        const pending = must(await h.d.crossSigningStatus());
        // The pending reset is its own field: the status underneath is not hidden.
        assert.deepEqual([pending.status, pending.resetPending], ["verify-this-device", "signing-keys"]);
        failed(await h.d.bootstrapCrossSigning(), "identity-reset-pending");
        // The process stops and comes back (a reload): the machine kept the new identity's keys; the driver, the uploads.
        must(await h.d.close());
        const core = new ScriptedCore();
        core.identities.set("@alice:test", ownIdentity("OLD"));
        core.heldMaster = "NEW-1";
        core.bootstrap = { ...(h.core.bootstrap as NonNullable<ScriptedCore["bootstrap"]>), signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-2"), interactiveAuth: "identity-reset" } };
        const again = await setup(make, { storage, params, core });
        assert.equal(must(await again.d.crossSigningStatus()).resetPending, "signing-keys");
        must(await again.d.resetCrossSigning(RESET_CONFIRMATION));
        assert.equal(core.calls("bootstrapCrossSigning:true"), 0, "no second identity was made");
        assert.deepEqual(signingUploads(again), ["NEW-1"], "the same keys were sent again");
        assert.equal(must(await again.d.crossSigningStatus()).resetPending, null);
        must(await again.d.close());
    },
    {
        "the reset's upload not kept": (o) =>
            new (class extends CryptoDriver {
                protected override async pendingReset(): Promise<null> {
                    return null;
                }
            })(o),
    },
);

rule(
    "a pending reset is dropped, nothing sent, when the server's identity changed since (another device's reset) or the new keys are gone",
    async (make) => {
        // Another device of ours reset the identity meanwhile.
        const a = await resetRefused(make);
        a.h.core.identities.set("@alice:test", ownIdentity("OTHER-DEVICE"));
        const changed = failed(await a.h.d.resetCrossSigning(RESET_CONFIRMATION), "identity-reset-stale");
        assert.equal((changed as { reason: string }).reason, "identity-changed");
        assert.deepEqual(signingUploads(a.h), ["NEW-1"], "only the first, refused, attempt went out");
        assert.equal(must(await a.h.d.crossSigningStatus()).resetPending, null, "the pending reset is dropped");
        // The check reads the server's identity without giving the answer to the machine: given it, the
        // machine would let go of the reset's keys, and a resumable reset would read keys-lost.
        const c = await resetRefused(make);
        c.h.core.ownAnswerDiscards = true;
        must(await c.h.d.resetCrossSigning(RESET_CONFIRMATION));
        assert.deepEqual(signingUploads(c.h), ["NEW-1", "NEW-1"], "the resumable reset went up");
        // This device's machine discarded the new keys (a sync saw them unmatched).
        const b = await resetRefused(make);
        b.h.core.heldMaster = null;
        const lost = failed(await b.h.d.resetCrossSigning(RESET_CONFIRMATION), "identity-reset-stale");
        assert.equal((lost as { reason: string }).reason, "keys-lost");
        assert.deepEqual(signingUploads(b.h), ["NEW-1"]);
        // A stale reset sends nothing of itself: no signing keys, no signatures.
        for (const x of [a.h, b.h]) assert.equal(x.sent.filter((r) => r.kind === "signature-upload").length, 0, "no signatures of a stale reset");
    },
    {
        "the own-keys answer given to the machine during the check": (o) =>
            new (class extends CryptoDriver {
                protected override async serverMaster(core: CryptoCore): Promise<string | null> {
                    const q = await core.queryKeysForUsers([core.userId]);
                    await this.sendRequired(q);
                    const own = await core.identity(core.userId);
                    return own?.masterKey ?? null;
                }
            })(o),
        "resumed without the checks": (o) =>
            new (class extends CryptoDriver {
                protected override async resumable(_core: CryptoCore, pending: Parameters<CryptoDriver["resumable"]>[1]): ReturnType<CryptoDriver["resumable"]> {
                    return { stale: null, pending };
                }
            })(o),
    },
);

rule(
    "a reset whose identity was accepted is finished with the signatures only: the interactive auth (one of the daily resets) is not run again",
    async (make) => {
        // The signatures fail after the identity was accepted.
        const h = await setup(make, { params: { ...ALICE, storeName: `reset-${machines++}`, passphrase: "p" } });
        h.core.bootstrap = {
            keysUpload: null,
            signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1"), interactiveAuth: "identity-reset" },
            signatures: { kind: "signature-upload", id: "sig", body: "{}" },
        };
        h.core.identities.set("@alice:test", ownIdentity("OLD"));
        h.respond = (r) => {
            if (r.kind === "signing-keys-upload") h.core.identities.set("@alice:test", ownIdentity("NEW-1"));
            return r.kind === "signature-upload" ? fail("the network dropped") : serverAnswer(h.core, r);
        };
        const sig = failed(await h.d.resetCrossSigning(RESET_CONFIRMATION), "transport-failed");
        assert.equal((sig as { request: string | null }).request, "signature-upload", "the network, not the interactive auth: a retry costs no reset");
        assert.equal(must(await h.d.crossSigningStatus()).resetPending, "signatures");
        h.respond = (r) => serverAnswer(h.core, r);
        must(await h.d.resetCrossSigning(RESET_CONFIRMATION));
        assert.deepEqual(signingUploads(h), ["NEW-1"], "the identity went up once");
        assert.equal(h.sent.filter((r) => r.kind === "signature-upload").length, 2);
        // Accepted, and the answer lost: the server already holds the new identity; only the signatures go.
        const { h: g } = await resetRefused(make);
        g.core.identities.set("@alice:test", ownIdentity("NEW-1"));
        must(await g.d.resetCrossSigning(RESET_CONFIRMATION));
        assert.deepEqual(signingUploads(g), ["NEW-1"]);
    },
    {
        "the accepted stage not kept": (o) =>
            new (class extends CryptoDriver {
                protected override async resumable(_core: CryptoCore, pending: Parameters<CryptoDriver["resumable"]>[1]): ReturnType<CryptoDriver["resumable"]> {
                    return { stale: null, pending: { ...pending, stage: "signing-keys" } };
                }
            })(o),
    },
);

rule(
    "abandoning a pending reset: confirmed by a literal, sends nothing of it, and gives the machine our own keys so it returns to the server's identity",
    async (make) => {
    const { h } = await resetRefused(make);
    h.core.ownAnswerDiscards = true;
    // While pending, the machine holds the reset's identity as ours and verified: reported as not verified.
    h.core.identities.set("@alice:test", { ...ownIdentity("NEW-1"), verified: true });
    // This device signed too (the machine signs it with the reset's keys): still not trusted while pending.
    h.core.deviceSigned = true;
    const pending = must(await h.d.crossSigningStatus());
    assert.deepEqual([pending.ownIdentityVerified, pending.thisDeviceSigned, pending.thisDeviceTrusted], [false, true, false]);
    h.core.deviceSigned = false;
    const pendingOwn = must(await h.d.identityState("@alice:test"));
    assert.equal(pendingOwn.kind === "own" && pendingOwn.verified, false);
    h.core.identities.set("@alice:test", ownIdentity("OLD"));
    const before = h.sent.length;
    for (const wrong of [undefined, "yes", RESET_CONFIRMATION]) failed(await h.d.abandonIdentityReset(wrong as unknown as typeof ABANDON_RESET_CONFIRMATION), "invalid-argument");
    assert.equal(must(await h.d.crossSigningStatus()).resetPending, "signing-keys", "a wrong confirmation changes nothing");
    const state = must(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION));
    assert.deepEqual([state.resetPending, state.hasMaster], [null, false], "the machine let go of the reset's identity");
    const after = h.sent.slice(before);
    // Two reads of our own keys: one checked (never given to the machine), one given to it. Nothing of the reset.
    assert.deepEqual(after.map((r) => r.kind), ["keys-query", "keys-query"], "only our own keys were read: nothing of the reset went out");
    const r = await h.d.bootstrapCrossSigning();
    assert.equal(!r.ok && r.error.code, "identity-exists", "consistent with hasMaster: false");
    // With nothing pending, abandoning changes nothing and sends nothing.
    const sent = h.sent.length;
    assert.equal(must(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION)).resetPending, null);
    assert.equal(h.sent.length, sent);
    },
    {
        "only the record forgotten": (o) =>
            new (class extends CryptoDriver {
                protected override async returnToServerIdentity(): Promise<void> {}
            })(o),
    },
);

describe("abandoning a pending reset: refused when finishing is the answer, kept when the machine did not let go", () => {
    test("at stage signatures, abandon is refused with identity-reset-accepted: the reset stays pending and finishing sends only the signatures", async () => {
        const { h } = await resetRefused(real);
        h.respond = (r) => {
            if (r.kind === "signing-keys-upload") h.core.identities.set("@alice:test", ownIdentity("NEW-1"));
            return r.kind === "signature-upload" ? fail("the network dropped") : serverAnswer(h.core, r);
        };
        failed(await h.d.resetCrossSigning(RESET_CONFIRMATION), "transport-failed");
        h.respond = (r) => serverAnswer(h.core, r);
        assert.equal(must(await h.d.crossSigningStatus()).resetPending, "signatures");
        const before = h.sent.length;
        const e = failed(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION), "identity-reset-accepted");
        assert.match(e.message, /resetCrossSigning/, "the answer tells the caller to finish instead");
        assert.equal(h.sent.length, before, "nothing was read or sent: the stage alone decides");
        assert.equal(must(await h.d.crossSigningStatus()).resetPending, "signatures", "the reset stays pending");
        must(await h.d.resetCrossSigning(RESET_CONFIRMATION));
        const finished = h.sent.slice(before).map((r) => r.kind);
        assert.deepEqual([finished.filter((k) => k === "signing-keys-upload").length, finished.filter((k) => k === "signature-upload").length], [0, 1], "finishing sent only the signatures (no interactive auth)");
    });

    test("the server already holds the reset's identity (its answer was lost): refused with identity-reset-accepted, and the stage moves to signatures", async () => {
        const { h } = await resetRefused(real);
        h.core.ownAnswerDiscards = true;
        h.core.identities.set("@alice:test", ownIdentity("NEW-1"));
        failed(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION), "identity-reset-accepted");
        assert.equal(must(await h.d.crossSigningStatus()).resetPending, "signatures", "kept, as accepted");
        assert.equal(h.core.heldMaster, "NEW-1", "the machine still holds the reset's keys: the server's answer was not given to it");
        const uploads = signingUploads(h).length;
        must(await h.d.resetCrossSigning(RESET_CONFIRMATION));
        assert.equal(signingUploads(h).length, uploads, "the identity was not sent again");
    });

    test("a machine that did not let go of the reset's identity (a replayed or forged answer): identity-reset-pending, and the reset stays pending", async () => {
        const { h } = await resetRefused(real);
        // The machine ignores the answer (as with a replayed one it already processed): it keeps the reset's keys.
        h.core.ownAnswerDiscards = false;
        const e = failed(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION), "identity-reset-pending");
        assert.match(e.message, /still holds the reset's identity/);
        const state = must(await h.d.crossSigningStatus());
        assert.deepEqual([state.resetPending, h.core.heldMaster], ["signing-keys", "NEW-1"], "the record is kept: the reset can still be finished");
        // Once the machine takes the answer, abandon goes through.
        h.core.ownAnswerDiscards = true;
        assert.equal(must(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION)).resetPending, null);
    });

    test("the own-keys answer is untrusted: not a JSON object, or a master key of the wrong shape, decides nothing and keeps the reset pending", async () => {
        const { h } = await resetRefused(real);
        h.core.ownAnswerDiscards = true;
        h.respond = (r) => (r.kind === "keys-query" ? { ok: true, body: "<html>proxy error</html>" } : { ok: true, body: "{}" });
        const e = failed(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION), "transport-failed");
        assert.equal((e as { request: string | null }).request, "keys-query");
        assert.equal(must(await h.d.crossSigningStatus()).resetPending, "signing-keys", "kept");
        // A master key that is not an object: read as no identity on the server, so nothing is given to the machine
        // and the reset's keys stay held. The record is cleared (a first identity), but the keys are not lost.
        h.respond = (r) => (r.kind === "keys-query" ? { ok: true, body: JSON.stringify({ master_keys: { "@alice:test": "NEW-1" } }) } : { ok: true, body: "{}" });
        const held = must(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION));
        assert.deepEqual([held.resetPending, held.hasMaster, h.core.heldMaster], [null, true, "NEW-1"]);
    });

    test("a first identity abandoned: needs-bootstrap with the keys held, and a bootstrap uploads them and reaches ready", async () => {
        const { h } = await resetRefused(real, undefined, undefined, true);
        h.core.ownAnswerDiscards = true;
        const before = h.sent.length;
        const state = must(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION));
        assert.deepEqual([state.status, state.resetPending, state.hasMaster], ["needs-bootstrap", null, true], "no identity on the server: the keys held are this device's to upload");
        assert.deepEqual(h.sent.slice(before).map((r) => r.kind), ["keys-query"], "only the server's identity was read");
        h.respond = (r) => {
            if (r.kind === "signing-keys-upload") h.core.identities.set("@alice:test", { ...ownIdentity("NEW-1"), verified: true });
            if (r.kind === "signature-upload") h.core.deviceSigned = true;
            return serverAnswer(h.core, r);
        };
        const ready = must(await h.d.bootstrapCrossSigning());
        assert.equal(ready.status, "ready");
        assert.deepEqual(signingUploads(h), ["NEW-1", "NEW-1"], "the same keys (refused once, then uploaded without a reset)");
    });
});

/**
 * The quarantine, written out again here (not imported): a row changed in
 * the source without changing this one fails, and so does a method added to
 * the port without a row.
 */
const EXPECTED_PENDING_POLICY: Record<string, "allowed" | "refused"> = {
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
    decryptRoomEvent: "allowed",
    userDevices: "allowed",
    identityState: "allowed",
    acknowledgeIdentityChange: "refused",
    withdrawVerification: "refused",
    crossSigningStatus: "allowed",
    bootstrapCrossSigning: "refused",
    resetCrossSigning: "allowed",
    abandonIdentityReset: "allowed",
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

/** A driver with a reset pending at the given stage. */
async function pendingAt(stage: "signing-keys" | "signatures", make: Make = real): Promise<Harness> {
    const { h } = await resetRefused(make);
    if (stage === "signatures") {
        h.respond = (r) => {
            if (r.kind === "signing-keys-upload") h.core.identities.set("@alice:test", ownIdentity("NEW-1"));
            return r.kind === "signature-upload" ? fail("the network dropped") : serverAnswer(h.core, r);
        };
        failed(await h.d.resetCrossSigning(RESET_CONFIRMATION), "transport-failed");
        h.respond = (r) => serverAnswer(h.core, r);
    }
    assert.equal(must(await h.d.crossSigningStatus()).resetPending, stage);
    return h;
}

const QUARANTINE_MESSAGE = /a reset of the identity is pending .*waits until it is finished/;

describe("the quarantine while a reset is pending (one row per port method)", () => {
    test("the source's table has exactly one row per port method, each as specified here", () => {
        assert.deepEqual(Object.keys(PENDING_RESET_POLICY).sort(), [...PORT_METHODS].sort(), "a method without a row (or a row without a method)");
        assert.deepEqual(Object.keys(EXPECTED_PENDING_POLICY).sort(), [...PORT_METHODS].sort(), "this test's table is missing a method: add its row, with a reason in the source");
        for (const method of PORT_METHODS) assert.equal(PENDING_RESET_POLICY[method], EXPECTED_PENDING_POLICY[method], method);
    });

    for (const stage of ["signing-keys", "signatures"] as const) {
        test(`at stage ${stage}, every method behaves as its row says: a refused one reaches nothing (no machine call, no request)`, async () => {
            for (const method of PORT_METHODS) {
                const h = await pendingAt(stage);
                const calls = h.core.log.length;
                const sent = h.sent.length;
                const call = (h.d as unknown as Record<string, () => Promise<Result<unknown>>>)[method] as () => Promise<Result<unknown>>;
                const r = await call.call(h.d);
                const refused = !r.ok && r.error.code === "identity-reset-pending" && QUARANTINE_MESSAGE.test(r.error.message);
                assert.equal(refused ? "refused" : "allowed", EXPECTED_PENDING_POLICY[method], `${method} at ${stage}: ${JSON.stringify(r)}`);
                if (refused) {
                    assert.match((r as { error: CryptoError }).error.message, new RegExp(`\\(${stage}\\): ${method} waits`), "the answer names the stage and the method");
                    assert.deepEqual([h.core.log.length, h.sent.length], [calls, sent], `${method}: refused before reaching the machine or the transport`);
                }
            }
        });
    }

    test("a method with no row is refused (the allow-list is closed by default)", async () => {
        const h = await pendingAt("signing-keys");
        const quarantined = (h.d as unknown as { quarantined(m: string): CryptoError | null }).quarantined.bind(h.d);
        assert.equal(quarantined("aMethodAddedLater")?.code, "identity-reset-pending");
        assert.equal(quarantined("crossSigningStatus"), null);
    });

    test("with no reset pending, nothing is quarantined; finishing the reset lifts it", async () => {
        const h = await pendingAt("signing-keys");
        failed(await h.d.startVerification("@alice:test", null), "identity-reset-pending");
        h.core.ownAnswerDiscards = true;
        must(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION));
        const started = await h.d.startVerification("@alice:test", null);
        assert.ok(started.ok, `after abandon a verification starts: ${JSON.stringify(started)}`);
        const g = await pendingAt("signatures");
        must(await g.d.resetCrossSigning(RESET_CONFIRMATION));
        assert.ok((await g.d.startVerification("@alice:test", null)).ok, "after finishing a verification starts");
    });

    test("the quarantine is read from the store on open: a restart with a reset pending is quarantined at once", async () => {
        const { h, params, storage } = await resetRefused(real);
        must(await h.d.close());
        const g = await setup(real, { params, storage, core: h.core });
        failed(await g.d.startVerification("@alice:test", null), "identity-reset-pending");
        assert.equal(must(await g.d.crossSigningStatus()).resetPending, "signing-keys");
    });
});

rule(
    "while a reset is pending, the request loop never sends a signature upload: it is discarded (marked sent), and counted",
    async (make) => {
        const h = await pendingAt("signing-keys", make);
        const sig: OutgoingRequest = { kind: "signature-upload", id: "made-while-pending", body: JSON.stringify({ "@bob:test": {} }) };
        h.core.queue.push(sig);
        must(await h.d.flushRequests());
        assert.deepEqual(h.sent.filter((r) => r.kind === "signature-upload"), [], "nothing signed with the unaccepted identity went out");
        assert.equal(h.d.discardedSignatures, 1);
        assert.ok(!h.core.queue.some((r) => r.id === "made-while-pending"), "marked sent: the machine does not hand it out again");
        // Nothing pending: signatures go out as before.
        h.core.ownAnswerDiscards = true;
        must(await h.d.abandonIdentityReset(ABANDON_RESET_CONFIRMATION));
        h.core.queue.push({ ...sig, id: "made-after" });
        must(await h.d.flushRequests());
        assert.deepEqual(h.sent.filter((r) => r.kind === "signature-upload").map((r) => r.id), ["made-after"]);
    },
    {
        "the pending stage not kept beside the record": (o) =>
            new (class extends CryptoDriver {
                protected override async keepPendingReset(pending: Parameters<CryptoDriver["keepPendingReset"]>[0]): Promise<void> {
                    await super.keepPendingReset(pending);
                    this.pendingStage = null;
                }
            })(o),
    },
);

test("a reset cancels every verification not finished before making the new identity (none may sign with the identity it replaces)", async () => {
    const h = await setup(real);
    h.core.identities.set("@alice:test", ownIdentity("OLD"));
    const flow = must(await h.d.startVerification("@alice:test", null)).flowId;
    h.core.bootstrap = {
        keysUpload: null,
        signingKeys: { kind: "signing-keys-upload", id: null, body: signingKeysBody("NEW-1"), interactiveAuth: "identity-reset" },
        signatures: { kind: "signature-upload", id: "sig", body: "{}" },
    };
    const before = h.sent.length;
    h.respond = (r) => (r.kind === "signing-keys-upload" ? fail("the person did not finish the interactive auth") : serverAnswer(h.core, r));
    failed(await h.d.resetCrossSigning(RESET_CONFIRMATION), "transport-failed");
    assert.equal(h.core.calls("cancelVerification"), 1, "the open flow was cancelled");
    const kinds = h.sent.slice(before).map((r) => (r.kind === "to-device" ? `to-device:${(r as { eventType: string }).eventType}` : r.kind));
    assert.ok(kinds.indexOf("to-device:m.key.verification.cancel") >= 0 && kinds.indexOf("to-device:m.key.verification.cancel") < kinds.indexOf("signing-keys-upload"), `the cancel went before the identity: ${kinds.join(", ")}`);
    assert.ok(h.core.log.indexOf(`cancelVerification:${flow}`) < h.core.log.indexOf("bootstrapCrossSigning:true"), "cancelled before the new identity was made");
    assert.equal(must(await h.d.verification(flow)).phase, "cancelled");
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

test("the default bound on events held for a sync not released: 50,000 held fit, 50,500 are sync-unprocessable (the default slices of 500)", async () => {
    // Held: the events of the steps before the one that stops; the event after them stops the module.
    const STOPPER = 1_000_000;
    const run = async (count: number) => {
        const m = await machine(real);
        m.hooks.before = (input, core) => {
            if (has(input, STOPPER)) stop(core);
        };
        const r = await m.d.receiveSync(sync(null, "s1", [...pings(count), ping(STOPPER)]));
        return r.ok ? "ok" : r.error.code;
    };
    assert.equal(await run(50_000), "module-stopped", "50,000 held: within the bound, the stop is reported");
    assert.equal(await run(50_500), "sync-unprocessable", "50,500 held: past the bound");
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

test("a reset pending at stage signatures whose server identity is the one it replaced again is stale (identity-changed): nothing is signed", async () => {
    const h = await pendingAt("signatures");
    // The server shows the old identity again (another device reset back, or a stale answer): never signed over.
    h.core.identities.set("@alice:test", ownIdentity("OLD"));
    const before = h.sent.length;
    const e = failed(await h.d.resetCrossSigning(RESET_CONFIRMATION), "identity-reset-stale");
    assert.equal((e as { reason: string }).reason, "identity-changed");
    assert.deepEqual(h.sent.slice(before).filter((r) => r.kind === "signature-upload" || r.kind === "signing-keys-upload"), []);
});

test("the own-keys read before a pending reset resumes names its request when it fails", async () => {
    const { h } = await resetRefused(real);
    h.respond = (r) => (r.kind === "keys-query" ? fail() : serverAnswer(h.core, r));
    const e = failed(await h.d.resetCrossSigning(RESET_CONFIRMATION), "transport-failed");
    assert.equal((e as { request: string | null }).request, "keys-query");
    assert.equal(must(await h.d.crossSigningStatus()).resetPending, "signing-keys");
});

test("the identity upload's answer must be a JSON object, like every other answer", async () => {
    const h = await setup(real);
    h.core.bootstrap = {
        keysUpload: null,
        signingKeys: { kind: "signing-keys-upload", id: null, body: "{}", interactiveAuth: null },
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
    failed(await h.d.crossSigningStatus(), "store-unavailable");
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

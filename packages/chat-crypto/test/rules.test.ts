// The driver's caller rules. Each rule is a check run twice: against the
// real driver, where it must pass, and against a control (a subclass with
// that rule's enforcement removed, or the driver with the rule's limit
// set to the unsafe value), where the same check must FAIL. A control that
// passes means the check does not test the rule.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CoreError, type CoreToDevice, type CryptoCore } from "../src/core.ts";
import { CryptoDriver, HYBRID_ROOM_ALGORITHM, type DriverOptions } from "../src/driver.ts";
import { err, ok, RESET_CONFIRMATION, type ClientToDeviceEvent, type CryptoError, type OpenParams, type PrekeyHealthReport, type Result, type RoomEncryptionSettings, type SyncInput, type SyncOutput } from "../src/port.ts";
import { BUCKET, MAX_INDEX, ReplayGuard } from "../src/replay.ts";
import { driverKeys } from "../src/sealed-storage.ts";
import { digest } from "../src/validate.ts";
import { memoryStorageFactory, MemoryDriverStorage, StoreDeleted } from "../src/storage.ts";
import type { OutgoingRequest, TransportResponse } from "../src/transport.ts";
import { settled } from "./support/clock.ts";
import { decrypted, deferred, ScriptedCore } from "./support/scripted-core.ts";

type Make = (options: DriverOptions) => CryptoDriver;
const real: Make = (o) => new CryptoDriver(o);

/** Runs `check` on the real driver (must pass) and on each control (must fail with an assertion). */
function rule(name: string, check: (make: Make) => Promise<void>, controls: Record<string, Make>): void {
    describe(name, () => {
        test("holds with the driver", () => check(real));
        for (const [label, make] of Object.entries(controls)) {
            test(`fails without it: ${label}`, async (t) => {
                const failure = await check(make).then(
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
        respond: () => ({ ok: true, body: "{}" }),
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
                    return ok({ nextBatch: s.nextBatch, toDevice: [], roomKeys: [], undecryptableToDevice: 0, droppedToDevice: { tooLarge: 0, malformed: 0, refused: 0 }, requests: { sent: 0, failed: 0, failedKinds: [] }, followUpError: null, fromStore: false });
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
    store.failWrites = 1;
    failed(await h.d.receiveSync(sync(null, "s1")), "storage-failed");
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

test("a to-device event too large or not an event is dropped and counted; the sync goes on", async () => {
    const h = await setup(real);
    h.core.echo = plain;
    const huge = ping(1, { pad: "x".repeat(2 * 1_048_576) });
    const out = must(await h.d.receiveSync(sync(null, "s1", [huge, { type: 1 } as unknown as SyncInput["toDevice"][number], ping(2)])));
    assert.deepEqual([out.nextBatch, out.toDevice.length, out.droppedToDevice], ["s1", 1, { tooLarge: 1, malformed: 1, refused: 0 }]);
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
        signingKeys: { kind: "signing-keys-upload", id: null, body: "{}", interactiveAuth: "identity-reset" },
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

rule(
    "a reset whose upload failed is finished with the same keys, never new ones; across a restart too",
    async (make) => {
        const storage = memoryStorageFactory();
        const params = { ...ALICE, storeName: "reset", passphrase: "p" };
        const h = await setup(make, { storage, params });
        h.core.bootstrap = {
            keysUpload: null,
            signingKeys: { kind: "signing-keys-upload", id: null, body: JSON.stringify({ master_key: "NEW-1" }), interactiveAuth: "identity-reset" },
            signatures: { kind: "signature-upload", id: "sig", body: "{}" },
        };
        h.core.identities.set("@alice:test", { own: true, masterKey: "OLD", verified: false, needsApproval: false, verificationViolation: false });
        h.respond = (r) => (r.kind === "signing-keys-upload" ? fail("the person did not finish the interactive auth") : { ok: true, body: "{}" });
        failed(await h.d.resetCrossSigning(RESET_CONFIRMATION), "transport-failed");
        assert.equal(must(await h.d.crossSigningStatus()).status, "reset-pending");
        failed(await h.d.bootstrapCrossSigning(), "identity-reset-pending");
        // The process stops and comes back (a reload): the reset is still pending, with its keys.
        must(await h.d.close());
        const core = new ScriptedCore();
        core.identities.set("@alice:test", { own: true, masterKey: "OLD", verified: false, needsApproval: false, verificationViolation: false });
        core.bootstrap = { ...(h.core.bootstrap as NonNullable<ScriptedCore["bootstrap"]>), signingKeys: { kind: "signing-keys-upload", id: null, body: JSON.stringify({ master_key: "NEW-2" }), interactiveAuth: "identity-reset" } };
        const again = await setup(make, { storage, params, core });
        assert.equal(must(await again.d.crossSigningStatus()).status, "reset-pending");
        must(await again.d.resetCrossSigning(RESET_CONFIRMATION));
        assert.equal(core.calls("bootstrapCrossSigning:true"), 0, "no second identity was made");
        const sent = again.sent.filter((r) => r.kind === "signing-keys-upload").map((r) => JSON.parse(r.body).master_key);
        assert.deepEqual(sent, ["NEW-1"], "the same keys were sent again");
        assert.notEqual(must(await again.d.crossSigningStatus()).status, "reset-pending");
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
    // Another passphrase finds nothing: the names are keyed too.
    const wrong = new CryptoDriver({ core: async () => new ScriptedCore(), transport: { send: async () => ({ ok: true, body: "{}" }) }, storage, recreateAfterStop: true });
    must(await wrong.open({ ...ALICE, storeName: "sealed", passphrase: "another" }));
    assert.equal(must(await wrong.roomSupport("!room-id-in-the-clear:test")).status, "not-encrypted");
    must(await wrong.close());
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
        for (let round = 0; round < 2; round++) {
            failed(await h.d.encryptRoomEvent(encryptInput()), "store-deleted");
            failed(await h.d.decryptRoomEvent(roomEvent("$e")), "store-deleted");
            failed(await h.d.flushRequests(), "store-deleted");
            failed(await h.d.receiveSync(sync(null, "s1")), "store-deleted");
            failed(await h.d.health(), "store-deleted");
            failed(await h.d.recreate(), "store-deleted");
            failed(await h.d.open({ ...ALICE, storeName: "other", passphrase: "p" }), "store-deleted");
        }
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

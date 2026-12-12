// The driver's caller rules. Each rule is a check run twice: against the
// real driver, where it must pass, and against a control (a subclass with
// that rule's enforcement removed, or the driver with the rule's limit
// set to the unsafe value), where the same check must FAIL. A control that
// passes means the check does not test the rule.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CoreError, type CryptoCore } from "../src/core.ts";
import { CryptoDriver, HYBRID_ROOM_ALGORITHM, type DriverOptions } from "../src/driver.ts";
import { err, ok, type CryptoError, type OpenParams, type PrekeyHealthReport, type Result, type RoomEncryptionSettings, type SyncInput, type SyncOutput } from "../src/port.ts";
import { ReplayGuard } from "../src/replay.ts";
import { memoryStorageFactory, MemoryDriverStorage } from "../src/storage.ts";
import type { OutgoingRequest, TransportResponse } from "../src/transport.ts";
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
                protected override syncGate(): CryptoError | null {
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
                    return ok({ nextBatch: s.nextBatch, toDevice: [], roomKeys: [], undecryptableToDevice: 0, requests: { sent: 0, failed: 0, failedKinds: [] }, followUpError: null });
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
        assert.deepEqual([replay.kind, (replay as { firstEventId?: string }).firstEventId], ["replay", "$first"]);
        const events = must(await h.d.takeEvents());
        assert.ok(events.some((e) => e.type === "replay-detected"));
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

describe("the replay records are bounded and fail closed", () => {
    const fill = async (guard: ReplayGuard, sessions: number, indices: number) => {
        let t = 0;
        for (let s = 0; s < sessions; s++) for (let i = 0; i < indices; i++) await guard.check(ROOM, `S${s}`, i, `$e${s}-${i}-${t++}`);
    };
    const check = async (limits: { perSession: number; sessions: number } | undefined) => {
        const storage = new MemoryDriverStorage();
        let now = 0;
        const guard = new ReplayGuard(storage, () => now++, limits);
        await fill(guard, 30, 12);
        const metas = (await storage.keys("replay:m:")).length;
        assert.ok(metas <= 10, `${metas} sessions kept records (bound 10)`);
        // A session past its bound, or evicted, never decrypts as new: its events are refused.
        assert.equal((await guard.check(ROOM, "S0", 0, "$again")).verdict, "window-passed");
        assert.equal((await guard.check(ROOM, "S29", 11, "$late")).verdict, "window-passed");
    };
    test("holds with the bounds", () => check({ perSession: 10, sessions: 10 }));
    test("fails without it: the default (larger) bounds kept for this many sessions", async (t) => {
        const failure = await check(undefined).then(
            () => null,
            (e: unknown) => e,
        );
        assert.ok(failure instanceof assert.AssertionError);
        t.diagnostic(failure.message.split("\n")[0] ?? "");
    });
});

rule(
    "a kept to-device event is handed to the client once, across restarts",
    async (make) => {
        const storage = memoryStorageFactory();
        const params = { ...ALICE, storeName: "to-device", passphrase: "p" };
        const event = { kind: "plaintext" as const, event: { sender: "@bob:test", type: "org.example.ping", content: { n: 1 } } };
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
                protected override async dedupeToDevice(events: readonly import("../src/port.ts").ClientToDeviceEvent[]) {
                    return [...events];
                }
            })(o),
    },
);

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
    ];
    for (const [argument, call] of bad) {
        const e = failed(await call, "invalid-argument");
        assert.equal((e as { argument: string }).argument, argument);
    }
    assert.deepEqual(h.core.log, []);
});

// WasmCore and WasmCrypto over a scripted stand-in for the binding: argument
// checks before anything crosses, error mapping, the trust mapping, and a
// stopped module (a trap, a panic report, a call that never settles)
// stopping every machine of the module instance for good.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CoreError } from "../src/core.ts";
import type { SenderTrust } from "../src/port.ts";
import type { HybridBinding } from "../src/wasm/binding.ts";
import * as v from "../src/validate.ts";
import { stopModule, WasmCore, type WasmCoreOptions } from "../src/wasm/core.ts";
import { memoryStorageFactory } from "../src/storage.ts";
import { WasmCrypto } from "../src/wasm/index.ts";
import { ManualClock, settled } from "./support/clock.ts";

class Id {
    readonly s: string;
    constructor(s: string) {
        this.s = s;
    }
    toString() {
        return this.s;
    }
}

const key = (s: string) => ({ toBase64: () => s });

interface Script {
    healthy: boolean;
    initialized: number;
    calls: string[];
    outgoing: () => Promise<unknown[]>;
    sync: () => Promise<unknown[]>;
    encrypt: () => Promise<string>;
    decrypt: () => Promise<unknown>;
    invalidate: (room: unknown) => Promise<boolean>;
    freed: number;
}

/** A binding stand-in: just what the calls under test touch. */
function fakeBinding(): { b: HybridBinding; s: Script } {
    const s: Script = {
        healthy: true,
        initialized: 0,
        calls: [],
        outgoing: async () => [],
        sync: async () => [],
        encrypt: async () => JSON.stringify({ algorithm: "x", ciphertext: "c" }),
        decrypt: async () => {
            throw new Error("not scripted");
        },
        invalidate: async (room: unknown) => {
            s.calls.push(`invalidateGroupSession:${String(room)}`);
            return true;
        },
        freed: 0,
    };
    const machine = {
        identityKeys: { ed25519: key("ed"), curve25519: key("curve") },
        updateTrackedUsers: async () => {
            s.calls.push("updateTrackedUsers");
        },
        outgoingRequests: () => {
            s.calls.push("outgoingRequests");
            return s.outgoing();
        },
        receiveSyncChanges: () => {
            s.calls.push("receiveSyncChanges");
            return s.sync();
        },
        markRequestAsSent: async (_id: string, _type: number, body: string) => {
            s.calls.push(`markRequestAsSent:${body.length}`);
            return true;
        },
        invalidateGroupSession: (room: unknown) => s.invalidate(room),
        // No identity keys held (the driver reads this at open).
        crossSigningStatus: async () => ({ hasMaster: false, hasSelfSigning: false, hasUserSigning: false }),
        close: () => s.calls.push("close"),
    };
    class FakeRoomId extends Id {
        free() {
            s.freed += 1;
        }
    }
    const b = {
        OlmMachine: {
            initialize: async () => {
                s.initialized += 1;
                return machine;
            },
        },
        UserId: Id,
        DeviceId: Id,
        RoomId: FakeRoomId,
        DeviceLists: class {},
        EncryptionSettings: class {},
        DecryptionSettings: class {},
        RequestType: { KeysUpload: 0, KeysQuery: 1, KeysClaim: 2, ToDevice: 3, SignatureUpload: 4, RoomMessage: 5, KeysBackup: 6 },
        ProcessedToDeviceEventType: {},
        VerificationMethod: { SasV1: 0 },
        VerificationRequestPhase: {},
        TrustRequirement: { Untrusted: 0 },
        hybridModuleHealthy: () => s.healthy,
        hybridRoomAlgorithm: () => "x.megolm.v1.aes-sha2.olm-mlkem768",
        encryptRoomEventChecked: (_m: unknown, room: string) => {
            s.calls.push(`encryptRoomEventChecked:${room}`);
            return s.encrypt();
        },
        decryptRoomEventChecked: () => {
            s.calls.push("decryptRoomEventChecked");
            return s.decrypt();
        },
    };
    return { b: b as unknown as HybridBinding, s };
}

const params = { userId: "@alice:test", deviceId: "ALICE", storeName: null, passphrase: null };
const fast: WasmCoreOptions = { callTimeoutMs: 20, syncTimeoutMs: 20, openTimeoutMs: 20 };
const never = () => new Promise<never>(() => undefined);

async function rejectsWith(p: Promise<unknown>, code: CoreError["code"]): Promise<CoreError> {
    const e = await p.then(
        () => assert.fail(`expected ${code}`),
        (x: unknown) => x,
    );
    assert.ok(e instanceof CoreError, String(e));
    assert.equal(e.code, code, e.message);
    return e;
}

describe("arguments are checked before they cross", () => {
    test("open refuses a malformed user before the machine is created", async () => {
        const { b, s } = fakeBinding();
        const port = new WasmCrypto({ binding: b, transport: { send: async () => ({ ok: true, body: "{}" }) } });
        const r = await port.open({ ...params, userId: 42 as unknown as string });
        assert.equal(r.ok, false);
        assert.equal(!r.ok && r.error.code, "invalid-argument");
        assert.equal(s.initialized, 0);
    });

    test("the core refuses bad arguments itself (it is not only the driver's job)", async () => {
        const { b, s } = fakeBinding();
        const core = await WasmCore.open(b, params, fast);
        await assert.rejects(core.encryptRoomEvent("not a room", "m.room.message", "{}"), /roomId/);
        await assert.rejects(core.encryptRoomEvent("!r:test", "m.room.message", "[1]"), /content/);
        await assert.rejects(core.decryptRoomEvent("!r:test", "{\"a\": "), SyntaxError);
        await assert.rejects(core.updateTrackedUsers(["nobody"]), /users\[0\]/);
        assert.deepEqual(
            s.calls.filter((c) => c !== "close"),
            [],
        );
    });

    // Measured on the release binding: a key claim answer is about 1.9 KB per device, so a share to 1,000 members takes ~2 MB.
    test("a server's answer for a large room (3 MB) reaches the machine; the bound for answers is MAX_RESPONSE, not MAX_JSON", async () => {
        const { b, s } = fakeBinding();
        const core = await WasmCore.open(b, params, fast);
        const big = JSON.stringify({ one_time_keys: { "@m:test": { D: { k: "x".repeat(3 * 1_048_576) } } } });
        await core.markRequestAsSent("r1", "keys-claim", big);
        assert.deepEqual(s.calls.filter((c) => c.startsWith("markRequestAsSent")), [`markRequestAsSent:${big.length}`]);
        assert.ok(v.MAX_RESPONSE >= 32 * 1_048_576);
        // The control: the argument bound would have refused it.
        assert.throws(() => v.jsonObject(JSON.parse(big) as unknown, "response"), /longer than 1048576/);
        assert.throws(() => v.jsonObject(JSON.parse(big) as unknown, "response", 1_048_576 * 2), /longer than/);
    });
});

describe("binding errors become typed errors", () => {
    const cases: [string, unknown, CoreError["code"]][] = [
        ["MegolmDecryptionError MissingRoomKey", { code: 0, description: "missing", maybe_withheld: "m.unverified" }, "missing-key"],
        ["MegolmDecryptionError UnknownMessageIndex", { code: 1, description: "unknown index" }, "missing-key"],
        ["MegolmDecryptionError MismatchedSender", { code: 7, description: "mismatched" }, "sender-mismatch"],
        ["MegolmDecryptionError other", { code: 3, description: "bad mac" }, "decryption-failed"],
        ["NotHybridError", Object.assign(new Error("not hybrid"), { name: "NotHybridError" }), "not-hybrid"],
        ["SenderMismatchError", Object.assign(new Error("spoofed"), { name: "SenderMismatchError" }), "sender-mismatch"],
        ["TypeError", new TypeError("expected a string"), "invalid-argument"],
        ["anything else", new Error("something"), "failed"],
    ];
    for (const [name, thrown, code] of cases) {
        test(`${name} -> ${code}`, async () => {
            const { b, s } = fakeBinding();
            const core = await WasmCore.open(b, params, fast);
            s.decrypt = () => Promise.reject(thrown);
            const e = await rejectsWith(core.decryptRoomEvent("!r:test", "{}"), code);
            if (name.endsWith("MissingRoomKey")) assert.equal(e.withheldCode, "m.unverified");
            assert.equal(core.healthy(), true, "an ordinary error does not stop the module");
        });
    }

    test("RoomKeyNotSharedError -> room-key-not-shared", async () => {
        const { b, s } = fakeBinding();
        const core = await WasmCore.open(b, params, fast);
        s.encrypt = () => Promise.reject(Object.assign(new Error("share first"), { name: "RoomKeyNotSharedError" }));
        await rejectsWith(core.encryptRoomEvent("!r:test", "m.room.message", "{}"), "room-key-not-shared");
    });

    test("a decryption labelled with another algorithm is refused as not hybrid", async () => {
        const { b, s } = fakeBinding();
        const core = await WasmCore.open(b, params, fast);
        s.decrypt = async () => ({ algorithm: "m.megolm.v1.aes-sha2" });
        await rejectsWith(core.decryptRoomEvent("!r:test", "{}"), "not-hybrid");
    });
});

describe("trust is mapped explicitly, and anything unknown is least trusted", () => {
    const TRUSTS: [string, SenderTrust][] = [
        ["verified", "verified"],
        ["unverified-identity", "unverified"],
        ["identity-changed", "identity-changed"],
        ["unsigned-device", "unsigned-device"],
        ["unknown-device", "unknown-device"],
        ["a-state-added-later", "insecure-source"],
        ["", "insecure-source"],
    ];
    const mapped = async (trust: string): Promise<string> => {
        const { b, s } = fakeBinding();
        const core = await WasmCore.open(b, params, fast);
        const shield = { color: "none", code: null, message: null };
        s.decrypt = async () => ({
            algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768",
            decrypted: { event: "{}", sender: new Id("@bob:test"), senderDevice: new Id("BOB") },
            trust,
            shieldStrict: shield,
            shieldLax: shield,
            sessionId: "S",
            messageIndex: 0,
        });
        return (await core.decryptRoomEvent("!r:test", "{}")).trust;
    };
    const check = async (map: (t: string) => Promise<string>) => {
        for (const [from, to] of TRUSTS) assert.equal(await map(from), to, `trust "${from}"`);
    };
    test("holds with WasmCore", () => check(mapped));
    test("fails without it: a mapping that passes the binding's value through", async () => {
        await assert.rejects(
            check(async (t) => (t === "unverified-identity" ? "unverified" : t)),
            assert.AssertionError,
        );
    });
});

describe("shields: a colour this build does not know reads as red", () => {
    for (const [color, expected] of [["red", "red"], ["grey", "grey"], ["none", "none"], ["purple", "red"], ["", "red"]] as const) {
        test(`"${color}" -> ${expected}`, async () => {
            const { b, s } = fakeBinding();
            const core = await WasmCore.open(b, params, fast);
            const shield = { color, code: null, message: null };
            s.decrypt = async () => ({
                algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768",
                decrypted: { event: "{}", sender: new Id("@bob:test"), senderDevice: new Id("BOB") },
                trust: "verified",
                shieldStrict: shield,
                shieldLax: shield,
                sessionId: "S",
                messageIndex: 0,
            });
            const out = await core.decryptRoomEvent("!r:test", "{}");
            assert.deepEqual([out.shieldStrict.color, out.shieldLax.color], [expected, expected]);
        });
    }
});

describe("a stopped module is fatal", () => {
    test("a call that does not settle stops the module: it, the calls pending and every later call reject", async () => {
        const { b, s } = fakeBinding();
        const one = await WasmCore.open(b, params, fast);
        const two = await WasmCore.open(b, params, { callTimeoutMs: 10_000, syncTimeoutMs: 10_000, openTimeoutMs: 10_000 });
        s.encrypt = never;
        const pending = two.encryptRoomEvent("!r:test", "m.room.message", "{}");
        s.outgoing = never;
        await rejectsWith(one.outgoingRequests(), "module-stopped");
        // The other machine of the same module instance: its pending call rejected, and nothing reaches the module again.
        await rejectsWith(pending, "module-stopped");
        const before = s.calls.length;
        await rejectsWith(two.encryptRoomEvent("!r:test", "m.room.message", "{}"), "module-stopped");
        await rejectsWith(one.close().then(() => one.outgoingRequests()), "module-stopped");
        assert.equal(s.calls.length, before, "a call reached the stopped module");
        assert.equal(one.healthy(), false);
        assert.match(one.stopReason() ?? "", /did not settle/);
    });

    test("a stop's reason names the call and the error's class, never the module's text", async () => {
        const { b, s } = fakeBinding();
        const core = await WasmCore.open(b, params, fast);
        s.encrypt = () => Promise.reject(Object.assign(new Error("panicked at 'attack at dawn'"), { name: "RuntimeError" }));
        await rejectsWith(core.encryptRoomEvent("!r:test", "m.room.message", "{}"), "module-stopped");
        assert.equal(core.stopReason(), "encryptRoomEventChecked: RuntimeError");
    });

    test("a stop is attributed to the machine and call that caused it (a trap or its guard), never to another machine", async () => {
        const sync = { toDevice: [], changed: [], left: [], counts: {}, unusedFallback: null };
        // A trap in A's sync call: A's stoppedIn names it; B, whose call was pending, gets null.
        {
            const { b, s } = fakeBinding();
            const a = await WasmCore.open(b, params, fast);
            const other = await WasmCore.open(b, { ...params, userId: "@bob:test", deviceId: "BOB" }, { callTimeoutMs: 10_000, syncTimeoutMs: 10_000, openTimeoutMs: 10_000 });
            s.encrypt = never;
            const pending = other.encryptRoomEvent("!r:test", "m.room.message", "{}");
            s.sync = () => Promise.reject(Object.assign(new Error("unreachable"), { name: "RuntimeError" }));
            await rejectsWith(a.receiveSyncChanges(sync), "module-stopped");
            await rejectsWith(pending, "module-stopped");
            assert.deepEqual([a.stoppedIn(), other.stoppedIn()], ["receiveSyncChanges", null]);
        }
        // Another machine's trap: the sync call pending on A is stopped, but not attributed to it.
        {
            const { b, s } = fakeBinding();
            const a = await WasmCore.open(b, params, { callTimeoutMs: 10_000, syncTimeoutMs: 10_000, openTimeoutMs: 10_000 });
            const other = await WasmCore.open(b, { ...params, userId: "@bob:test", deviceId: "BOB" }, fast);
            s.sync = never;
            const feeding = a.receiveSyncChanges(sync);
            s.encrypt = () => Promise.reject(Object.assign(new Error("unreachable"), { name: "RuntimeError" }));
            await rejectsWith(other.encryptRoomEvent("!r:test", "m.room.message", "{}"), "module-stopped");
            await rejectsWith(feeding, "module-stopped");
            assert.deepEqual([a.stoppedIn(), other.stoppedIn()], [null, "encryptRoomEventChecked"]);
        }
        // A's sync call past its guard: attributed to it. A panic found later: to nobody.
        {
            const { b, s } = fakeBinding();
            const a = await WasmCore.open(b, params, fast);
            s.sync = never;
            await rejectsWith(a.receiveSyncChanges(sync), "module-stopped");
            assert.equal(a.stoppedIn(), "receiveSyncChanges");
            const { b: b2, s: s2 } = fakeBinding();
            const c = await WasmCore.open(b2, params, fast);
            s2.healthy = false;
            assert.equal(c.healthy(), false);
            assert.equal(c.stoppedIn(), null);
        }
    });

    // On a clock the test moves: the guard's deadline is what stops a hung call.
    const hungCallStops = async (callTimeoutMs: number) => {
        const { b, s } = fakeBinding();
        const clock = new ManualClock();
        const core = await WasmCore.open(b, params, { callTimeoutMs, syncTimeoutMs: callTimeoutMs, openTimeoutMs: 1_000, clock });
        s.outgoing = never;
        let outcome = "pending";
        core.outgoingRequests().then(
            () => (outcome = "settled"),
            (e: unknown) => (outcome = e instanceof CoreError ? e.code : "other"),
        );
        await clock.advance(59_999);
        assert.equal(outcome, "pending", "stopped before its deadline");
        await clock.advance(1);
        stopModule(b, "test cleanup");
        assert.equal(outcome, "module-stopped", "the hung call was not stopped at its deadline");
    };
    test("a hung call is stopped at its deadline, not before (on a test clock)", () => hungCallStops(60_000));

    // A sync's processing has its own, longer guard (measured: README, "Timeouts"): not the call's.
    const hungSyncStops = async (options: { callTimeoutMs: number; syncTimeoutMs: number }) => {
        const { b, s } = fakeBinding();
        const clock = new ManualClock();
        const core = await WasmCore.open(b, params, { ...options, openTimeoutMs: 1_000, clock });
        s.sync = never;
        let outcome = "pending";
        core.receiveSyncChanges({ toDevice: [], changed: [], left: [], counts: {}, unusedFallback: null }).then(
            () => (outcome = "settled"),
            (e: unknown) => (outcome = e instanceof CoreError ? e.code : "other"),
        );
        await clock.advance(299_999);
        assert.equal(outcome, "pending", "a sync was stopped before the sync guard (by the call's?)");
        await clock.advance(1);
        stopModule(b, "test cleanup");
        assert.equal(outcome, "module-stopped", "the hung sync was not stopped at its deadline");
    };
    test("a hung sync is stopped at the sync deadline (300 s), not the call's (60 s)", () => hungSyncStops({ callTimeoutMs: 60_000, syncTimeoutMs: 300_000 }));
    test("fails without it: a sync guarded by the call's deadline", async () => {
        await assert.rejects(hungSyncStops({ callTimeoutMs: 60_000, syncTimeoutMs: 60_000 }), assert.AssertionError);
    });
    test("fails without it: a guard whose deadline never comes", async () => {
        await assert.rejects(hungCallStops(Number.MAX_SAFE_INTEGER), assert.AssertionError);
    });

    test("a store that does not open in time is store-unavailable, the module keeps running, and the late machine is closed", async () => {
        const { b, s } = fakeBinding();
        const clock = new ManualClock();
        let open: (m: unknown) => void = () => undefined;
        const original = b.OlmMachine.initialize;
        (b.OlmMachine as { initialize: unknown }).initialize = () => new Promise((resolve) => (open = resolve));
        let outcome = "pending";
        WasmCore.open(b, params, { ...fast, openTimeoutMs: 5_000, clock }).then(
            () => (outcome = "opened"),
            (e: unknown) => (outcome = e instanceof CoreError ? e.code : "other"),
        );
        await clock.advance(5_000);
        assert.equal(outcome, "store-unavailable");
        assert.equal(s.healthy, true);
        open(await (original as unknown as () => Promise<unknown>)());
        await settled();
        assert.ok(s.calls.includes("close"), "the machine that opened late was closed");
        (b.OlmMachine as { initialize: unknown }).initialize = original;
        assert.ok(await WasmCore.open(b, params, fast));
    });

    for (const [name, trap] of [
        ["a RuntimeError (a trap)", () => Promise.reject(Object.assign(new Error("unreachable"), { name: "RuntimeError" }))],
        ["a ModuleStoppedError", () => Promise.reject(Object.assign(new Error("stopped"), { name: "ModuleStoppedError" }))],
    ] as const) {
        test(`${name} stops the module`, async () => {
            const { b, s } = fakeBinding();
            const core = await WasmCore.open(b, params, fast);
            s.encrypt = trap;
            await rejectsWith(core.encryptRoomEvent("!r:test", "m.room.message", "{}"), "module-stopped");
            s.encrypt = async () => "{}";
            await rejectsWith(core.encryptRoomEvent("!r:test", "m.room.message", "{}"), "module-stopped");
        });
    }

    test("the module reporting a panic stops it, even for a call that succeeded", async () => {
        const { b, s } = fakeBinding();
        const core = await WasmCore.open(b, params, fast);
        s.encrypt = async () => {
            s.healthy = false;
            return "{}";
        };
        await rejectsWith(core.encryptRoomEvent("!r:test", "m.room.message", "{}"), "module-stopped");
    });

    test("through the port: everything answers module-stopped, and recreate() asks for a new realm", async () => {
        const { b, s } = fakeBinding();
        const port = new WasmCrypto({ binding: b, transport: { send: async () => ({ ok: true, body: "{}" }) }, timeouts: fast });
        const opened = await port.open(params);
        assert.ok(opened.ok, JSON.stringify(opened));
        s.outgoing = never;
        const r = await port.flushRequests();
        assert.equal(!r.ok && r.error.code, "module-stopped");
        for (const call of [port.prekeyHealth(), port.roomSupport("!r:test"), port.identityState("@bob:test")]) {
            const x = await call;
            assert.equal(!x.ok && x.error.code, "module-stopped");
        }
        const health = await port.health();
        assert.ok(health.ok && health.value.moduleStopped && health.value.restartRealm);
        const again = await port.recreate();
        assert.ok(!again.ok && again.error.code === "module-stopped" && again.error.restartRealm);
        assert.equal(s.initialized, 1, "the stopped module was not used to open again");
    });
});

describe("destroy()", () => {
    test("WasmCrypto deletes the crypto store's two databases (upstream's names), where the realm has IndexedDB", async () => {
        const deleted: string[] = [];
        const had = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
        // Just enough of IndexedDB for a deletion: each request succeeds on the next turn.
        Object.defineProperty(globalThis, "indexedDB", {
            configurable: true,
            value: {
                deleteDatabase(name: string) {
                    deleted.push(name);
                    const request: { onsuccess?: () => void; onerror?: () => void } = {};
                    setImmediate(() => request.onsuccess?.());
                    return request;
                },
            },
        });
        try {
            const { b } = fakeBinding();
            const port = new WasmCrypto({ binding: b, transport: { send: async () => ({ ok: true, body: "{}" }) }, storage: memoryStorageFactory() });
            const r = await port.destroy("store-x");
            assert.equal(r.ok, true, JSON.stringify(r));
            assert.deepEqual(deleted, ["store-x::matrix-sdk-crypto", "store-x::matrix-sdk-crypto-meta"]);
        } finally {
            if (had) Object.defineProperty(globalThis, "indexedDB", had);
            else delete (globalThis as { indexedDB?: unknown }).indexedDB;
        }
    });
});

describe("discardRoomKey()", () => {
    test("validates roomId, calls invalidateGroupSession, and frees RoomId", async () => {
        const { b, s } = fakeBinding();
        const core = await WasmCore.open(b, params, fast);
        await assert.rejects(core.discardRoomKey("not-a-room"), /roomId/);
        assert.equal(s.freed, 0);
        await core.discardRoomKey("!r:test");
        assert.deepEqual(s.calls.filter((c) => c.startsWith("invalidateGroupSession")), ["invalidateGroupSession:!r:test"]);
        assert.equal(s.freed, 1);
    });

    test("does not free RoomId or call into a stopped/trapped module", async () => {
        const { b, s } = fakeBinding();
        const core = await WasmCore.open(b, params, fast);
        s.invalidate = () => Promise.reject(Object.assign(new Error("unreachable"), { name: "RuntimeError" }));
        await rejectsWith(core.discardRoomKey("!r:test"), "module-stopped");
        assert.equal(s.freed, 0, "did not call free() after a trap");
        await rejectsWith(core.discardRoomKey("!r:test"), "module-stopped");
    });
});

// The owner lock's rules (src/ownership.ts on the page, and
// src/worker-protocol/store-locks.ts in the worker), on a double of one
// origin's Web Locks and BroadcastChannel (test/support/web-locks.ts) whose
// contexts can be blocked, and a store shared by pages and their workers
// (test/support/owner-rig.ts), which records two machines at once and
// every write by a worker that is not the store's newest. Each rule runs
// with the real code and with controls: the code with that rule's method
// taken out, where the same check must fail. Time is a ManualClock: a
// bound passes only when the test moves it. Waits are on events (the
// origin's `waitFor`, or the loop going quiet), never a count of turns.

import assert from "node:assert/strict";
import { describe } from "node:test";
import { raceIdle, test } from "./support/bounded.ts";
import { ruleOf } from "./support/rule.ts";
import { ManualClock } from "./support/clock.ts";
import { Origin, type Context } from "./support/web-locks.ts";
import { gate, Machine, PageClient, params, Rig, StoreModel, type WorkerWrap } from "./support/owner-rig.ts";
import {
    DEFAULT_CLOSE_WITHIN_MS,
    handOverChannelName,
    isOwnershipUnknown,
    MAX_BOUND_MS,
    MIN_BOUND_MS,
    OWNERSHIP_PROTOCOL_VERSION,
    ownershipSupport,
    parseOwnershipMessage,
    RELEASE_MARGIN_MS,
    requestLockName,
    storeLockName,
    StoreOwnership,
    type HoldRole,
    type OpenOwnedOptions,
    type OpenOwnedResult,
    type OwnedStore,
    type OwnershipEnv,
    type TransportGuard,
} from "../src/ownership.ts";
import { storeAliveLockName, storeWriterLockName, WorkerStoreLocks, withStoreLocks } from "../src/worker-protocol/store-locks.ts";
import * as main from "../src/index.ts";
import * as workerEntry from "../src/worker-protocol/index.ts";
import { PORT_METHODS, type CryptoPort, type Result } from "../src/port.ts";

type Make = (env: OwnershipEnv) => StoreOwnership;
const real: Make = (env) => new StoreOwnership(env);
const rule = ruleOf<Make>(real);
const workerRule = ruleOf<WorkerWrap>(withStoreLocks);

const STORE = "chat:%40u%3Atest";
const ANSWER = 1_000;
const RELEASE = 5_000;
const TAKE_OVER = { answerWithinMs: ANSWER, releaseWithinMs: RELEASE };
const PREVIOUS = 10_000;

/** Each control: StoreOwnership with one rule's method replaced. */
function control(over: (o: StoreOwnership) => void): Make {
    return (env) => {
        const o = new StoreOwnership(env);
        over(o);
        return o;
    };
}
const set = (o: object, name: string, fn: unknown) => Object.defineProperty(o, name, { value: fn });

/** A worker-side control: WorkerStoreLocks with one rule replaced. */
function workerControl(name: string, fn: unknown): WorkerWrap {
    return (inner, options) => {
        const w = new WorkerStoreLocks(inner, options);
        set(w, name, fn);
        return w.port;
    };
}

type Extra = Partial<Pick<OpenOwnedOptions, "takeOver" | "handOver" | "closeWithinMs" | "decideWithinMs">>;

interface Tab {
    readonly page: Context;
    readonly own: StoreOwnership;
    readonly clients: PageClient[];
    /** The latest client this page made. */
    readonly client: PageClient;
    /** The latest client's machine (its worker's driver). */
    readonly machine: Machine;
    readonly newClient: ReturnType<Rig["factory"]>;
    open(extra?: Extra): Promise<OpenOwnedResult>;
    read(): Promise<OpenOwnedResult>;
}

function world(make: Make = real, wrap: WorkerWrap = withStoreLocks) {
    const clock = new ManualClock();
    const origin = new Origin(clock);
    const store = new StoreModel(origin, STORE);
    const rig = new Rig(origin, store, wrap);
    rig.previousWriterWithinMs = PREVIOUS;
    const tab = (id: string): Tab => {
        const page = origin.context(id);
        const own = make(page.env);
        const clients: PageClient[] = [];
        const newClient = rig.factory(page, clients);
        return {
            page,
            own,
            clients,
            get client() {
                return clients.at(-1)!;
            },
            get machine() {
                return clients.at(-1)!.machine;
            },
            newClient,
            open: (extra = {}) => own.openOwned({ params: params(STORE, id), newClient, ...extra }),
            read: () => own.openReader({ params: params(STORE, id), newClient }),
        };
    };
    /** Waits until nothing else can run (an event: the loop has gone quiet), then answers. */
    const quiet = async () => void (await raceIdle(new Promise<never>(() => undefined)));
    const advance = async (ms: number) => {
        await clock.advance(ms);
        await quiet();
    };
    const waitFor = (pred: () => boolean) => origin.waitFor(pred);
    const journalAt = (entry: string | RegExp) => {
        const i = origin.journal.findIndex((e) => (typeof entry === "string" ? e === entry : entry.test(e)));
        assert.ok(i >= 0, `${String(entry)} is not in the journal: ${origin.journal.join(" | ")}`);
        return i;
    };
    return { clock, origin, store, rig, tab, quiet, advance, waitFor, journalAt };
}

function opened(r: OpenOwnedResult, what: string): OwnedStore {
    assert.equal(r.status, "opened", `${what}: ${JSON.stringify(r)}`);
    return (r as Extract<OpenOwnedResult, { status: "opened" }>).store;
}

/** Whether `p` has settled now (after the loop went quiet). */
async function settledNow<T>(p: Promise<T>): Promise<{ done: true; value: T } | { done: false }> {
    return raceIdle(p);
}

const code = (r: Result<unknown>) => (r.ok ? "ok" : r.error.code);
/** The messages of type `t` sent (once each, however many contexts received them). */
const posted = (w: ReturnType<typeof world>, t: string) => {
    const seen = new Set<string>();
    return w.origin.posted.filter((e) => {
        if (parseOwnershipMessage(e.data)?.t !== t) return false;
        const key = `${e.from} ${JSON.stringify(e.data)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
};

describe("the owner lock: names, messages and the public entry", () => {
    test("the lock and channel names are fixed prefixes and the store's name, nothing else", () => {
        assert.equal(storeLockName(STORE), `chat-crypto-store:${STORE}`);
        assert.equal(handOverChannelName(STORE), `chat-crypto-store-handover:${STORE}`);
        assert.equal(requestLockName(STORE, "r1"), `chat-crypto-store-request:${STORE}:r1`);
        assert.equal(storeWriterLockName(STORE), `chat-crypto-store-writer:${STORE}`);
        assert.equal(storeAliveLockName(STORE), `chat-crypto-store-alive:${STORE}`);
        assert.equal(OWNERSHIP_PROTOCOL_VERSION, 3);
    });

    test("the entries' runtime exports, in full (a new or missing export fails here until it is meant)", () => {
        assert.deepEqual(Object.keys(main).sort(), [
            "BUCKET",
            "CoreError",
            "CryptoDriver",
            "DEDUPE_WINDOW",
            "DEFAULT_CLOSE_WITHIN_MS",
            "DEFAULT_DECIDE_WITHIN_MS",
            "DEFAULT_LIMITS",
            "HOLD_MS",
            "HYBRID_ROOM_ALGORITHM",
            "IndexedDbDriverStorage",
            "MAX_BOUND_MS",
            "MAX_DROP_DETAILS",
            "MAX_INDEX",
            "MIN_BOUND_MS",
            "MemoryDriverStorage",
            "OWNERSHIP_PROTOCOL_VERSION",
            "PORT_METHODS",
            "RELEASE_MARGIN_MS",
            "ReplayGuard",
            "SealedDriverStorage",
            "StorageFailure",
            "StorageUnavailable",
            "StoreDeleted",
            "UNACCEPTED_IDENTITY_POLICY",
            "browserOwnershipEnv",
            "deleteDatabase",
            "destroyStore",
            "driverDatabaseName",
            "driverKeys",
            "err",
            "forbidTestDoubles",
            "indexedDbStorageFactory",
            "isOwnershipUnknown",
            "memoryStorageFactory",
            "ok",
            "openOwned",
            "openReader",
            "ownershipSupport",
            "storeLockName",
            "takeOverAndDestroy",
            "testDoublesForbidden",
        ]);
        assert.deepEqual(Object.keys(workerEntry).sort(), ["CryptoWorkerClient", "PROTOCOL_VERSION", "isOutgoingRequest", "isResult", "serveCryptoPort", "storeAliveLockName", "storeWriterLockName", "withStoreLocks"]);
        assert.equal(main.DEFAULT_CLOSE_WITHIN_MS, 10_000);
        assert.equal(main.DEFAULT_DECIDE_WITHIN_MS, 30_000);
        assert.equal(main.MAX_BOUND_MS, 3_600_000);
    });

    test("the main entry exports what a client needs, and not the rules or the message parser", () => {
        for (const name of ["openOwned", "openReader", "destroyStore", "takeOverAndDestroy", "ownershipSupport", "browserOwnershipEnv", "storeLockName"]) {
            assert.equal(typeof (main as Record<string, unknown>)[name], "function", name);
        }
        for (const name of ["StoreOwnership", "ownershipFor", "parseOwnershipMessage", "acquireStore", "takeOverStore", "requestLock"]) {
            assert.equal((main as Record<string, unknown>)[name], undefined, name);
        }
        assert.equal(typeof workerEntry.withStoreLocks, "function");
        assert.equal((workerEntry as Record<string, unknown>).WorkerStoreLocks, undefined);
    });

    test("a malformed or foreign message is ignored", () => {
        const v = OWNERSHIP_PROTOCOL_VERSION;
        for (const bad of [
            null,
            1,
            "who",
            {},
            { v: 1, t: "who", id: "x" },
            { v, t: "who" },
            { v, t: "here", id: "x", tenure: "t", role: "admin" },
            { v, t: "release", id: "x" },
            { v, t: "release", id: "x", tenure: "t" },
            { v, t: "release", id: "x", tenure: "t", reason: "because" },
            { v, t: "who", id: "a:b" },
            { v, t: "who", id: "a b" },
            { v, t: "who", id: "x".repeat(65) },
            { v, t: "here", id: "x", tenure: "t:1", role: "owner" },
            { v: 2, t: "release", id: "x", tenure: "t" },
            { v, t: "accepted", id: "x", closeWithinMs: MAX_BOUND_MS + 1 },
            { v, t: "deciding", id: "x", withinMs: 2 ** 31 },
            { v, t: "nope", id: "x" },
            { v, t: "who", id: "x".repeat(300) },
            { v, t: "accepted", id: "x" },
            { v, t: "accepted", id: "x", closeWithinMs: -1 },
            { v, t: "deciding", id: "x", withinMs: Infinity },
        ]) {
            assert.equal(parseOwnershipMessage(bad), null, JSON.stringify(bad));
        }
        assert.deepEqual(parseOwnershipMessage({ v, t: "release", id: "a", tenure: "b", reason: "use-here" }), { t: "release", id: "a", tenure: "b", reason: "use-here" });
        assert.deepEqual(parseOwnershipMessage({ v, t: "release", id: "A_z-9", tenure: "b", reason: "sign-out" }), { t: "release", id: "A_z-9", tenure: "b", reason: "sign-out" });
        assert.deepEqual(parseOwnershipMessage({ v, t: "accepted", id: "a", closeWithinMs: MAX_BOUND_MS }), { t: "accepted", id: "a", closeWithinMs: MAX_BOUND_MS });
        assert.deepEqual(parseOwnershipMessage({ v, t: "accepted", id: "a", closeWithinMs: 5 }), { t: "accepted", id: "a", closeWithinMs: 5 });
        assert.deepEqual(parseOwnershipMessage({ v, t: "busy", id: "a" }), { t: "busy", id: "a" });
    });

    test("bounds of 0 (or under the minimum, or not numbers) are refused: with one, every \"Use here\" would steal at once", async () => {
        const w = world();
        const a = w.tab("A");
        const b = w.tab("B");
        opened(await a.open(), "A");
        for (const bad of [0, -1, MIN_BOUND_MS - 1, Number.NaN, Infinity]) {
            await assert.rejects(b.open({ takeOver: { answerWithinMs: bad, releaseWithinMs: RELEASE } }), RangeError, `answerWithinMs ${bad}`);
            await assert.rejects(b.open({ takeOver: { answerWithinMs: ANSWER, releaseWithinMs: bad } }), RangeError, `releaseWithinMs ${bad}`);
            await assert.rejects(b.open({ closeWithinMs: bad }), RangeError, `closeWithinMs ${bad}`);
            await assert.rejects(b.open({ decideWithinMs: bad }), RangeError, `decideWithinMs ${bad}`);
        }
        assert.deepEqual(b.clients, [], "no client was made");
        // At the minimum, an owner that answers on the next turn (its 0 ms timers too) hands over: no steal.
        const r = await b.open({ takeOver: { answerWithinMs: MIN_BOUND_MS, releaseWithinMs: MIN_BOUND_MS } });
        assert.equal(r.status === "opened" && r.via, "hand-over");
    });

    test("the double's clock fires a 0 ms timer on the next turn, as a browser does", async () => {
        const clock = new ManualClock();
        let fired = false;
        clock.setTimeout(() => (fired = true), 0);
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.ok(fired);
    });
});

rule(
    "one owner: a second context reads `held` at once, makes no worker, and never opens beside the owner",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        opened(await a.open(), "A");
        const second = await b.open(); // no clock moves: an answer that waited would leave the loop idle
        assert.deepEqual(second, { status: "held", holder: "owner" });
        assert.deepEqual(b.clients, [], "B made no client (no worker running for nothing)");
        assert.deepEqual(w.store.violations, []);
        assert.equal(w.store.machines.size, 1);
    },
    {
        "the request waits in the queue": control((o) => set(o, "waitWhenHeld", () => true)),
        "the owner takes the lock shared": control((o) => set(o, "lockMode", () => "shared")),
        "no lock at all (the store opened first)": control((o) => set(o, "lockBeforeOpen", () => false)),
    },
);

rule(
    "unsupported: without Web Locks or BroadcastChannel nothing is opened and no worker is made",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        for (const [env, missing] of [
            [{ ...a.page.env, locks: null }, ["web-locks"]],
            [{ ...a.page.env, openChannel: null }, ["broadcast-channel"]],
            [{ ...a.page.env, locks: null, openChannel: null }, ["web-locks", "broadcast-channel"]],
        ] as const) {
            const own = make(env);
            const r = await own.openOwned({ params: params(STORE, "A"), newClient: a.newClient }).catch((e: unknown) => ({ status: `threw ${String(e)}` }));
            assert.deepEqual(r, { status: "unsupported", missing });
            assert.deepEqual(own.support(), { supported: false, missing });
        }
        assert.deepEqual(a.clients, [], "no worker was made");
        assert.deepEqual(ownershipSupport(a.page.env), { supported: true });
    },
    { "no feature detection": control((o) => set(o, "support", () => ({ supported: true }))) },
);

describe("the lifecycle through the owned store", () => {
    test("close(): the store closed, then the lock released, then the worker stopped; another context opens after", async () => {
        const w = world();
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open(), "A");
        assert.equal(sa.status(), "owned");
        assert.deepEqual(await sa.close(), { ok: true, value: null });
        assert.equal((await raceIdle(sa.ended)).done && (await sa.ended), "closed", "ended settles after close()");
        assert.equal(sa.status(), "ended");
        assert.ok(a.client.terminated, "A's worker stopped");
        assert.ok(w.journalAt("A.w1:close") < w.journalAt("A:terminate A.w1"));
        opened(await b.open(), "B after A closed");
        assert.deepEqual(w.store.violations, []);
    });

    test("destroy(): ended settles `destroyed`, the store is gone, the lock is free", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        assert.deepEqual(await sa.destroy(), { ok: true, value: null });
        const ended = await raceIdle(sa.ended);
        assert.deepEqual(ended, { done: true, value: "destroyed" }, "ended settles after destroy()");
        assert.ok(!w.store.exists);
        assert.deepEqual(w.origin.holders(storeLockName(STORE)), []);
    });

    test("an owner context that dies frees the lock; another opens once its worker is gone too", async () => {
        const w = world();
        const a = w.tab("A");
        const b = w.tab("B");
        opened(await a.open(), "A");
        assert.equal((await b.open()).status, "held");
        a.page.kill();
        a.client.worker.kill(); // a dedicated worker dies with its page
        opened(await b.open(), "B after A died");
        assert.deepEqual(w.store.violations, []);
    });

    test("an open that fails releases the lock and stops the worker", async () => {
        const w = world();
        const a = w.tab("A");
        const pending = a.open();
        await w.waitFor(() => a.clients.length === 1);
        a.machine.failOpen = { code: "wrong-passphrase", message: "x" };
        const r = await pending;
        assert.deepEqual(r, { status: "open-failed", error: { code: "wrong-passphrase", message: "x" } });
        assert.ok(a.client.terminated);
        opened(await w.tab("B").open(), "B");
    });

    test("the port refuses open, close, destroy and recreate: they go through the owned store", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        const before = a.client.calls.length;
        for (const r of [await sa.port.open(params(STORE, "A")), await sa.port.close(), await sa.port.destroy(STORE), await sa.port.recreate()]) {
            assert.equal(code(r), "invalid-argument");
        }
        assert.equal(a.client.calls.length, before, "nothing reached the worker");
        assert.equal(code(await sa.port.flushRequests()), "ok");
    });

    test("close, destroy and a hand-over take turns: a destroy during a close waits for it, then answers not-open", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        a.machine.gates.close = gate();
        const closing = sa.close();
        const destroying = sa.destroy();
        await w.waitFor(() => w.origin.journal.includes("A.w1:close-start"));
        await w.quiet();
        assert.ok(!a.client.calls.includes("destroy"), "the destroy waited for the close");
        a.machine.gates.close.open();
        assert.deepEqual(await closing, { ok: true, value: null });
        assert.equal(code(await destroying), "not-open");
        assert.ok(w.store.exists, "nothing was deleted");
    });

    test("recreate() after module-stopped runs under the lock; after the end it is refused and starts no worker", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        a.client.terminate();
        assert.equal(code(await sa.port.flushRequests()), "module-stopped");
        assert.equal(code(await sa.recreate()), "ok");
        assert.equal(a.client.workers.length, 2, "a new worker, on the same store");
        assert.deepEqual(w.store.violations, []);
        await sa.close();
        assert.equal(code(await sa.recreate()), "not-open");
        assert.equal(a.client.workers.length, 2, "no worker after the end");
    });

    test("a reader cannot delete the store", async () => {
        const w = world();
        const r = w.tab("R");
        const sr = opened(await r.read(), "reader");
        assert.equal(code(await sr.destroy()), "read-only");
        assert.ok(w.store.exists);
        assert.equal(sr.status(), "owned");
    });

    test("the platform failing the lock is a loss: `failed`, the worker stopped", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        w.origin.failHeld("A", storeLockName(STORE));
        assert.equal(await sa.ended, "failed");
        assert.ok(a.client.terminated);
        assert.equal(code(await sa.port.flushRequests()), "not-open");
    });

    test("a hold lost while the store opens: `open-failed`, never `opened`, and the worker stopped", async () => {
        const w = world();
        const a = w.tab("A");
        const pending = a.open();
        await w.waitFor(() => a.clients.length === 1);
        a.machine.gates.open = gate();
        await w.waitFor(() => w.origin.journal.includes("A.w1:> open"));
        w.origin.failHeld("A", storeLockName(STORE));
        await w.quiet();
        a.machine.gates.open.open();
        const r = await pending;
        assert.equal(r.status, "open-failed", JSON.stringify(r));
        assert.ok(a.client.terminated);
    });

    test("two holds of one store in one context: the second is `held` by this context, even when both are granted", async () => {
        const w = world();
        const x = w.tab("X");
        const [r1, r2] = await Promise.all([x.read(), x.read()]);
        assert.deepEqual([r1.status, r2.status].sort(), ["held", "opened"]);
        const held = (r1.status === "held" ? r1 : r2) as Extract<OpenOwnedResult, { status: "held" }>;
        assert.equal(held.holder, "this-context");
        assert.equal(w.origin.holders(storeLockName(STORE)).length, 1, "the second grant was let go");
    });
});

rule(
    "a hand-over: the owner stops its calls, closes, and only then releases; the requester opens after",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open(), "A");
        a.machine.gates.close = gate();
        const taking = b.open({ takeOver: TAKE_OVER });
        await w.waitFor(() => w.origin.journal.includes("A.w1:close-start"));
        // A is closing (its close held): its port already refuses, it says so, and B has not opened.
        assert.equal(sa.status(), "handing-over");
        const during = await sa.port.flushRequests();
        assert.equal(code(during), "not-open", "the old owner's port refuses during the hand-over");
        assert.match(!during.ok ? during.error.message : "", /hand-over/);
        assert.ok(!a.client.calls.includes("flushRequests"), "and the call never reached its worker");
        assert.ok(!w.store.machines.has("B.w1"), "B has not opened while A closes");
        a.machine.gates.close.open();
        const r = await taking;
        const sb = opened(r, "B");
        assert.equal(r.status === "opened" && r.via, "hand-over");
        assert.equal(await sa.ended, "handed-over");
        assert.ok(a.client.terminated, "A's worker stopped after the hand-over");
        assert.ok(w.journalAt("A.w1:close") < w.journalAt("B.w1:open full"), "A closed before B opened");
        assert.equal(code(await sa.port.receiveSync(null as never)), "not-open", "A's port refuses after");
        assert.equal(code(await sb.port.flushRequests()), "ok", "B's port works");
        assert.deepEqual(w.store.violations, []);
    },
    {
        "the lock released before the store closed": control((o) =>
            set(o, "handOverSteps", async (stop: () => Promise<void>, release: () => Promise<void>) => {
                await release();
                await stop();
            }),
        ),
        "the old port not refused": control((o) => set(o, "refuseAfterEnd", () => false)),
    },
);

rule(
    "a hand-over during a sync: the sync answers not-open, nothing of it is written, and the next owner syncs",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open(), "A");
        a.machine.gates.sync = gate();
        a.machine.gates.close = gate();
        const syncing = sa.port.receiveSync(null as never);
        await w.waitFor(() => w.origin.journal.includes("A.w1:> receiveSync"));
        const taking = b.open({ takeOver: TAKE_OVER });
        await w.waitFor(() => w.origin.journal.includes("A.w1:close-start"));
        a.machine.gates.sync.open();
        assert.equal(code(await syncing), "not-open", "the sync in flight answers not-open");
        a.machine.gates.close.open();
        const sb = opened(await taking, "B");
        assert.equal(code(await sb.port.receiveSync(null as never)), "ok", "the next owner syncs");
        assert.deepEqual(
            w.store.writes.filter((x) => x.what === "sync").map((x) => x.ctx),
            ["B.w1"],
            "only B's sync wrote",
        );
        assert.deepEqual(w.store.violations, []);
    },
    {
        "the lock released before the store closed": control((o) =>
            set(o, "handOverSteps", async (stop: () => Promise<void>, release: () => Promise<void>) => {
                await release();
                await stop();
            }),
        ),
    },
);

rule(
    "a declined hand-over: the owner keeps the store, the requester reads `declined` and makes no worker",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open({ handOver: () => false }), "A");
        const r = await b.open({ takeOver: TAKE_OVER });
        assert.deepEqual(r, { status: "declined" });
        assert.deepEqual(b.clients, []);
        assert.equal(code(await sa.port.flushRequests()), "ok", "A still works");
        assert.ok(!a.client.terminated);
        assert.deepEqual(w.origin.holders(storeLockName(STORE)), [{ ctx: "A", mode: "exclusive" }]);
        assert.deepEqual(w.origin.pending(storeLockName(STORE)), [], "B left the queue");
        assert.deepEqual(w.origin.holders(requestLockName(STORE, "B-1")), [], "B's request lock let go");
    },
    { "the owner's answer ignored": control((o) => set(o, "handOverAgreed", () => true)) },
);

/**
 * Seat A's case: A owns, with an encrypt answered `ok` while its page is
 * blocked (not yet delivered), an encrypt waiting to send a key share
 * through the blocked page, and a sync in flight in its worker. C's "Use
 * here" gets no answer and steals.
 */
async function busyPageSteal(w: ReturnType<typeof world>) {
    const a = w.tab("A");
    const c = w.tab("C");
    const sa = opened(await a.open(), "A");
    assert.equal(code(await sa.port.encryptRoomEvent({} as never)), "ok", "a first encrypt (with its key share)");
    const m = a.machine;
    m.gates.encrypt = gate();
    m.gates.sync = gate();
    m.shareNext = false;
    const e2 = sa.port.encryptRoomEvent({} as never);
    await w.waitFor(() => w.store.since(0, "A.w1").filter((e) => e === "A.w1:> encryptRoomEvent").length === 2);
    m.shareNext = true;
    const e3 = sa.port.encryptRoomEvent({} as never);
    const s1 = sa.port.receiveSync(null as never);
    await w.waitFor(() => w.origin.journal.includes("A.w1:> receiveSync") && w.store.since(0, "A.w1").filter((e) => e === "A.w1:> encryptRoomEvent").length === 3);
    a.page.block();
    m.gates.encrypt.open();
    // e2 is written and answered (the answer waits for the blocked page); e3 waits on its key share.
    await w.waitFor(() => w.store.writes.filter((x) => x.ctx === "A.w1" && x.what === "encrypt").length === 2);
    const sendsBefore = w.store.sends.length;
    const taking = c.open({ takeOver: TAKE_OVER });
    await w.quiet();
    await w.advance(ANSWER); // A's page cannot answer: C steals
    const rc = await taking;
    const stealAt = w.journalAt(`steal ${storeWriterLockName(STORE)} by C.w1 from A.w1`);
    return { a, c, sa, m, e2, e3, s1, rc, stealAt, sendsBefore };
}

rule(
    "a busy page with a live worker (seat A's case): the page side refuses ciphertext and key shares it no longer owns, and ends `stolen`",
    async (make) => {
        const w = world(make);
        const { a, sa, e2, e3, s1, rc, sendsBefore } = await busyPageSteal(w);
        opened(rc, "C");
        a.page.unblock();
        await w.quiet();
        assert.equal(code(await e2), "not-open", "an ok answered before the steal is not handed to the stale page");
        assert.notEqual(code(await e3), "ok");
        assert.notEqual(code(await s1), "ok");
        assert.equal(w.store.sends.length, sendsBefore, "no key share left the stale page");
        assert.deepEqual(await raceIdle(sa.ended), { done: true, value: "stolen" });
        assert.ok(a.client.terminated);
        assert.deepEqual(w.store.violations, []);
    },
    {
        "ciphertext and sends not confirmed": control((o) => set(o, "confirmBeforeSending", () => false)),
        "the page's side not stopped on loss": control((o) => set(o, "stopOnLoss", () => undefined)),
    },
);

workerRule(
    "a busy page with a live worker (seat A's case): the old worker stops by itself at the steal, calls nothing more, fails its calls in flight, and the new owner opens only after it is gone",
    async (wrap) => {
        const w = world(real, wrap);
        const { a, m, e3, s1, rc, stealAt } = await busyPageSteal(w);
        opened(rc, "C");
        assert.equal(rc.status === "opened" && rc.via, "steal");
        // Still blocked: A's page has done nothing. Its worker stopped by itself.
        assert.deepEqual(w.store.since(stealAt, "A.w1"), [], "the old worker made no machine call after the steal");
        assert.ok(w.journalAt("A.w1:gone") < w.journalAt("C.w1:open full"), "C opened only once A's worker was gone");
        m.gates.sync!.open();
        await w.quiet();
        assert.equal(w.store.writes.filter((x) => x.ctx === "A.w1" && w.origin.journal.indexOf(`A.w1:${x.what}`) > stealAt).length, 0, "no write by the old worker after the steal");
        // The calls in flight were answered not-open by the worker itself, at the steal (not by a timeout).
        assert.deepEqual(a.client.answers.slice(-2).sort(), ["A.w1 encryptRoomEvent not-open", "A.w1 receiveSync not-open"]);
        a.page.unblock();
        assert.notEqual(code(await s1), "ok");
        assert.notEqual(code(await e3), "ok");
        assert.deepEqual(w.store.violations, []);
    },
    {
        "no worker lock at all": (inner) => inner,
        "calls in flight not failed": workerControl("failInFlight", () => false),
        "the worker not stopped on loss": workerControl("stopOnLoss", () => undefined),
        "the writer lock waited for, not stolen": workerControl("writerOptions", (mode: string) => (mode === "full" ? { mode: "exclusive", steal: false } : { mode: "shared", steal: false })),
    },
);

workerRule(
    "an old worker that cannot stop (hung, or frozen with its tab): the new owner does not open; it answers `store-in-use`, and opens once the old one has stopped",
    async (wrap) => {
        // A frozen tab, and a busy page whose worker is paused in a long call: in both, nothing of A runs.
        for (const frozen of [true, false]) {
            const w = world(real, wrap);
            const a = w.tab("A");
            const c = w.tab("C");
            opened(await a.open(), "A");
            const old = a.client.worker;
            old.block();
            a.page.block();
            const taking = c.open({ takeOver: TAKE_OVER });
            await w.quiet();
            await w.advance(ANSWER);
            await w.waitFor(() => w.origin.journal.includes("C.w1:> open") || c.clients.length === 1);
            assert.ok(!w.store.machines.has("C.w1"), "C has not opened beside the live worker");
            await w.advance(PREVIOUS - 1);
            assert.ok(!w.store.machines.has("C.w1"));
            await w.advance(1);
            const r = await taking;
            assert.equal(r.status, "open-failed", `frozen ${frozen}: ${JSON.stringify(r)}`);
            assert.equal(r.status === "open-failed" && r.error.code, "store-in-use");
            assert.ok(c.client.terminated, "C's worker stopped");
            assert.deepEqual(w.origin.holders(storeLockName(STORE)), [], "C let the owner lock go");
            assert.deepEqual(w.store.violations, []);
            // The old worker runs again: it hears of the steal first and stops by itself; then C opens.
            old.unblock();
            await w.waitFor(() => !old.alive);
            assert.deepEqual(w.store.since(w.journalAt(`steal ${storeWriterLockName(STORE)} by C.w1 from A.w1`), "A.w1"), []);
            a.page.unblock();
            opened(await c.open({ takeOver: TAKE_OVER }), "C after A's worker stopped");
            assert.deepEqual(w.store.violations, []);
        }
    },
    { "no wait for the previous worker": workerControl("waitForPreviousWorker", () => false) },
);

describe("the worker's locks, without a page", () => {
    const setUp = () => {
        const clock = new ManualClock();
        const origin = new Origin(clock);
        const store = new StoreModel(origin, STORE);
        const worker = (id: string) => {
            const ctx = origin.context(id);
            const machine = new Machine(store, ctx, { send: async () => ({ ok: true, body: "{}" }) });
            const port = withStoreLocks(machine.port, { env: { locks: ctx.locks, clock: ctx.env.clock }, stop: () => ctx.close(), previousWriterWithinMs: PREVIOUS });
            return { ctx, machine, port };
        };
        return { clock, origin, store, worker };
    };

    test("decrypt-only workers share the locks and never steal from a full one (they wait, then `store-in-use`)", async () => {
        const { clock, store, worker } = setUp();
        const r1 = worker("R1");
        const r2 = worker("R2");
        assert.equal(code(await r1.port.open({ ...params(STORE, "R1"), mode: "decrypt-only" })), "ok");
        assert.equal(code(await r2.port.open({ ...params(STORE, "R2"), mode: "decrypt-only" })), "ok");
        await r1.port.close();
        await r2.port.close();
        const full = worker("F");
        assert.equal(code(await full.port.open(params(STORE, "F"))), "ok");
        const reader = worker("R3");
        const waiting = reader.port.open({ ...params(STORE, "R3"), mode: "decrypt-only" });
        await clock.advance(PREVIOUS);
        assert.equal(code(await waiting), "store-in-use");
        assert.ok(full.ctx.alive, "the full worker was not stopped");
        assert.equal(code(await full.port.flushRequests()), "ok");
        assert.deepEqual(store.violations, []);
    });

    test("outside a worker (no realm to stop), a lost store's port refuses every call after, an open too: it never steals the store back", async () => {
        const clock = new ManualClock();
        const origin = new Origin(clock);
        const store = new StoreModel(origin, STORE);
        const mk = (id: string, stop: boolean) => {
            const ctx = origin.context(id);
            const machine = new Machine(store, ctx, { send: async () => ({ ok: true, body: "{}" }) });
            return { ctx, machine, port: withStoreLocks(machine.port, { env: { locks: ctx.locks, clock: ctx.env.clock }, ...(stop ? { stop: () => ctx.close() } : {}), previousWriterWithinMs: PREVIOUS }) };
        };
        const a = mk("W1", false);
        assert.equal(code(await a.port.open(params(STORE, "W1"))), "ok");
        const b = mk("W2", true);
        assert.equal(code(await b.port.open(params(STORE, "W2"))), "ok", "W1 closed its store and let the locks go by itself");
        for (const r of [await a.port.flushRequests(), await a.port.receiveSync(null as never), await a.port.open(params(STORE, "W1"))]) assert.equal(code(r), "not-open");
        assert.deepEqual(origin.holders(storeWriterLockName(STORE)).map((h) => h.ctx), ["W2"], "W2 still holds the store");
        assert.deepEqual(store.violations, []);
    });

    test("the default previous-worker bound is 10 s", async () => {
        const clock = new ManualClock();
        const origin = new Origin(clock);
        const store = new StoreModel(origin, STORE);
        const mk = (id: string) => {
            const ctx = origin.context(id);
            const machine = new Machine(store, ctx, { send: async () => ({ ok: true, body: "{}" }) });
            return { ctx, port: withStoreLocks(machine.port, { env: { locks: ctx.locks, clock: ctx.env.clock }, stop: () => ctx.close() }) };
        };
        const a = mk("W1");
        assert.equal(code(await a.port.open(params(STORE, "W1"))), "ok");
        a.ctx.block();
        const b = mk("W2");
        const opening = b.port.open(params(STORE, "W2"));
        await origin.waitFor(() => origin.pending(storeAliveLockName(STORE)).includes("W2"));
        await clock.advance(10_000 - 1);
        assert.ok(!(await settledNow(opening)).done);
        await clock.advance(1);
        assert.equal(code(await opening), "store-in-use");
    });

    test("a failed open lets both locks go", async () => {
        const { origin, worker } = setUp();
        const a = worker("W1");
        a.machine.failOpen = { code: "wrong-passphrase", message: "x" };
        assert.equal(code(await a.port.open(params(STORE, "W1"))), "wrong-passphrase");
        assert.deepEqual(origin.holders(storeWriterLockName(STORE)), []);
        assert.deepEqual(origin.holders(storeAliveLockName(STORE)), []);
    });

    test("a worker without Web Locks opens no stored store", async () => {
        const clock = new ManualClock();
        const origin = new Origin(clock);
        const store = new StoreModel(origin, STORE);
        const ctx = origin.context("W");
        const machine = new Machine(store, ctx, { send: async () => ({ ok: true, body: "{}" }) });
        const port = withStoreLocks(machine.port, { env: { locks: null, clock: ctx.env.clock }, stop: () => ctx.kill() });
        assert.equal(code(await port.open(params(STORE, "W"))), "store-unavailable");
        assert.equal(store.machines.size, 0);
    });

    test("a clean close lets both locks go; a later open by another worker needs no wait", async () => {
        const { origin, worker } = setUp();
        const a = worker("W1");
        assert.equal(code(await a.port.open(params(STORE, "W1"))), "ok");
        assert.deepEqual(origin.holders(storeAliveLockName(STORE)).map((h) => h.ctx), ["W1"]);
        assert.equal(code(await a.port.close()), "ok");
        assert.deepEqual(origin.holders(storeAliveLockName(STORE)), []);
        assert.deepEqual(origin.holders(storeWriterLockName(STORE)), []);
        const b = worker("W2");
        assert.equal(code(await b.port.open(params(STORE, "W2"))), "ok");
        assert.equal(code(await a.port.flushRequests()), "not-open", "the closed worker serves nothing of the store");
    });

    test("an open stolen while it waits for the previous worker gives way (`not-open`) and makes no machine", async () => {
        const { origin, store, worker, clock } = setUp();
        const a = worker("W1");
        assert.equal(code(await a.port.open(params(STORE, "W1"))), "ok");
        a.ctx.block(); // hung: keeps its alive lock
        const b = worker("W2");
        const bOpen = b.port.open(params(STORE, "W2"));
        await origin.waitFor(() => origin.holders(storeWriterLockName(STORE)).some((h) => h.ctx === "W2"));
        const c = worker("W3");
        const cOpen = c.port.open(params(STORE, "W3"));
        assert.equal(code(await bOpen), "not-open", "the newer open won");
        await origin.waitFor(() => origin.pending(storeAliveLockName(STORE)).includes("W3"));
        await clock.advance(PREVIOUS);
        assert.equal(code(await cOpen), "store-in-use");
        assert.deepEqual(store.violations, []);
        assert.equal(store.machines.has("W2") || store.machines.has("W3"), false);
    });
});

rule(
    "after a loss, the old context never reaches the store again: not by a call, not by recreate()'s new worker",
    async (make) => {
        const w = world(make);
        const { a, sa, rc } = await busyPageSteal(w);
        opened(rc, "C");
        a.page.unblock();
        await w.quiet();
        const again = await sa.recreate();
        assert.equal(code(again), "not-open", "recreate() refused");
        assert.equal(a.client.workers.length, 1, "no new worker");
        assert.equal(code(await sa.port.flushRequests()), "not-open");
        assert.deepEqual(w.store.violations, []);
    },
    { "the old port not refused": control((o) => set(o, "refuseAfterEnd", () => false)) },
);

rule(
    "a context being unloaded reports its loss and stops its crypto side",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        a.page.unload();
        assert.deepEqual(await raceIdle(sa.ended), { done: true, value: "context-ending" });
        assert.ok(a.client.terminated, "A's worker stopped");
        opened(await w.tab("B").open(), "B");
        assert.deepEqual(w.store.violations, []);
    },
    { "the crypto side not stopped on loss": control((o) => set(o, "stopOnLoss", () => undefined)) },
);

rule(
    "readers and an owner are never open at once: readers share, an owner waits for none of them (held), a reader none for an owner",
    async (make) => {
        const w = world(make);
        const r1 = w.tab("R1");
        const r2 = w.tab("R2");
        const a = w.tab("A");
        const s1 = opened(await r1.read(), "reader 1");
        const s2 = opened(await r2.read(), "reader 2 beside reader 1");
        assert.deepEqual(await a.open(), { status: "held", holder: "readers" });
        await s1.close();
        await s2.close();
        // An owner in the middle of its open: a reader is not admitted.
        const opening = a.open();
        await w.waitFor(() => a.clients.length === 1);
        a.machine.gates.open = gate();
        await w.waitFor(() => w.origin.journal.includes("A.w1:> open"));
        assert.deepEqual(await w.tab("R3").read(), { status: "held", holder: "owner" }, "a reader during an owner's open");
        a.machine.gates.open.open();
        const sa = opened(await opening, "A");
        assert.deepEqual(await w.tab("R4").read(), { status: "held", holder: "owner" }, "a reader beside an open owner");
        a.machine.gates.destroy = gate();
        const destroying = sa.destroy();
        await w.waitFor(() => w.origin.journal.includes("A.w1:> destroy"));
        assert.deepEqual(await w.tab("R5").read(), { status: "held", holder: "owner" }, "a reader during a destroy");
        a.machine.gates.destroy.open();
        assert.deepEqual(await destroying, { ok: true, value: null });
        assert.deepEqual(w.store.violations, []);
    },
    { "the owner's lock shared": control((o) => set(o, "lockMode", (_role: HoldRole) => "shared")) },
);

rule(
    "readers do not hand over: an owner's \"Use here\" gives them exactly the release bound, then steals, and they stop",
    async (make) => {
        const w = world(make);
        const r = w.tab("R");
        const a = w.tab("A");
        const sr = opened(await r.read(), "reader");
        const taking = a.open({ takeOver: TAKE_OVER });
        await w.quiet();
        await w.advance(ANSWER); // no owner answers
        await w.advance(RELEASE - 1);
        assert.ok(!w.store.machines.has("A.w1"), "readers get their whole bound");
        assert.equal(sr.status(), "owned");
        await w.advance(1);
        const res = await taking;
        opened(res, "A");
        assert.equal(res.status === "opened" && res.via, "steal");
        assert.equal(await sr.ended, "stolen");
        assert.ok(r.client.terminated);
        assert.ok(w.journalAt("R.w1:gone") < w.journalAt("A.w1:open full"));
        assert.deepEqual(w.store.violations, []);
    },
    { "the crypto side not stopped on loss": control((o) => set(o, "stopOnLoss", () => undefined)) },
);

rule(
    "two requesters racing for a hand-over: exactly one acquires, the other is told `busy` at once, and nobody steals from the winner",
    async (make) => {
        // (1) both requests reach the owner while it closes; (2) the second reaches it after it let go.
        for (const slowClose of [true, false]) {
            const w = world(make);
            const a = w.tab("A");
            const b = w.tab("B");
            const c = w.tab("C");
            opened(await a.open(), "A");
            if (slowClose) a.machine.gates.close = gate();
            // (2): C's release is held until B has the store.
            else w.origin.policy = (e) => (e.from === "C" && parseOwnershipMessage(e.data)?.t === "release" ? "hold" : "deliver");
            const tb = b.open({ takeOver: TAKE_OVER });
            const tc = c.open({ takeOver: TAKE_OVER });
            if (!slowClose) {
                await w.waitFor(() => w.store.machines.has("B.w1"));
                w.origin.policy = () => "deliver";
                w.origin.release();
            }
            if (slowClose) {
                await w.waitFor(() => posted(w, "accepted").length > 0 && posted(w, "release").length === 2);
                await w.quiet();
                const acceptedIds = new Set(posted(w, "accepted").map((e) => (parseOwnershipMessage(e.data) as { id: string }).id));
                assert.equal(acceptedIds.size, 1, "the owner accepted exactly one request");
                // The other is answered busy, and reads `held` without the clock moving.
                const loser = (await settledNow(tb)).done ? tb : tc;
                const early = await settledNow(loser);
                assert.ok(early.done, "the second requester was answered at once");
                assert.deepEqual(early.done && early.value, { status: "held", holder: "owner", while: "busy" });
                a.machine.gates.close!.open();
            }
            await w.quiet();
            await w.advance(ANSWER);
            await w.advance(RELEASE + DEFAULT_CLOSE_WITHIN_MS + RELEASE_MARGIN_MS); // every other wait ends
            const [rb, rc] = await Promise.all([tb, tc]);
            assert.deepEqual([rb.status, rc.status].sort(), ["held", "opened"], `slow close ${slowClose}: ${JSON.stringify([rb, rc])}`);
            const won = (rb.status === "opened" ? rb : rc) as Extract<OpenOwnedResult, { status: "opened" }>;
            assert.equal(won.via, "hand-over");
            assert.equal(code(await won.store.port.flushRequests()), "ok", "the winner still owns");
            assert.equal(won.store.status(), "owned");
            assert.deepEqual(w.store.violations, []);
        }
    },
    {
        "no second ask before a steal": control((o) => set(o, "askAgainBeforeSteal", () => false)),
        "no busy answer during a hand-over": control((o) => set(o, "busyWhileHandingOver", () => false)),
    },
);

rule(
    "an owner that accepted is waited for: the requester waits the owner's close bound, capped at its own releaseWithinMs, plus the margin; exactly",
    async (make) => {
        // (close, the requester's release, how long it waits): a close under its release bound, and one over it (capped).
        for (const [close, release, waits] of [
            [4_000, 5_000, 6_000],
            [20_000, 5_000, 7_000],
            [MAX_BOUND_MS, 5_000, 7_000],
        ] as const) {
            const w = world(make);
            const a = w.tab("A");
            const b = w.tab("B");
            const sa = opened(await a.open({ closeWithinMs: close }), "A");
            a.machine.gates.close = gate();
            const taking = b.open({ takeOver: { answerWithinMs: ANSWER, releaseWithinMs: release } });
            await w.waitFor(() => w.origin.journal.includes("A.w1:close-start"));
            const acc = parseOwnershipMessage(posted(w, "accepted")[0]!.data);
            assert.deepEqual(acc && acc.t === "accepted" && acc.closeWithinMs, close, "accepted carries the close bound");
            // The owner's page is busy: it neither terminates nor releases while the requester waits.
            a.page.block();
            await w.advance(waits - 1);
            assert.ok(!(await settledNow(taking)).done, `close ${close}: the requester still waits at ${waits - 1} ms`);
            await w.advance(1);
            const r = await settledNow(taking);
            assert.ok(r.done, `close ${close}: the requester answered at ${waits} ms`);
            assert.deepEqual(r.done && r.value, { status: "held", holder: "owner", while: "closing" }, "an owner that accepted is never stolen from");
            assert.deepEqual(w.origin.holders(storeLockName(STORE)).map((h) => h.ctx), ["A"], "nothing was stolen");
            a.page.unblock();
            a.machine.gates.close.open();
            await w.quiet();
            void sa;
            assert.deepEqual(w.store.violations, []);
        }
    },
    {
        "a steal after an accepted hand-over": control((o) => set(o, "stealAfterAccepted", () => true)),
        "the requester ignores the owner's close bound": control((o) => set(o, "waitForOwnersClose", (_close: number, release: number) => release)),
        "the owner's bound not capped (a forged hour stalls the requester)": control((o) => set(o, "capReceivedBound", (received: number) => received)),
    },
);

rule(
    "an owner still deciding is not stolen from: it says so at once, the requester waits for its answer; an answer past the owner's bound is a no",
    async (make) => {
        // A decision within the bound: handed over.
        {
            const w = world(make);
            const a = w.tab("A");
            const b = w.tab("B");
            let yes!: (v: boolean) => void;
            opened(await a.open({ handOver: () => new Promise<boolean>((r) => (yes = r)), decideWithinMs: 8_000 }), "A");
            const taking = b.open({ takeOver: TAKE_OVER });
            await w.waitFor(() => posted(w, "deciding").length === 1);
            await w.advance(5_000);
            assert.ok(!(await settledNow(taking)).done);
            assert.deepEqual(w.origin.holders(storeLockName(STORE)).map((h) => h.ctx), ["A"], "not stolen while deciding");
            yes(true);
            const r = await taking;
            assert.equal(r.status === "opened" && r.via, "hand-over");
        }
        // No decision within the owner's bound: declined, exactly at the bound.
        {
            const w = world(make);
            const a = w.tab("A");
            const b = w.tab("B");
            const sa = opened(await a.open({ handOver: () => new Promise<boolean>(() => undefined), decideWithinMs: 8_000 }), "A");
            const taking = b.open({ takeOver: TAKE_OVER });
            await w.waitFor(() => posted(w, "deciding").length === 1);
            await w.advance(8_000 - 1);
            assert.ok(!(await settledNow(taking)).done);
            await w.advance(1);
            assert.deepEqual(await taking, { status: "declined" });
            assert.equal(code(await sa.port.flushRequests()), "ok");
        }
    },
    {
        "the requester does not wait for a decision": control((o) => set(o, "waitForDecision", () => false)),
        "the owner's decision unbounded": control((o) => set(o, "boundDecision", (p: Promise<boolean>) => p)),
    },
);

rule(
    "after one hand-over request is served, the owner serves the next (it is not left `busy`)",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        let answers = [false, true];
        opened(await a.open({ handOver: () => answers.shift() ?? true }), "A");
        assert.deepEqual(await w.tab("B").open({ takeOver: TAKE_OVER }), { status: "declined" });
        const r = await w.tab("C").open({ takeOver: TAKE_OVER });
        assert.equal(r.status === "opened" && r.via, "hand-over", JSON.stringify(r));
        answers = [];
    },
    { "never reset after a hand-over": control((o) => set(o, "resetAfterHandOver", () => false)) },
);

rule(
    "a requester that dies mid-hand-over leaves the owner owning (before its request is read, and while the store closes)",
    async (make) => {
        // Before: its request reaches the owner only after it died.
        {
            const w = world(make);
            const a = w.tab("A");
            const b = w.tab("B");
            const sa = opened(await a.open(), "A");
            w.origin.policy = (e) => (parseOwnershipMessage(e.data)?.t === "release" ? "hold" : "deliver");
            void b.open({ takeOver: TAKE_OVER });
            await w.waitFor(() => w.origin.holdingMessages === 1);
            b.page.kill();
            w.origin.release();
            await w.quiet();
            assert.equal(code(await sa.port.flushRequests()), "ok", "A still owns and works");
            assert.ok(!a.client.calls.includes("close"), "A never closed");
        }
        // While the owner decides: it never closes.
        {
            const w = world(make);
            const a = w.tab("A");
            const b = w.tab("B");
            let yes!: (v: boolean) => void;
            const sa = opened(await a.open({ handOver: () => new Promise<boolean>((r) => (yes = r)) }), "A");
            void b.open({ takeOver: TAKE_OVER });
            await w.waitFor(() => posted(w, "deciding").length === 1);
            b.page.kill();
            yes(true);
            await w.quiet();
            assert.ok(!a.client.calls.includes("close"), "A never closed for a requester that died while it decided");
            assert.equal(code(await sa.port.flushRequests()), "ok");
            assert.deepEqual(posted(w, "accepted"), []);
        }
        // While the store closes: the owner opens it again and keeps the lock.
        {
            const w = world(make);
            const a = w.tab("A");
            const b = w.tab("B");
            const sa = opened(await a.open(), "A");
            a.machine.gates.close = gate();
            void b.open({ takeOver: TAKE_OVER });
            await w.waitFor(() => w.origin.journal.includes("A.w1:close-start"));
            b.page.kill();
            a.machine.gates.close.open();
            await w.quiet();
            assert.equal(code(await sa.port.flushRequests()), "ok", "A opened again and works");
            assert.equal(sa.status(), "owned");
            assert.deepEqual(w.origin.holders(storeLockName(STORE)).map((h) => h.ctx), ["A"]);
            assert.deepEqual(w.store.violations, []);
        }
    },
    { "no check that the requester still waits": control((o) => set(o, "requesterWaiting", async () => true)) },
);

rule(
    "a forged release (any context waiting in the queue, a made-up request id) closes nothing, and never reaches the owner's prompt",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        let prompts = 0;
        const sa = opened(
            await a.open({
                handOver: () => {
                    prompts++;
                    return new Promise<boolean>((r) => r(true));
                },
            }),
            "A",
        );
        // An unrelated context waits in the owner lock's queue.
        const y = w.origin.context("Y");
        void y.locks.request(storeLockName(STORE), { mode: "exclusive" }, () => null);
        // A release under an id nobody holds a request lock for (the tenure learned below).
        const z = w.origin.context("Z").env.openChannel!(handOverChannelName(STORE));
        // Another learns the tenure and sends a release under an id whose request lock it holds, without waiting in the queue itself.
        const x = w.origin.context("X");
        void x.locks.request(requestLockName(STORE, "forged"), { mode: "exclusive" }, () => new Promise(() => undefined));
        const ch = x.env.openChannel!(handOverChannelName(STORE));
        let tenure = "";
        ch.addEventListener("message", (e) => {
            const m = parseOwnershipMessage(e.data);
            if (m?.t === "here") tenure = m.tenure;
        });
        ch.postMessage({ v: OWNERSHIP_PROTOCOL_VERSION, t: "who", id: "x1" });
        await w.waitFor(() => tenure !== "");
        z.postMessage({ v: OWNERSHIP_PROTOCOL_VERSION, t: "release", id: "nobody", tenure, reason: "use-here" });
        await w.quiet();
        assert.ok(!a.client.calls.includes("close"), "a release under an id with no request lock closes nothing");
        ch.postMessage({ v: OWNERSHIP_PROTOCOL_VERSION, t: "release", id: "forged", tenure, reason: "use-here" });
        await w.quiet();
        assert.ok(!a.client.calls.includes("close"), "A never closed");
        assert.equal(code(await sa.port.flushRequests()), "ok");
        assert.deepEqual(posted(w, "accepted"), []);
        assert.equal(prompts, 0, "the owner's prompt never ran for a forged request");
        assert.deepEqual(posted(w, "deciding"), [], "no `deciding` for a forged request");
    },
    {
        "the requester checked only after the prompt": control((o) => set(o, "checkRequesterFirst", () => false)),
        "any waiting context counts as the requester": control((o) =>
            set(o, "requesterWaiting", async (storeName: string, id: string) => {
                const q = await o.env.locks!.query();
                return (q.held ?? []).some((h) => h.name === requestLockName(storeName, id)) && (q.pending ?? []).some((p) => p.name === storeLockName(storeName));
            }),
        ),
    },
);

rule(
    "a stale request cannot release a later owner (it names the old owner's tenure), and a stale reply completes no request",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        const c = w.tab("C");
        opened(await a.open(), "A");
        const sb = opened(await b.open({ takeOver: TAKE_OVER }), "B");
        const oldRelease = posted(w, "release")[0]!.data as { id: string };
        // C waits in the queue (its messages held); the old release is replayed, with the old requester's lock held by a stand-in.
        w.origin.policy = (e) => (e.from === "C" ? "hold" : "deliver");
        const tc = c.open({ takeOver: TAKE_OVER });
        await w.waitFor(() => w.origin.pending(storeLockName(STORE)).includes("C"));
        // A stand-in holds the old request's lock and waits in the queue: only the tenure tells the request is stale.
        const replay = w.origin.context("X");
        void replay.locks.request(requestLockName(STORE, oldRelease.id), { mode: "exclusive" }, () => new Promise(() => undefined));
        void replay.locks.request(storeLockName(STORE), { mode: "exclusive" }, () => null);
        const ch = replay.env.openChannel!(handOverChannelName(STORE));
        ch.postMessage(oldRelease);
        ch.postMessage({ v: OWNERSHIP_PROTOCOL_VERSION, t: "declined", id: "A-999" });
        await w.quiet();
        assert.equal(code(await sb.port.flushRequests()), "ok", "B still owns");
        assert.ok(!b.client.calls.includes("close"), "B never closed");
        w.origin.policy = () => "deliver";
        w.origin.release();
        const rc = await tc;
        assert.equal(rc.status, "opened", "C's own request is served normally");
        assert.deepEqual(w.store.violations, []);
    },
    { "any tenure accepted": control((o) => set(o, "addressedToThisHold", () => true)) },
);

rule(
    "no deadlock when both sides call each other's operations",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open(), "A");
        const self = await a.own.takeOver(STORE, TAKE_OVER);
        assert.deepEqual(self, { status: "held", holder: "this-context" });
        assert.equal(code(await sa.port.flushRequests()), "ok");
        const closing = sa.close();
        const taking = b.open({ takeOver: TAKE_OVER });
        assert.deepEqual(await closing, { ok: true, value: null });
        opened(await taking, "B");
        assert.equal(await sa.ended, "closed");
        assert.deepEqual(w.origin.holders(storeLockName(STORE)).map((h) => h.ctx), ["B"]);
        assert.deepEqual(w.store.violations, []);
    },
    { "one hold per context not kept": control((o) => set(o, "heldInThisContext", () => false)) },
);

rule(
    "destroyStore() while another context owns or reads the store is refused, deletes nothing, and makes no worker",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open(), "A");
        assert.deepEqual(await b.own.destroy(STORE, b.newClient), { status: "held", holder: "owner" });
        assert.deepEqual(b.clients, []);
        assert.ok(w.store.exists, "the store is still there");
        assert.equal(code(await sa.port.flushRequests()), "ok");
        assert.deepEqual(await sa.destroy(), { ok: true, value: null });
        assert.ok(!w.store.exists);
        assert.deepEqual(await b.own.destroy(STORE, b.newClient), { status: "destroyed" });
        assert.ok(b.client.terminated);
        assert.deepEqual(w.store.violations, []);
    },
    { "destroy without the lock": control((o) => set(o, "lockBeforeOpen", () => false)) },
);

describe("hand-over bounds, exactly", () => {
    for (const closeWithinMs of [3_000, undefined]) {
        const bound = closeWithinMs ?? 10_000; // the default, as documented
        test(`a close that does not answer within ${closeWithinMs === undefined ? "the default" : "its"} bound (${bound} ms) has its worker terminated; then the lock goes`, async () => {
            const w = world();
            const a = w.tab("A");
            const b = w.tab("B");
            const sa = opened(await a.open(closeWithinMs === undefined ? {} : { closeWithinMs }), "A");
            a.machine.gates.close = gate(); // never opened
            // The requester waits the owner's close bound (capped at its own releaseWithinMs) plus the margin.
            const taking = b.open({ takeOver: { answerWithinMs: ANSWER, releaseWithinMs: bound } });
            await w.waitFor(() => w.origin.journal.includes("A.w1:close-start"));
            await w.advance(bound - 1);
            assert.ok(!a.client.terminated, "not before the bound");
            await w.advance(1);
            assert.ok(a.client.terminated, "terminated at the bound");
            const r = await taking;
            assert.equal(r.status === "opened" && r.via, "hand-over");
            assert.equal(await sa.ended, "handed-over");
            assert.ok(w.journalAt("A.w1:gone") < w.journalAt("B.w1:open full"));
            assert.deepEqual(w.store.violations, []);
        });
    }

    test("answerWithinMs: an owner that does not answer is stolen from at exactly the bound (twice: the release, then the second ask)", async () => {
        const w = world();
        const a = w.tab("A");
        const b = w.tab("B");
        opened(await a.open(), "A");
        w.origin.policy = (e) => (e.to === "A" && parseOwnershipMessage(e.data)?.t === "release" ? "drop" : "deliver");
        const taking = b.open({ takeOver: TAKE_OVER });
        await w.waitFor(() => posted(w, "release").length === 1);
        await w.advance(ANSWER - 1);
        assert.equal(posted(w, "who").length, 1, "no second ask yet");
        await w.advance(1);
        await w.waitFor(() => posted(w, "who").length === 2);
        // A answers the second ask with the same tenure: still the same owner, not answering: steal.
        const r = await taking;
        assert.equal(r.status === "opened" && r.via, "steal");
    });

    test("an `accepted` for another request is not read as this one's: the requester does not wait out its close bound", async () => {
        const w = world();
        const a = w.tab("A");
        const b = w.tab("B");
        opened(await a.open(), "A");
        w.origin.policy = (e) => (e.to === "A" && parseOwnershipMessage(e.data)?.t === "release" ? "drop" : "deliver");
        const taking = b.open({ takeOver: TAKE_OVER });
        await w.waitFor(() => posted(w, "release").length === 1);
        const x = w.origin.context("X").env.openChannel!(handOverChannelName(STORE));
        x.postMessage({ v: OWNERSHIP_PROTOCOL_VERSION, t: "accepted", id: "someone-else", closeWithinMs: 60_000 });
        await w.quiet();
        await w.advance(ANSWER);
        const r = await taking;
        assert.equal(r.status === "opened" && r.via, "steal", JSON.stringify(r));
    });

    test("a grant that comes after the requester gave up is let go, not kept", async () => {
        const w = world();
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open({ handOver: () => false }), "A");
        const taking = b.open({ takeOver: TAKE_OVER });
        await w.waitFor(() => w.origin.pending(storeLockName(STORE)).includes("B") && posted(w, "release").length === 1);
        b.page.block();
        // A declines (the answer waits for B's page), then closes: the lock is granted to B's waiting request.
        await w.waitFor(() => posted(w, "declined").length === 1);
        await sa.close();
        await w.waitFor(() => w.origin.holders(storeLockName(STORE)).some((h) => h.ctx === "B"));
        b.page.unblock();
        assert.deepEqual(await taking, { status: "declined" });
        await w.waitFor(() => w.origin.holders(storeLockName(STORE)).length === 0);
    });
});

describe("hand-over ends the UI acts on", () => {
    test("the close timed out and the requester went away: the owner keeps the store with a NEW worker", async () => {
        const w = world();
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open({ closeWithinMs: 2_000 }), "A");
        a.machine.gates.close = gate();
        void b.open({ takeOver: { answerWithinMs: ANSWER, releaseWithinMs: ANSWER } });
        await w.waitFor(() => w.origin.journal.includes("A.w1:close-start"));
        b.page.kill();
        await w.advance(2_000);
        await w.waitFor(() => a.clients.length === 2);
        assert.equal(code(await sa.port.flushRequests()), "ok", "A works on a new worker");
        assert.equal(sa.status(), "owned");
        assert.ok(a.clients[0]!.terminated);
        assert.deepEqual(w.store.violations, []);
    });

    test("…and if the store cannot be opened again: `hand-over-failed`, the lock free", async () => {
        const w = world();
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open({ closeWithinMs: 2_000 }), "A");
        a.machine.gates.close = gate();
        void b.open({ takeOver: { answerWithinMs: ANSWER, releaseWithinMs: ANSWER } });
        await w.waitFor(() => w.origin.journal.includes("A.w1:close-start"));
        b.page.kill();
        w.rig.onSpawn = (m) => (m.failOpen = { code: "store-unavailable", message: "x" });
        await w.advance(2_000);
        assert.equal(await sa.ended, "hand-over-failed");
        assert.equal(a.clients.length, 2, "a new worker was tried");
        assert.deepEqual(w.origin.holders(storeLockName(STORE)), []);
    });
});

describe("sign-out from a tab that does not own the store", () => {
    test("takeOverAndDestroy: a responsive owner hands over, then the store is deleted under the lock", async () => {
        const w = world();
        const a = w.tab("A");
        const x = w.tab("X");
        const sa = opened(await a.open(), "A");
        const r = await x.own.takeOverAndDestroy(STORE, x.newClient, TAKE_OVER);
        assert.deepEqual(r, { status: "destroyed" });
        assert.equal(await sa.ended, "handed-over");
        assert.ok(!w.store.exists);
        assert.deepEqual(w.origin.holders(storeLockName(STORE)), []);
        assert.deepEqual(w.store.violations, []);
    });

    test("takeOverAndDestroy: an unresponsive owner (busy page) is stolen from; its worker stops by itself before the delete", async () => {
        const w = world();
        const a = w.tab("A");
        const x = w.tab("X");
        opened(await a.open(), "A");
        a.page.block();
        const destroying = x.own.takeOverAndDestroy(STORE, x.newClient, TAKE_OVER);
        await w.quiet();
        await w.advance(ANSWER);
        assert.deepEqual(await destroying, { status: "destroyed" });
        assert.ok(w.journalAt("A.w1:gone") < w.journalAt("X.w1:destroy"));
        assert.ok(!w.store.exists);
        assert.deepEqual(w.store.violations, []);
    });

    test("takeOverAndDestroy: a hold lost during the delete stops its worker: `failed`, not `destroyed`", async () => {
        const w = world();
        const x = w.tab("X");
        w.rig.onSpawn = (m) => (m.gates.destroy = gate());
        const destroying = x.own.takeOverAndDestroy(STORE, x.newClient, TAKE_OVER);
        await w.waitFor(() => w.origin.journal.includes("X.w1:> destroy"));
        w.origin.failHeld("X", storeLockName(STORE));
        await w.quiet();
        x.machine.gates.destroy!.open();
        const r = await destroying;
        assert.equal(r.status, "failed", JSON.stringify(r));
        assert.ok(w.store.exists, "nothing was deleted after the hold was lost");
    });

    test("takeOverAndDestroy: a declining owner keeps its store", async () => {
        const w = world();
        const a = w.tab("A");
        const x = w.tab("X");
        opened(await a.open({ handOver: () => false }), "A");
        assert.deepEqual(await x.own.takeOverAndDestroy(STORE, x.newClient, TAKE_OVER), { status: "declined" });
        assert.ok(w.store.exists);
        assert.deepEqual(x.clients, []);
    });
});

rule(
    "an owner still deciding at the requester's own cap keeps the store: `held` at exactly min(its bound, the cap) + answerWithinMs, never a steal",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        let yes!: (v: boolean) => void;
        const sa = opened(await a.open({ handOver: () => new Promise<boolean>((r) => (yes = r)), decideWithinMs: 60_000 }), "A");
        const taking = b.open({ takeOver: { ...TAKE_OVER, decideWithinMs: 5_000 } });
        await w.waitFor(() => posted(w, "deciding").length === 1);
        await w.quiet();
        await w.advance(5_000 + ANSWER - 1);
        assert.ok(!(await settledNow(taking)).done, "the requester still waits just before its cap");
        await w.advance(1);
        const r = await settledNow(taking);
        assert.ok(r.done, "the requester answers at its cap");
        assert.deepEqual(r.done && r.value, { status: "held", holder: "owner", while: "deciding" }, "an owner still deciding is never stolen from");
        await w.advance(RELEASE + ANSWER);
        assert.ok(!w.origin.journal.some((e) => e.startsWith(`steal ${storeLockName(STORE)} `)), "nothing was stolen");
        assert.deepEqual(w.origin.holders(storeLockName(STORE)).map((h) => h.ctx), ["A"]);
        // The owner's late yes finds no requester waiting: nothing closes.
        yes(true);
        await w.quiet();
        assert.ok(!a.client.calls.includes("close"), "a yes after the requester left closes nothing");
        assert.equal(code(await sa.port.flushRequests()), "ok");
        assert.deepEqual(posted(w, "accepted"), []);
    },
    {
        "a steal from an owner still deciding": control((o) => set(o, "holdWhileDeciding", () => false)),
        "the owner's decision bound not capped by the requester's": control((o) => set(o, "capReceivedBound", (received: number) => received)),
    },
);

describe("bounds above what the protocol carries", () => {
    test("every bound over MAX_BOUND_MS (and 2^31 ms, which a timer runs at once) is a RangeError; MAX_BOUND_MS itself is accepted", async () => {
        const w = world();
        const a = w.tab("A");
        const b = w.tab("B");
        opened(await a.open(), "A");
        for (const bad of [MAX_BOUND_MS + 1, 4_000_000, 2 ** 31]) {
            await assert.rejects(b.open({ takeOver: { answerWithinMs: bad, releaseWithinMs: RELEASE } }), RangeError, `answerWithinMs ${bad}`);
            await assert.rejects(b.open({ takeOver: { answerWithinMs: ANSWER, releaseWithinMs: bad } }), RangeError, `releaseWithinMs ${bad}`);
            await assert.rejects(b.open({ takeOver: { ...TAKE_OVER, decideWithinMs: bad } }), RangeError, `takeOver.decideWithinMs ${bad}`);
            await assert.rejects(b.open({ closeWithinMs: bad }), RangeError, `closeWithinMs ${bad}`);
            await assert.rejects(b.open({ decideWithinMs: bad }), RangeError, `decideWithinMs ${bad}`);
            await assert.rejects(b.own.takeOverAndDestroy(STORE, b.newClient, { answerWithinMs: bad, releaseWithinMs: RELEASE }), RangeError, `takeOverAndDestroy ${bad}`);
            assert.throws(() => withStoreLocks(a.machine.port, { env: { locks: a.page.locks, clock: a.page.env.clock }, previousWriterWithinMs: bad }), RangeError, `previousWriterWithinMs ${bad}`);
        }
        assert.throws(() => withStoreLocks(a.machine.port, { env: { locks: a.page.locks, clock: a.page.env.clock }, previousWriterWithinMs: 0 }), RangeError, "previousWriterWithinMs 0");
        assert.deepEqual(b.clients, [], "no client was made");
        withStoreLocks(a.machine.port, { env: { locks: a.page.locks, clock: a.page.env.clock }, previousWriterWithinMs: MAX_BOUND_MS });
        assert.deepEqual(await b.open({ closeWithinMs: MAX_BOUND_MS, decideWithinMs: MAX_BOUND_MS }), { status: "held", holder: "owner" });
    });

    test("the double's clock runs a delay of 2^31 ms or more as a browser does (a signed 32-bit wrap: at once)", async () => {
        const clock = new ManualClock();
        const fired: number[] = [];
        for (const ms of [2 ** 31, 4_000_000_000, 2 ** 31 - 1]) clock.setTimeout(() => fired.push(ms), ms);
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(fired, [2 ** 31, 4_000_000_000], "the wrapped delays fired at once; 2^31 - 1 ms still waits");
    });
});

describe("serveCryptoPort in a browser worker serves a stored store only through withStoreLocks", () => {
    /** A worker realm for the duration of `fn` (Node has no WorkerGlobalScope). */
    const inWorker = async (fn: () => Promise<void>) => {
        const g = globalThis as { WorkerGlobalScope?: unknown };
        g.WorkerGlobalScope = class WorkerGlobalScope {};
        try {
            await fn();
        } finally {
            delete g.WorkerGlobalScope;
        }
    };
    const served = (wrapLocks: boolean, options: Parameters<typeof workerEntry.serveCryptoPort>[2] = {}) => {
        const clock = new ManualClock();
        const origin = new Origin(clock);
        const store = new StoreModel(origin, STORE);
        const ctx = origin.context("W");
        const machine = new Machine(store, ctx, { send: async () => ({ ok: true, body: "{}" }) });
        const client = new workerEntry.CryptoWorkerClient({
            spawn: () => {
                const { port1, port2 } = new MessageChannel();
                const side = workerEntry.serveCryptoPort(
                    port1 as unknown as workerEntry.Endpoint,
                    () => (wrapLocks ? withStoreLocks(machine.port, { env: { locks: ctx.locks, clock: ctx.env.clock }, stop: () => ctx.close() }) : machine.port),
                    options,
                );
                return {
                    endpoint: port2 as unknown as workerEntry.Endpoint,
                    terminate() {
                        side.close();
                        port1.close();
                        port2.close();
                    },
                };
            },
            transport: { send: async () => ({ ok: true, body: "{}" }) },
        });
        return { client, store };
    };

    test("a bare port: `open` and `destroy` of a stored store answer `store-unavailable`; nothing is made; a memory store opens", async () => {
        await inWorker(async () => {
            const { client, store } = served(false);
            try {
                const r = await client.open(params(STORE, "W"));
                assert.equal(code(r), "store-unavailable");
                assert.match(!r.ok ? r.error.message : "", /withStoreLocks/);
                assert.equal(code(await client.destroy(STORE)), "store-unavailable");
                assert.equal(store.machines.size, 0, "no machine was made");
                assert.ok(store.exists, "nothing was deleted");
                assert.equal(code(await client.open({ userId: "@u:test", deviceId: "W", storeName: null, passphrase: null })), "ok", "a memory store has nothing to share");
            } finally {
                client.terminate();
            }
        });
    });

    test("the opt-out is exactly `storesWithoutLocks: true`: 1, \"true\", \"false\" or false do not opt out", async () => {
        await inWorker(async () => {
            for (const value of [1, "true", "false", false]) {
                const { client, store } = served(false, { storesWithoutLocks: value } as never);
                try {
                    assert.equal(code(await client.open(params(STORE, "W"))), "store-unavailable", JSON.stringify(value));
                    assert.equal(store.machines.size, 0);
                } finally {
                    client.terminate();
                }
            }
        });
    });

    test("the same port through withStoreLocks, or with the named opt-out, opens it; outside a worker nothing is required", async () => {
        for (const [label, wrap, options, worker] of [
            ["withStoreLocks", true, {}, true],
            ["storesWithoutLocks", false, { storesWithoutLocks: true as const }, true],
            ["not a worker", false, {}, false],
        ] as const) {
            const run = async () => {
                const { client, store } = served(wrap, options);
                try {
                    assert.equal(code(await client.open(params(STORE, "W"))), "ok", label);
                    assert.equal(store.machines.size, 1, label);
                } finally {
                    client.terminate();
                }
            };
            if (worker) await inWorker(run);
            else await run();
        }
    });
});

describe("results the old page must not act on", () => {
    rule(
        "every `ok` carrying plaintext or key material that comes back after the loss is answered `not-open`: decrypts, room keys, verification codes",
        async (make) => {
            const w = world(make, (inner) => inner);
            const a = w.tab("A");
            const b = w.tab("B");
            const sa = opened(await a.open(), "A");
            w.origin.stealNotice = (ctx) => (ctx === "A" ? "hold" : "deliver");
            w.origin.policy = (e) => (e.to === "A" ? "drop" : "deliver");
            a.machine.gates.other = gate();
            const calls = {
                decryptRoomEvent: sa.port.decryptRoomEvent({} as never),
                prepareRoom: sa.port.prepareRoom("!r:test", []),
                showQrCode: sa.port.showQrCode("v" as never),
                startSas: sa.port.startSas("v" as never),
                takeEvents: sa.port.takeEvents(),
            };
            await w.waitFor(() => w.store.since(0, "A.w1").filter((e) => e.startsWith("A.w1:> ") && !e.endsWith("open")).length === 5);
            const taking = b.open({ takeOver: TAKE_OVER });
            await w.quiet();
            await w.advance(ANSWER);
            await w.advance(ANSWER);
            opened(await taking, "B");
            assert.equal(sa.status(), "owned", "A has not heard of the steal");
            a.machine.gates.other.open();
            for (const [method, p] of Object.entries(calls)) assert.equal(code(await p), "not-open", `${method}: its ok was not handed to the stale page`);
            assert.ok(a.client.answers.filter((x) => x.endsWith(" ok")).length >= 5, "the worker did answer ok: the page refused them");
            assert.equal(code(await sa.port.health()), "ok", "health carries nothing of the store");
        },
        {
            "only ciphertext confirmed": control((o) => set(o, "confirmEveryResult", () => false)),
            "nothing confirmed": control((o) => set(o, "confirmBeforeSending", () => false)),
        },
    );

    test("the guard's refusal is final: not retryable, and nothing reaches the server", async () => {
        const w = world(real, (inner) => inner);
        const a = w.tab("A");
        const b = w.tab("B");
        let guard!: TransportGuard;
        opened(
            await a.own.openOwned({
                params: params(STORE, "A"),
                newClient: (g) => {
                    guard = g;
                    return a.newClient(g);
                },
            }),
            "A",
        );
        w.origin.stealNotice = (ctx) => (ctx === "A" ? "hold" : "deliver");
        w.origin.policy = (e) => (e.to === "A" ? "drop" : "deliver");
        const taking = b.open({ takeOver: TAKE_OVER });
        await w.quiet();
        await w.advance(ANSWER);
        await w.advance(ANSWER);
        opened(await taking, "B");
        const sends = w.store.sends.length;
        const r = await guard(w.rig.transport(a.page)).send({ kind: "to-device", eventType: "m.room_key", body: "{}" } as never);
        assert.equal(r.ok, false);
        assert.equal(!r.ok && r.retryable, false, "a refusal the client must not retry");
        assert.equal(w.store.sends.length, sends, "nothing was sent");
    });

    rule(
        "a client whose transport did not go through the guard is refused: `open-failed`, terminated, and the lock let go",
        async (make) => {
            const w = world(make);
            const a = w.tab("A");
            const made: PageClient[] = [];
            const unguarded = (_guard: unknown) => {
                const c = new PageClient(w.rig, a.page, w.rig.transport(a.page));
                made.push(c);
                return c;
            };
            const r = await a.own.openOwned({ params: params(STORE, "A"), newClient: unguarded });
            assert.equal(r.status, "open-failed", JSON.stringify(r));
            assert.equal(r.status === "open-failed" && r.error.code, "invalid-argument");
            assert.ok(made[0]!.terminated, "the client was terminated");
            assert.equal(w.store.machines.size, 0, "the store was never opened");
            assert.deepEqual(w.origin.holders(storeLockName(STORE)), [], "the lock was let go");
        },
        { "any client accepted": control((o) => set(o, "requireGuard", () => false)) },
    );

    /** A page whose query() shows no clientId. */
    const noClientId = (a: Tab) => {
        const query = a.page.locks.query.bind(a.page.locks);
        (a.page.locks as { query: typeof query }).query = async () => {
            const q = await query();
            const strip = (l: readonly { name?: string; mode?: string }[] | undefined) => (l ?? []).map(({ name, mode }) => ({ name, mode }));
            return { held: strip(q.held), pending: strip(q.pending) };
        };
    };

    rule(
        "an owner whose `clientId` could not be read is refused at open: `open-failed`, no worker, the lock let go",
        async (make) => {
            const w = world(make);
            const a = w.tab("A");
            noClientId(a);
            const r = await a.open();
            assert.equal(r.status, "open-failed", JSON.stringify(r));
            assert.equal(r.status === "open-failed" && r.error.code, "store-unavailable");
            assert.deepEqual(a.clients, [], "no worker was started");
            assert.deepEqual(w.origin.holders(storeLockName(STORE)), [], "the lock was let go");
        },
        { "opened with every ok refused": control((o) => set(o, "refuseUnidentified", () => false)) },
    );

    rule(
        "…and were it opened, it confirms nothing: every `ok` and send refused as `ownership unknown`",
        async (make) => {
            const w = world(make);
            const a = w.tab("A");
            noClientId(a);
            set(a.own, "refuseUnidentified", () => false);
            const sa = opened(await a.open(), "A");
            const r = await sa.port.flushRequests();
            assert.ok(!r.ok && isOwnershipUnknown(r.error), JSON.stringify(r));
            const sends = w.store.sends.length;
            assert.notEqual(code(await sa.port.encryptRoomEvent({} as never)), "ok");
            assert.equal(w.store.sends.length, sends, "no key share left");
        },
        { "an unknown clientId counts as still the owner": control((o) => set(o, "confirmWithoutClientId", () => true)) },
    );

    /** A owns with no worker locks (only the page refuses); A hears of no steal and no message. */
    const staleWorld = async () => {
        const w = world(real, (inner) => inner);
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open(), "A");
        w.origin.stealNotice = (ctx) => (ctx === "A" ? "hold" : "deliver");
        w.origin.policy = (e) => (e.to === "A" ? "drop" : "deliver");
        const steal = async () => {
            const taking = b.open({ takeOver: TAKE_OVER });
            await w.quiet();
            await w.advance(ANSWER);
            await w.advance(ANSWER);
            opened(await taking, "B");
        };
        return { w, a, b, sa, steal };
    };
    /** A's next query() takes its snapshot at once and answers only when `gate` opens. */
    const gateNextQuery = (a: Tab) => {
        const query = a.page.locks.query.bind(a.page.locks);
        const state = { gate: null as ReturnType<typeof gate> | null, held: 0 };
        (a.page.locks as { query: typeof query }).query = async () => {
            const snapshot = await query();
            const g = state.gate;
            if (g) {
                state.gate = null;
                state.held++;
                await g.promise;
            }
            return snapshot;
        };
        return state;
    };

    test("an answer that arrives while a query() runs is not confirmed by it: the next query, begun after, decides", async () => {
        const { w, a, sa, steal } = await staleWorld();
        const q = gateNextQuery(a);
        const g = gate();
        q.gate = g;
        const first = sa.port.flushRequests();
        await w.quiet();
        assert.equal(q.held, 1, "the first answer's query runs (its snapshot taken before the steal)");
        await steal();
        const second = sa.port.flushRequests();
        await w.quiet();
        g.open();
        assert.equal(code(await first), "ok", "the first answer: confirmed by the query begun after it arrived, before the steal");
        assert.equal(code(await second), "not-open", "the second answer came while that query ran: a later query, after the steal, refuses it");
    });

    test("a hold that ends while its confirm's query runs (a close) confirms nothing", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        const q = gateNextQuery(a);
        const g = gate();
        q.gate = g;
        const answer = sa.port.flushRequests();
        await w.quiet();
        assert.equal(q.held, 1);
        const closing = sa.close();
        await w.waitFor(() => w.origin.holders(storeLockName(STORE)).length === 0);
        g.open();
        assert.equal(code(await answer), "not-open", "the query's snapshot predates the release; the hold had ended");
        assert.equal(code(await closing), "ok");
    });

    test("the confirm checks the lock's mode: this context holding the store's lock shared does not confirm an owner", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        w.origin.stealNotice = (ctx) => (ctx === "A" ? "hold" : "deliver");
        const name = storeLockName(STORE);
        // Another context steals the owner lock and lets it go; then this context (unaware) holds it shared.
        await new Promise<void>((resolve) => void w.origin.context("X").locks.request(name, { mode: "exclusive", steal: true }, () => (resolve(), null)));
        void a.page.locks.request(name, { mode: "shared" }, () => new Promise(() => undefined));
        await w.waitFor(() => w.origin.holders(name).some((h) => h.ctx === "A" && h.mode === "shared"));
        assert.equal(sa.status(), "owned", "A has not heard of the steal");
        assert.equal(code(await sa.port.flushRequests()), "not-open");
    });

    test("every method but `health` has its `ok` confirmed: after the loss each answers `not-open` (the port's full method list)", async () => {
        const { a, sa, steal } = await staleWorld();
        await steal();
        a.machine.shareNext = false;
        const lifecycle = new Set(["open", "close", "destroy", "recreate"]);
        const seen: string[] = [];
        for (const method of PORT_METHODS) {
            if (lifecycle.has(method)) continue;
            const r = await (sa.port[method] as () => Promise<Result<unknown>>)();
            seen.push(`${method}:${code(r)}`);
        }
        assert.deepEqual(
            seen,
            PORT_METHODS.filter((m) => !lifecycle.has(m)).map((m) => `${m}:${m === "health" ? "ok" : "not-open"}`),
        );
    });

    test("a query() that never settles: the confirm answers at the store's close bound, `not-open` told apart from a loss, the hold kept", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open({ closeWithinMs: 2_000 }), "A");
        (a.page.locks as unknown as { query: () => Promise<never> }).query = () => new Promise(() => undefined);
        const answer = sa.port.flushRequests();
        await w.quiet();
        await w.advance(2_000 - 1);
        assert.ok(!(await settledNow(answer)).done, "not before the bound");
        await w.advance(1);
        const r = await settledNow(answer);
        assert.ok(r.done && !r.value.ok && isOwnershipUnknown(r.value.error), JSON.stringify(r));
        assert.equal(sa.status(), "owned");
    });

    test("query() throwing is never \"still the owner\"", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        assert.equal(code(await sa.port.flushRequests()), "ok");
        (a.page.locks as unknown as { query: () => Promise<never> }).query = async () => {
            throw new Error("the lock manager failed");
        };
        const sends = w.store.sends.length;
        const r = await sa.port.flushRequests();
        assert.ok(!r.ok && r.error.code === "not-open" && isOwnershipUnknown(r.error), `refused, and told apart from a loss: ${JSON.stringify(r)}`);
        assert.equal(sa.status(), "owned", "the hold did not end: the caller retries");
        assert.notEqual(code(await sa.port.encryptRoomEvent({} as never)), "ok");
        assert.equal(w.store.sends.length, sends);
    });
});

describe("the worker side, more", () => {
    workerRule(
        "a stolen worker whose realm takes a while to end keeps its alive lock until it is gone: the new owner opens only after",
        async (wrap) => {
            const w = world(real, wrap);
            w.rig.delayTeardown = true;
            const a = w.tab("A");
            const c = w.tab("C");
            opened(await a.open(), "A");
            const old = a.client.worker;
            a.page.block();
            const taking = c.open({ takeOver: TAKE_OVER });
            await w.quiet();
            await w.advance(ANSWER);
            await w.waitFor(() => old.closing);
            await w.quiet();
            assert.ok(!w.store.machines.has("C.w1"), "C has not opened while A's realm still exists");
            assert.ok(old.alive, "A's worker realm is still being torn down");
            old.tearDown();
            opened(await taking, "C");
            assert.ok(w.journalAt("A.w1:gone") < w.journalAt("C.w1:open full"));
            assert.deepEqual(w.store.violations, []);
        },
        {
            "the alive lock let go at the loss": workerControl("stopOnLoss", function (this: { held: { alive: { letGo(): void } } | null; stopRealm: () => void }) {
                this.held?.alive.letGo();
                this.stopRealm();
            }),
            "both locks let go at the loss": workerControl("stopOnLoss", function (this: { held: { writer: { letGo(): void }; alive: { letGo(): void } } | null; stopRealm: () => void }) {
                this.held?.writer.letGo();
                this.held?.alive.letGo();
                this.stopRealm();
            }),
        },
    );

    workerRule(
        "a reader's worker stops by itself when an owner's worker steals (its page blocked)",
        async (wrap) => {
            const w = world(real, wrap);
            const r = w.tab("R");
            const a = w.tab("A");
            const sr = opened(await r.read(), "R");
            void sr;
            r.page.block();
            const taking = a.open({ takeOver: TAKE_OVER });
            await w.quiet();
            await w.advance(ANSWER);
            await w.advance(RELEASE);
            await w.advance(ANSWER);
            const ra = await taking;
            opened(ra, "A");
            assert.ok(!r.client.worker.alive, "the reader's worker stopped by itself");
            assert.ok(w.journalAt("R.w1:gone") < w.journalAt("A.w1:open full"));
            assert.deepEqual(w.store.violations, []);
        },
        { "the worker not stopped on loss": workerControl("stopOnLoss", () => undefined) },
    );

    test("the platform failing the worker's writer lock: the worker stops, fails its calls in flight, and writes nothing more", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        a.machine.gates.sync = gate();
        const syncing = sa.port.receiveSync(null as never);
        await w.waitFor(() => w.origin.journal.includes("A.w1:> receiveSync"));
        const at = w.origin.journal.length;
        w.origin.failHeld("A.w1", storeWriterLockName(STORE));
        await w.waitFor(() => !a.client.workers[0]!.alive);
        a.machine.gates.sync.open();
        assert.notEqual(code(await syncing), "ok");
        assert.deepEqual(w.store.since(at, "A.w1"), [], "no machine call after the failure");
        assert.ok(a.client.answers.includes("A.w1 receiveSync not-open"), "the call in flight was failed by the worker");
    });

    test("a failed close keeps both locks (the machine may still be there)", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        void sa;
        a.machine.failClose = { code: "storage-failed", message: "x" };
        assert.equal(code(await a.client.close()), "storage-failed");
        assert.deepEqual(w.origin.holders(storeWriterLockName(STORE)).map((h) => h.ctx), ["A.w1"]);
        assert.deepEqual(w.origin.holders(storeAliveLockName(STORE)).map((h) => h.ctx), ["A.w1"]);
    });

    test("a worker with one store open refuses to delete another (it would do so without that store's locks)", async () => {
        const clock = new ManualClock();
        const origin = new Origin(clock);
        const store = new StoreModel(origin, STORE);
        const other = "chat:other";
        const ctx = origin.context("W");
        const machine = new Machine(store, ctx, { send: async () => ({ ok: true, body: "{}" }) });
        const destroyed: string[] = [];
        const inner = { ...machine.port, destroy: async (name: string) => (destroyed.push(name), { ok: true as const, value: null }) } as CryptoPort;
        // Another worker owns the other store.
        const x = origin.context("X");
        const xm = new Machine(new StoreModel(origin, other), x, { send: async () => ({ ok: true, body: "{}" }) });
        const xp = withStoreLocks(xm.port, { env: { locks: x.locks, clock: x.env.clock }, stop: () => x.close() });
        assert.equal(code(await xp.open(params(other, "X"))), "ok");
        const port = withStoreLocks(inner, { env: { locks: ctx.locks, clock: ctx.env.clock }, stop: () => ctx.close() });
        assert.equal(code(await port.open(params(STORE, "W"))), "ok");
        assert.equal(code(await port.destroy(other)), "already-open");
        assert.deepEqual(destroyed, [], "nothing deleted");
        assert.ok(x.alive);
        assert.equal(code(await xp.flushRequests()), "ok", "the other store's owner is untouched");
    });
});

describe("the hand-over's other answers", () => {
    test("a hand-over callback that throws declines", async () => {
        const w = world();
        const a = w.tab("A");
        const sa = opened(
            await a.open({
                handOver: () => {
                    throw new Error("the prompt failed");
                },
            }),
            "A",
        );
        assert.deepEqual(await w.tab("B").open({ takeOver: TAKE_OVER }), { status: "declined" });
        assert.equal(code(await sa.port.flushRequests()), "ok");
    });

    test("a holder serving no hand-over (a bare hold) answers `declined` at once", async () => {
        const w = world();
        const a = w.tab("A");
        const held = await a.own.acquire(STORE);
        assert.equal(held.status, "acquired");
        const r = await settledNow(w.tab("B").open({ takeOver: TAKE_OVER }));
        assert.deepEqual(r, { done: true, value: { status: "declined" } }, "answered without the clock moving");
    });

    test("the request says why: \"use-here\" from openOwned, \"sign-out\" from takeOverAndDestroy; the owner's handOver sees it", async () => {
        const w = world();
        const a = w.tab("A");
        const seen: string[] = [];
        opened(await a.open({ handOver: (r) => (seen.push(r.reason), false) }), "A");
        assert.deepEqual(await w.tab("B").open({ takeOver: TAKE_OVER }), { status: "declined" });
        assert.deepEqual(await w.tab("X").own.takeOverAndDestroy(STORE, w.tab("Y").newClient, TAKE_OVER), { status: "declined" });
        assert.deepEqual(seen, ["use-here", "sign-out"]);
        assert.deepEqual(
            posted(w, "release").map((e) => (parseOwnershipMessage(e.data) as { reason: string }).reason),
            ["use-here", "sign-out"],
        );
    });

    test("resuming after a timed-out close reuses nothing of the terminated client; after a clean close, the same worker opens again (none leaked)", async () => {
        for (const timedOut of [true, false]) {
            const w = world();
            const a = w.tab("A");
            const b = w.tab("B");
            const sa = opened(await a.open({ closeWithinMs: 2_000 }), "A");
            if (timedOut) a.machine.gates.close = gate();
            else a.machine.gates.close = gate();
            void b.open({ takeOver: { answerWithinMs: ANSWER, releaseWithinMs: ANSWER } });
            await w.waitFor(() => w.origin.journal.includes("A.w1:close-start"));
            b.page.kill();
            if (timedOut) await w.advance(2_000);
            else a.machine.gates.close.open();
            await w.quiet();
            assert.equal(code(await sa.port.flushRequests()), "ok", `timed out ${timedOut}: A works again`);
            const live = a.clients.flatMap((c) => c.workers).filter((x) => x.alive);
            assert.equal(live.length, 1, `timed out ${timedOut}: one live worker: ${a.clients.flatMap((c) => c.workers).map((x) => `${x.id} ${x.alive}`).join(", ")}`);
            if (timedOut) {
                assert.equal(a.clients.length, 2, "a new client");
                const old = a.clients[0]!;
                assert.ok(old.terminated);
                const before = old.calls.length;
                await sa.port.flushRequests();
                assert.equal(old.calls.length, before, "the terminated client gets no call");
            } else {
                assert.equal(a.clients.length, 1, "the cleanly closed worker opened again: no new one");
                assert.deepEqual(a.client.calls.filter((m) => m === "open").length, 2);
            }
        }
    });
});

describe("browserOwnershipEnv", () => {
    test("Web Locks without query() count as missing", () => {
        const g = globalThis as { navigator?: unknown };
        const had = Object.getOwnPropertyDescriptor(globalThis, "navigator");
        try {
            Object.defineProperty(globalThis, "navigator", { value: { locks: { request: () => Promise.resolve() } }, configurable: true });
            assert.equal(main.browserOwnershipEnv().locks, null);
            Object.defineProperty(globalThis, "navigator", { value: { locks: { request: () => Promise.resolve(), query: () => Promise.resolve({}) } }, configurable: true });
            assert.notEqual(main.browserOwnershipEnv().locks, null);
        } finally {
            if (had) Object.defineProperty(globalThis, "navigator", had);
            else delete g.navigator;
        }
    });
});

// Keep the type import used (the port shape the rig serves).
export type { CryptoPort };

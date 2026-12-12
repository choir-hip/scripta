// The owner lock's rules (src/ownership.ts), on a double of one origin's
// Web Locks and BroadcastChannel (test/support/web-locks.ts) and a store
// shared by several contexts (test/support/owner-rig.ts), which records
// two machines at once and every write by a context not holding the lock.
// Each rule runs with the real StoreOwnership and with controls: a
// subclass with that rule's method taken out, where the same check must
// fail. Time is a ManualClock: a bound passes only when the test moves it.

import assert from "node:assert/strict";
import { describe } from "node:test";
import { test } from "./support/bounded.ts";
import { ruleOf } from "./support/rule.ts";
import { answered, ManualClock, settled } from "./support/clock.ts";
import { Origin, type Context } from "./support/web-locks.ts";
import { gate, params, StoreModel, TabPort } from "./support/owner-rig.ts";
import {
    handOverChannelName,
    OWNERSHIP_PROTOCOL_VERSION,
    ownershipSupport,
    parseOwnershipMessage,
    storeLockName,
    StoreOwnership,
    type HoldLoss,
    type HoldRole,
    type OpenOwnedResult,
    type OwnedStore,
    type OwnershipEnv,
} from "../src/ownership.ts";
import * as main from "../src/index.ts";

type Make = (env: OwnershipEnv) => StoreOwnership;
const real: Make = (env) => new StoreOwnership(env);
const rule = ruleOf<Make>(real);

const STORE = "chat:%40u%3Atest";
const ANSWER = 1_000;
const RELEASE = 5_000;
const TAKE_OVER = { answerWithinMs: ANSWER, releaseWithinMs: RELEASE };

/** Each control: StoreOwnership with one rule's method replaced. */
function control(over: (o: StoreOwnership) => void): Make {
    return (env) => {
        const o = new StoreOwnership(env);
        over(o);
        return o;
    };
}
const set = (o: StoreOwnership, name: string, fn: unknown) => Object.defineProperty(o, name, { value: fn });

interface Tab {
    readonly ctx: Context;
    readonly tp: TabPort;
    readonly own: StoreOwnership;
    open(extra?: { takeOver?: typeof TAKE_OVER; handOver?: () => boolean; closeWithinMs?: number }): Promise<OpenOwnedResult>;
    read(): Promise<OpenOwnedResult>;
}

function world(make: Make) {
    const clock = new ManualClock();
    const origin = new Origin(clock);
    const store = new StoreModel(origin, STORE);
    const tab = (id: string): Tab => {
        const ctx = origin.context(id);
        const tp = new TabPort(store, id);
        const own = make(ctx.env);
        return {
            ctx,
            tp,
            own,
            open: (extra = {}) => own.openOwned({ params: params(STORE, id), client: tp.port, ...extra }),
            read: () => own.openReader({ params: params(STORE, id), client: tp.port }),
        };
    };
    return { clock, origin, store, tab };
}

/** Lets every queued task of the doubles run (no time passes). */
const pump = () => settled(40);

function opened(r: OpenOwnedResult, what: string): OwnedStore {
    assert.equal(r.status, "opened", `${what}: ${JSON.stringify(r)}`);
    return (r as Extract<OpenOwnedResult, { status: "opened" }>).store;
}

/** The index of `entry` in the store's log (it must be there). */
function at(log: readonly string[], entry: string): number {
    const i = log.indexOf(entry);
    assert.ok(i >= 0, `${entry} is not in the log: ${log.join(", ")}`);
    return i;
}

describe("the owner lock: names and messages", () => {
    test("the lock and channel names are a fixed prefix and the store's name, nothing else", () => {
        assert.equal(storeLockName(STORE), `chat-crypto-store:${STORE}`);
        assert.equal(handOverChannelName(STORE), `chat-crypto-store-handover:${STORE}`);
        assert.equal(OWNERSHIP_PROTOCOL_VERSION, 1);
    });

    test("the main entry exports the module", () => {
        for (const name of ["openOwned", "openReader", "acquireStore", "takeOverStore", "destroyStore", "ownershipSupport", "StoreOwnership", "storeLockName"]) {
            assert.equal(typeof (main as Record<string, unknown>)[name], "function", name);
        }
    });

    test("a malformed or foreign message is ignored", () => {
        for (const bad of [null, 1, "who", {}, { v: 2, t: "who", id: "x" }, { v: 1, t: "who" }, { v: 1, t: "here", id: "x", tenure: "t", role: "admin" }, { v: 1, t: "release", id: "x" }, { v: 1, t: "nope", id: "x" }, { v: 1, t: "who", id: "x".repeat(300) }]) {
            assert.equal(parseOwnershipMessage(bad), null, JSON.stringify(bad));
        }
        assert.deepEqual(parseOwnershipMessage({ v: 1, t: "release", id: "a", tenure: "b" }), { t: "release", id: "a", tenure: "b" });
    });
});

rule(
    "one owner: a second context reads `held` at once, never queued, and never opens beside the owner",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        opened(await a.open(), "A");
        const second = await answered(b.open(), "B's open answers at once (no queueing)", 60);
        assert.deepEqual(second, { status: "held", holder: "owner" });
        assert.deepEqual(b.tp.calls, [], "B's worker was never asked to open");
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
    "unsupported: without Web Locks or BroadcastChannel nothing is opened",
    async (make) => {
        const clock = new ManualClock();
        const origin = new Origin(clock);
        const store = new StoreModel(origin, STORE);
        const ctx = origin.context("A");
        for (const [env, missing] of [
            [{ ...ctx.env, locks: null }, ["web-locks"]],
            [{ ...ctx.env, openChannel: null }, ["broadcast-channel"]],
            [{ ...ctx.env, locks: null, openChannel: null }, ["web-locks", "broadcast-channel"]],
        ] as const) {
            const tp = new TabPort(store, "A");
            const own = make(env);
            const r = await own.openOwned({ params: params(STORE, "A"), client: tp.port }).catch((e: unknown) => ({ status: `threw ${String(e)}` }));
            assert.deepEqual(r, { status: "unsupported", missing });
            assert.deepEqual(tp.calls, [], "nothing reached the worker");
            assert.deepEqual(own.support(), { supported: false, missing });
        }
        assert.deepEqual(ownershipSupport(ctx.env), { supported: true });
    },
    { "no feature detection": control((o) => set(o, "support", () => ({ supported: true }))) },
);

describe("the platform's part (the double's fidelity; Chrome checks the real one)", () => {
    test("close(): the store closed, then the lock released, then the worker stopped; another context opens after", async () => {
        const w = world(real);
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open(), "A");
        assert.deepEqual(await sa.close(), { ok: true, value: null });
        assert.equal(await sa.ended, "closed");
        assert.ok(a.tp.terminated, "A's worker stopped");
        assert.ok(at(w.store.log, "A:close") < at(w.store.log, "A:terminate"));
        opened(await b.open(), "B after A closed");
        assert.deepEqual(w.store.violations, []);
    });

    test("an owner context that dies (closed or crashed) frees the lock; another opens", async () => {
        const w = world(real);
        const a = w.tab("A");
        const b = w.tab("B");
        opened(await a.open(), "A");
        assert.equal((await b.open()).status, "held");
        a.ctx.kill();
        w.store.machines.delete("A"); // its worker died with it
        opened(await b.open(), "B after A died");
        assert.deepEqual(w.store.violations, []);
    });

    test("an open that fails releases the lock", async () => {
        const w = world(real);
        const a = w.tab("A");
        a.tp.failOpen = { code: "wrong-passphrase", message: "x" };
        const r = await a.open();
        assert.deepEqual(r, { status: "open-failed", error: { code: "wrong-passphrase", message: "x" } });
        assert.ok(a.tp.terminated);
        opened(await w.tab("B").open(), "B");
    });
});

rule(
    "a hand-over: the owner stops its calls, closes, and only then releases; the requester opens after",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open(), "A");
        a.tp.gates.close = gate();
        const taking = b.open({ takeOver: TAKE_OVER });
        await pump();
        // A is closing (its close held): its port already refuses, and B has not opened.
        assert.equal((await sa.port.flushRequests()).ok, false, "the old owner's port refuses during the hand-over");
        assert.ok(!a.tp.calls.includes("flushRequests"), "and the call never reached its worker");
        assert.ok(!w.store.machines.has("B"), "B has not opened while A closes");
        a.tp.gates.close.open();
        const r = await taking;
        const sb = opened(r, "B");
        assert.equal(r.status === "opened" && r.via, "hand-over");
        assert.equal(await sa.ended, "handed-over");
        assert.ok(a.tp.terminated, "A's worker stopped after the hand-over");
        assert.ok(at(w.store.log, "A:close") < at(w.store.log, "B:open full"), "A closed before B opened");
        const late = await sa.port.receiveSync(null as never);
        assert.equal(!late.ok && late.error.code, "not-open", "A's port refuses after");
        assert.equal((await sb.port.flushRequests()).ok, true, "B's port works");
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
        a.tp.gates.sync = gate();
        a.tp.gates.close = gate();
        const syncing = sa.port.receiveSync(null as never);
        await pump();
        const taking = b.open({ takeOver: TAKE_OVER });
        await pump();
        a.tp.gates.sync.open();
        const s = await syncing;
        assert.equal(!s.ok && s.error.code, "not-open", "the sync in flight answers not-open");
        a.tp.gates.close.open();
        const sb = opened(await taking, "B");
        assert.equal((await sb.port.receiveSync(null as never)).ok, true, "the next owner syncs");
        assert.deepEqual(
            w.store.writes.filter((x) => x.what === "sync").map((x) => x.ctx),
            ["B"],
            "only B's sync wrote",
        );
        assert.ok(at(w.store.log, "A:close") < at(w.store.log, "B:open full"));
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
    "a declined hand-over: the owner keeps the store, the requester reads `declined`",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open({ handOver: () => false }), "A");
        const r = await b.open({ takeOver: TAKE_OVER });
        assert.deepEqual(r, { status: "declined" });
        assert.equal((await sa.port.flushRequests()).ok, true, "A still works");
        assert.ok(!a.tp.terminated);
        assert.deepEqual(w.origin.holders(storeLockName(STORE)), [{ ctx: "A", mode: "exclusive" }]);
        assert.deepEqual(w.origin.pending(storeLockName(STORE)), [], "B left the queue");
        assert.deepEqual(w.store.violations, []);
    },
    { "the owner's answer ignored": control((o) => set(o, "handOverAgreed", () => true)) },
);

/** A owns; B's release request never reaches A (A answered who): B steals after the bound. A's steal notice is held until the test lets it go. */
async function stealSetup(make: Make) {
    const w = world(make);
    const a = w.tab("A");
    const b = w.tab("B");
    const sa = opened(await a.open(), "A");
    const lost: HoldLoss[] = [];
    void sa.ended.then((e) => lost.push(e as HoldLoss));
    w.origin.policy = (e) => (e.to === "A" && parseOwnershipMessage(e.data)?.t === "release" ? "drop" : "deliver");
    w.origin.stealNotice = () => "hold";
    return { w, a, b, sa, lost };
}

rule(
    "an owner that does not answer is stolen from: its loss fires, its worker stops, and the new owner opens only after",
    async (make) => {
        const { w, a, b, sa, lost } = await stealSetup(make);
        a.tp.gates.sync = gate();
        const syncing = sa.port.receiveSync(null as never);
        await pump();
        const taking = b.open({ takeOver: TAKE_OVER });
        await pump();
        await w.clock.advance(ANSWER); // no answer to the release request: steal
        await pump();
        assert.ok(!w.store.machines.has("B"), "B waits for A to say it stopped");
        assert.equal(w.origin.holdingNotices, 1);
        w.origin.releaseNotices(); // A hears of the steal
        await pump();
        const r = await taking;
        opened(r, "B");
        assert.equal(r.status === "opened" && r.via, "steal");
        assert.equal(r.status === "opened" && r.previousStopped, true);
        assert.deepEqual(lost, ["stolen"]);
        assert.ok(at(w.store.log, "A:terminate") < at(w.store.log, "B:open full"), "A's worker stopped before B opened");
        a.tp.gates.sync.open();
        const s = await syncing;
        assert.equal(!s.ok && s.error.code, "module-stopped", "A's sync in flight ended with its worker");
        await pump();
        assert.deepEqual(w.store.violations, [], "nothing of A's was written after the steal");
    },
    {
        "the crypto side not stopped on loss": control((o) => set(o, "stopOnLoss", () => undefined)),
        "no wait for the old owner to stop": control((o) => set(o, "awaitStoppedAfterSteal", () => false)),
    },
);

rule(
    "after a loss, the old context never reaches the store again: not by a call, not by recreate()'s new worker",
    async (make) => {
        const { w, a, b, sa } = await stealSetup(make);
        w.origin.stealNotice = () => "deliver";
        const taking = b.open({ takeOver: TAKE_OVER });
        await pump();
        await w.clock.advance(ANSWER);
        await pump();
        opened(await taking, "B");
        // The old tab's sync loop sees module-stopped and does what the README says: recreate().
        const again = await sa.port.recreate();
        assert.equal(!again.ok && again.error.code, "not-open", "recreate() refused");
        assert.equal(a.tp.spawned, 1, "no new worker");
        assert.equal((await sa.port.flushRequests()).ok, false);
        assert.deepEqual(w.store.violations, []);
    },
    { "the old port not refused": control((o) => set(o, "refuseAfterEnd", () => false)) },
);

rule(
    "a context being unloaded reports its loss and stops its crypto side before the lock goes",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const sa = opened(await a.open(), "A");
        a.ctx.unload();
        assert.equal(await sa.ended, "context-ending");
        assert.ok(a.tp.terminated, "A's worker stopped");
        opened(await w.tab("B").open(), "B");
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
        a.tp.gates.open = gate();
        const opening = a.open();
        await pump();
        assert.deepEqual(await w.tab("R3").read(), { status: "held", holder: "owner" }, "a reader during an owner's open");
        a.tp.gates.open.open();
        const sa = opened(await opening, "A");
        assert.deepEqual(await w.tab("R4").read(), { status: "held", holder: "owner" }, "a reader beside an open owner");
        // A destroy runs under the owner's lock: no reader either.
        a.tp.gates.destroy = gate();
        const destroying = sa.destroy();
        await pump();
        assert.deepEqual(await w.tab("R5").read(), { status: "held", holder: "owner" }, "a reader during a destroy");
        a.tp.gates.destroy.open();
        assert.deepEqual(await destroying, { ok: true, value: null });
        assert.deepEqual(w.store.violations, []);
    },
    { "the owner's lock shared": control((o) => set(o, "lockMode", (_role: HoldRole) => "shared")) },
);

rule(
    "readers do not hand over: an owner's \"Use here\" gives them the release bound, then steals, and they stop",
    async (make) => {
        const w = world(make);
        const r = w.tab("R");
        const a = w.tab("A");
        const sr = opened(await r.read(), "reader");
        const taking = a.open({ takeOver: TAKE_OVER });
        await pump();
        await w.clock.advance(ANSWER); // no owner answers
        await pump();
        assert.ok(!w.store.machines.has("A"), "readers get their time");
        await w.clock.advance(RELEASE);
        await pump();
        const res = await taking;
        opened(res, "A");
        assert.equal(res.status === "opened" && res.via, "steal");
        assert.equal(await sr.ended, "stolen");
        assert.ok(r.tp.terminated);
        assert.ok(at(w.store.log, "R:terminate") < at(w.store.log, "A:open full"));
        assert.deepEqual(w.store.violations, []);
    },
    { "the crypto side not stopped on loss": control((o) => set(o, "stopOnLoss", () => undefined)) },
);

rule(
    "two requesters racing for a hand-over: exactly one acquires, and nobody steals from it",
    async (make) => {
        // (1) both requests reach the owner while it closes (both accepted); (2) the second reaches it after it let go.
        for (const slowClose of [true, false]) {
            const w = world(make);
            const a = w.tab("A");
            const b = w.tab("B");
            const c = w.tab("C");
            opened(await a.open(), "A");
            if (slowClose) a.tp.gates.close = gate();
            const tb = b.open({ takeOver: TAKE_OVER });
            const tc = c.open({ takeOver: TAKE_OVER });
            await pump();
            await pump();
            if (slowClose) {
                const accepted = w.origin.posted.filter((e) => e.from === "A" && parseOwnershipMessage(e.data)?.t === "accepted");
                assert.equal(new Set(accepted.map((e) => e.to)).size, 2, "both requesters were accepted");
                a.tp.gates.close!.open();
                await pump();
            }
            const winner = w.store.machines.has("B") ? "B" : "C";
            assert.ok(w.store.machines.has(winner), "one of them opened");
            await w.clock.advance(ANSWER);
            await pump();
            await w.clock.advance(RELEASE); // the other's waits end
            await pump();
            const [rb, rc] = await Promise.all([tb, tc]);
            assert.deepEqual([rb.status, rc.status].sort(), ["held", "opened"], `slow close ${slowClose}: ${JSON.stringify([rb, rc])}`);
            const won = (rb.status === "opened" ? rb : rc) as Extract<OpenOwnedResult, { status: "opened" }>;
            assert.equal(won.via, "hand-over");
            await pump();
            assert.equal((await won.store.port.flushRequests()).ok, true, "the winner still owns");
            assert.deepEqual(w.origin.holders(storeLockName(STORE)).map((h) => h.ctx), [winner]);
            assert.deepEqual(w.store.violations, []);
        }
    },
    {
        "a steal after an accepted hand-over": control((o) => set(o, "stealAfterAccepted", () => true)),
        "no second ask before a steal": control((o) => set(o, "askAgainBeforeSteal", () => false)),
    },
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
            await pump();
            assert.equal(w.origin.holdingMessages, 1);
            b.ctx.kill();
            w.origin.release();
            await pump();
            assert.equal((await sa.port.flushRequests()).ok, true, "A still owns and works");
            assert.ok(!a.tp.calls.includes("close"), "A never closed");
        }
        // While the store closes: the owner opens it again and keeps the lock.
        {
            const w = world(make);
            const a = w.tab("A");
            const b = w.tab("B");
            const sa = opened(await a.open(), "A");
            a.tp.gates.close = gate();
            void b.open({ takeOver: TAKE_OVER });
            await pump();
            assert.ok(a.tp.calls.includes("close"), "A accepted and is closing");
            b.ctx.kill();
            a.tp.gates.close.open();
            await pump();
            assert.equal((await sa.port.flushRequests()).ok, true, "A opened again and works");
            assert.deepEqual(w.origin.holders(storeLockName(STORE)).map((h) => h.ctx), ["A"]);
            assert.deepEqual(w.store.violations, []);
        }
    },
    { "no check that the requester still waits": control((o) => set(o, "requesterWaiting", async () => true)) },
);

rule(
    "a stale request cannot release a later owner (it names the old owner's tenure), and a stale reply completes no request",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        const c = w.tab("C");
        opened(await a.open(), "A");
        // Every hand-over message is recorded; B takes over from A.
        const sb = opened(await b.open({ takeOver: TAKE_OVER }), "B");
        const oldRelease = w.origin.posted.find((e) => parseOwnershipMessage(e.data)?.t === "release")!.data;
        // C waits in the queue (its messages to B held), and the old release request is delivered to B again.
        w.origin.policy = (e) => (e.from === "C" ? "hold" : "deliver");
        const tc = c.open({ takeOver: TAKE_OVER });
        await pump();
        const replay = w.origin.context("X").env.openChannel!(handOverChannelName(STORE));
        replay.postMessage(oldRelease);
        // A stale answer to someone else's request: C must not read it as its own.
        replay.postMessage({ v: OWNERSHIP_PROTOCOL_VERSION, t: "declined", id: "A-999" });
        await pump();
        assert.equal((await sb.port.flushRequests()).ok, true, "B still owns");
        assert.ok(!b.tp.calls.includes("close"), "B never closed");
        w.origin.policy = () => "deliver";
        w.origin.release();
        await pump();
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
        // The owner asks for its own store: answered at once, and it keeps it.
        const self = await answered(a.own.takeOver(STORE, TAKE_OVER), "a takeover of a store this context holds", 60);
        assert.deepEqual(self, { status: "held", holder: "this-context" });
        assert.equal((await sa.port.flushRequests()).ok, true);
        // The owner closes while another context takes over: both finish.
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
    "destroy() while another context owns or reads the store is refused, and deletes nothing",
    async (make) => {
        const w = world(make);
        const a = w.tab("A");
        const b = w.tab("B");
        const sa = opened(await a.open(), "A");
        assert.deepEqual(await b.own.destroy(STORE, b.tp.port), { status: "held", holder: "owner" });
        assert.ok(w.store.exists, "the store is still there");
        assert.equal((await sa.port.flushRequests()).ok, true);
        // The owner's own destroy, then the lock is free: another context's destroy runs.
        assert.deepEqual(await sa.destroy(), { ok: true, value: null });
        assert.equal(await sa.ended, "destroyed");
        assert.ok(!w.store.exists);
        assert.deepEqual(await b.own.destroy(STORE, b.tp.port), { status: "destroyed" });
        assert.deepEqual(w.store.violations, []);
    },
    { "destroy without the lock": control((o) => set(o, "lockBeforeOpen", () => false)) },
);

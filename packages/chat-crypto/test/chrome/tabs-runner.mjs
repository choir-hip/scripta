// The owner lock across tabs, in headless Chrome: real Web Locks, real
// BroadcastChannel, real IndexedDB, the real binding in each tab's
// dedicated worker. run.mjs calls this after its own pages, on the same
// browser; each tab is tabs.html, driven step by step over the DevTools
// protocol, and every tab talks to the one homeserver in run.mjs (/hs/*).
//
// What it checks, in order, on Alice's store (Bob, in a tab of his own,
// sends her messages):
//   1. two tabs open through openOwned: one owns, the other reads `held`;
//   2. "Use here": the owner closes, then releases; the requester opens by
//      hand-over with the same identity, cross-signing and history; the old
//      owner's worker writes nothing after;
//   3. a hand-over while a sync is in flight (a request of it held): the
//      sync answers not-open; the next owner syncs from the same position
//      and reads what that sync carried;
//   4. a steal from an owner that does not answer, busy syncing: its loss
//      fires, its worker stops before the new owner opens, none of its
//      writes lands after, and its recreate() starts nothing;
//   5. the owner's tab closed, then 6. crashed: the lock is free, the next
//      tab opens the same store;
//   7. a decrypt-only reader: refused beside an owner; admitted when none
//      is open; an owner refused while it reads;
//   8. destroy from a tab that does not own the store: refused while
//      another owns it; the owner's own destroy deletes every database;
//   9. the control, on Carol's store: two tabs open it with no lock. Both
//      machines open (nothing across tabs refuses it), and both write the
//      store: the hazard the lock exists for. What the binding's generation
//      check then does is reported.

const ALICE = { user: "@alice:a.test", device: "ALICE1", store: "chat-crypto-tabs-alice", passphrase: "alice's tab passphrase" };
const BOB = { user: "@bob:b.test", device: "BOB1", store: "chat-crypto-tabs-bob", passphrase: "bob's tab passphrase" };
const CAROL = { user: "@carol:a.test", device: "CAROL1", store: "chat-crypto-tabs-carol", passphrase: "carol's tab passphrase" };
const MEMBERS = [ALICE.user, BOB.user];
// Bounds for "Use here", generous for a loaded machine (they are the owner's time to answer, not waits of the test).
const TAKE = { answerWithinMs: 3_000, releaseWithinMs: 30_000 };
const J = JSON.stringify;

export async function ownerLockTest({ cdp, origin }) {
    const passed = [];
    const log = [];
    const tabs = [];
    const check = (ok, what) => {
        if (!ok) throw new Error(`failed: ${what}`);
        passed.push(what);
    };
    const sessions = new Map();
    cdp.on((msg) => {
        const id = sessions.get(msg.sessionId);
        if (!id) return;
        if (msg.method === "Runtime.consoleAPICalled") log.push(`  [tab ${id} ${msg.params.type}] ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
        if (msg.method === "Runtime.exceptionThrown") log.push(`  [tab ${id} exception] ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
    });

    async function openTab(id) {
        const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
        const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
        sessions.set(sessionId, id);
        const send = (method, params) => cdp.send(method, params, sessionId);
        await send("Page.enable");
        await send("Runtime.enable");
        await send("Page.navigate", { url: `${origin}/chrome/tabs.html?id=${id}` });
        const call = async (expression) => {
            const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
            if (r.exceptionDetails) throw new Error(`tab ${id}: ${expression.slice(0, 80)}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
            return r.result.value;
        };
        // The page's module sets window.ready; wait for it on the page's own event (no timer of the test).
        await call("new Promise((r) => { const t = setInterval(() => { if (window.ready) { clearInterval(t); r(true); } }, 20); })");
        const t = { id, targetId, sessionId, send, call, tab: (step, ...args) => call(`tab.${step}(${args.map((a) => J(a)).join(", ")})`) };
        tabs.push(t);
        return t;
    }
    const when = async (t, what) => {
        const e = (await t.tab("events")).find((x) => x.what === what);
        if (!e) throw new Error(`tab ${t.id} never noted ${what}`);
        return e.at;
    };
    const writesOf = async (t, label) => (await t.tab("writes")).filter((w) => w.label === label);
    const catchUp = async (t, label) => {
        for (let i = 0; i < 2; i++) {
            const r = await t.tab("sync", label);
            if (!r.ok) throw new Error(`tab ${t.id}: sync ${label}: ${r.code}`);
        }
    };

    try {
        // 1. One owner.
        const bob = await openTab("bob");
        const a = await openTab("A");
        const b = await openTab("B");
        check((await bob.tab("openOwned", "bob", BOB)).status === "opened", "Bob's tab owns Bob's store");
        const first = await a.tab("openOwned", "A1", ALICE);
        check(first.status === "opened" && first.via === "free", "tab A owns Alice's store (openOwned: the lock, then the open)");
        for (const [t, label] of [
            [bob, "bob"],
            [a, "A1"],
        ]) {
            const s = await t.tab("setUp", label);
            check(s.cs === "ready" && s.room === "stored", `${label}: first login, cross-signing ready, the room's settings stored`);
        }
        await catchUp(bob, "bob");
        await catchUp(a, "A1");
        const m1 = await bob.tab("send", "bob", "before the hand-over", "$1", MEMBERS);
        await catchUp(a, "A1");
        check((await a.tab("read", "A1", m1)).body === "before the hand-over", "tab A reads Bob's message");
        check(J(await b.tab("openOwned", "B1", ALICE)) === J({ status: "held", holder: "owner" }), "tab B: `held` by an owner, at once; nothing opened");
        check(J(await b.tab("locks", ALICE)) === J({ held: ["exclusive"], pending: [] }), "the origin's lock manager shows one exclusive holder and nobody queued");

        // 2. "Use here".
        const handed = await b.tab("openOwned", "B1", ALICE, { takeOver: TAKE });
        check(handed.status === "opened" && handed.via === "hand-over", "\"Use here\" in tab B: opened by hand-over");
        check(J(handed.identityKeys) === J(first.identityKeys), "the new owner has the same identity keys, from the store");
        check(J(await b.tab("status", "B1")) === J({ crossSigning: "ready", room: "hybrid" }), "and the same cross-signing state and room settings");
        const again = await b.tab("read", "B1", m1);
        check(again.kind === "decrypted" && again.replayCheck === "same", "and the same history: Bob's message reads as the same event");
        check((await a.tab("ended", "A1")) === "handed-over", "tab A's hold ended as handed over");
        check(J(await a.tab("call", "A1", "flushRequests")) === J({ ok: false, code: "not-open" }), "tab A's port refuses every call after");
        const aClosed = await when(a, "A1:close-ok");
        const aGone = await when(a, "A1:terminate");
        const bOpen = await when(b, "B1:open-start");
        check(aClosed < bOpen && aGone < bOpen, "tab A closed its store and stopped its worker before tab B began to open");
        const aLate = (await writesOf(b, "A1")).filter((w) => w.at > aClosed);
        check(aLate.length === 0, `tab A's worker wrote nothing after its close (late writes: ${aLate.length})`);

        // 3. A hand-over while a sync is in flight.
        const m2 = await bob.tab("send", "bob", "in the sync handed over", "$2", MEMBERS);
        await b.tab("hold", ["keys-upload", "keys-query", "keys-claim"]);
        await b.tab("startSync", "B1", { lowCounts: true });
        await b.call(`new Promise((r) => { const t = setInterval(() => { if (tab.events().some((e) => e.what.startsWith("B1:request-held"))) { clearInterval(t); r(true); } }, 20); })`);
        const taken = await a.tab("openOwned", "A2", ALICE, { takeOver: TAKE, handOver: "never" });
        check(taken.status === "opened" && taken.via === "hand-over", "a hand-over while tab B's sync waits on a request: tab A opens");
        const inFlight = await b.tab("pending", "B1");
        check(!inFlight.ok && (inFlight.code === "not-open" || inFlight.code === "module-stopped"), `the sync in flight ended without an answer kept (${inFlight.code})`);
        await b.tab("releaseHeld");
        const resumed = await a.tab("sync", "A2");
        check(resumed.ok, "the next owner syncs from the same position");
        await catchUp(a, "A2");
        check((await a.tab("read", "A2", m2)).body === "in the sync handed over", "and reads the message whose key that sync carried");
        const bClosed = await when(b, "B1:close-ok");
        const bAfter = (await writesOf(a, "B1")).filter((w) => w.at > bClosed);
        check(bAfter.length === 0, `tab B's worker wrote nothing after its close (late writes: ${bAfter.length})`);

        // 4. A steal from an owner that does not answer (its hand-over answer never comes), busy syncing.
        const c = await openTab("C");
        await a.tab("startSyncLoop", "A2");
        const stolen = await c.tab("openOwned", "C1", ALICE, { takeOver: TAKE });
        check(stolen.status === "opened" && stolen.via === "steal" && stolen.previousStopped === true, "an owner that does not answer is stolen from; it says its worker stopped, then tab C opens");
        check((await a.tab("ended", "A2")) === "stolen", "tab A's hold reports the loss (stolen)");
        const loop = await a.tab("loop", "A2");
        check(loop.syncs >= 1 && (loop.ended === "module-stopped" || loop.ended === "not-open"), `tab A was syncing when it was stolen from (${loop.syncs} syncs), and its sync loop ended with its worker (${loop.ended})`);
        const aStopped = await when(a, "A2:terminate");
        const cOpen = await when(c, "C1:open-start");
        check(aStopped < cOpen, "tab A's worker was stopped before tab C began to open");
        const aWrites = await writesOf(c, "A2");
        const afterOpen = aWrites.filter((w) => w.at > cOpen);
        check(afterOpen.length === 0, `none of tab A's writes landed after tab C began to open (A's committed writes: ${aWrites.length}, after: ${afterOpen.length})`);
        check(J(await a.tab("call", "A2", "recreate")) === J({ ok: false, code: "not-open" }), "tab A's recreate() is refused: no new worker opens the store");
        const r1 = await c.tab("read", "C1", m1);
        const r2 = await c.tab("read", "C1", m2);
        check(r1.replayCheck === "same" && r2.replayCheck === "same", "tab C reads the history as the same events");

        // 5. The owner's tab closed.
        await cdp.send("Target.closeTarget", { targetId: c.targetId });
        const d = await openTab("D");
        await d.tab("waitFree", ALICE);
        const afterClose = await d.tab("openOwned", "D1", ALICE);
        check(afterClose.status === "opened" && J(afterClose.identityKeys) === J(first.identityKeys), "the owner's tab closed: the lock is freed, tab D opens the same store");

        // 6. The owner's tab crashed.
        const crashed = new Promise((resolve) => cdp.on((msg) => msg.sessionId === d.sessionId && msg.method === "Inspector.targetCrashed" && resolve()));
        await d.send("Inspector.enable");
        void d.send("Page.crash").catch(() => undefined);
        await crashed;
        const e = await openTab("E");
        await e.tab("waitFree", ALICE);
        const afterCrash = await e.tab("openOwned", "E1", ALICE);
        check(afterCrash.status === "opened" && J(afterCrash.identityKeys) === J(first.identityKeys), "the owner's tab crashed: the lock is freed, tab E opens the same store");
        check((await e.tab("read", "E1", m2)).replayCheck === "same", "and reads the history");

        // 7. A decrypt-only reader.
        const f = await openTab("F");
        check(J(await f.tab("openReader", "F1", ALICE)) === J({ status: "held", holder: "owner" }), "a reader beside an owner: `held`, nothing opened");
        check((await e.tab("close", "E1")).ok, "the owner closes (the store closed, then the lock released)");
        const reader = await f.tab("openReader", "F1", ALICE);
        check(reader.status === "opened" && reader.mode === "decrypt-only", "with no owner, the reader opens decrypt-only");
        check((await f.tab("read", "F1", m1)).replayCheck === "same", "and reads the history");
        check(J(await e.tab("openOwned", "E2", ALICE)) === J({ status: "held", holder: "readers" }), "an owner while a reader is open: `held` by readers");
        check(J(await f.tab("locks", ALICE)) === J({ held: ["shared"], pending: [] }), "the reader holds the lock shared");
        check((await f.tab("close", "F1")).ok, "the reader closes");

        // 8. destroy() from a tab that does not own the store.
        const owner = await e.tab("openOwned", "E3", ALICE);
        check(owner.status === "opened", "tab E owns the store again");
        check(J(await f.tab("destroyStore", "Fd", ALICE)) === J({ status: "held", holder: "owner" }), "destroy from another tab while one owns: refused (`held`), nothing deleted");
        check((await f.tab("databases", ALICE)).length === 3, "the store's three databases are all still there");
        check((await e.tab("destroyOwned", "E3")).ok, "the owner's own destroy");
        check((await e.tab("databases", ALICE)).length === 0, "deleted every database of the store");
        check((await e.tab("ended", "E3")) === "destroyed", "and ended its hold");

        // 9. The control: no lock.
        const x1 = await e.tab("openUnlocked", "X1", CAROL);
        const y1 = await f.tab("openUnlocked", "Y1", CAROL);
        check(x1.status === "opened" && y1.status === "opened", "the control: with no lock, two tabs each open a machine on Carol's store (nothing across tabs refuses it)");
        const [xs, ys] = await Promise.all([e.tab("sync", "X1", { lowCounts: true }), f.tab("sync", "Y1", { lowCounts: true })]);
        const [xs2, ys2] = await Promise.all([e.tab("sync", "X1", { lowCounts: true }), f.tab("sync", "Y1", { lowCounts: true })]);
        const cryptoDb = `${CAROL.store}::matrix-sdk-crypto`;
        const xw = (await writesOf(e, "X1")).filter((w) => w.db === cryptoDb).length;
        const yw = (await writesOf(e, "Y1")).filter((w) => w.db === cryptoDb).length;
        check(xw > 0 && yw > 0, `and both write the one crypto store (${xw} and ${yw} committed transactions): two writers, the hazard the lock prevents`);
        passed.push(`(observed, not a check) the generation check with two writers: syncs answered X ${J([xs, xs2].map((r) => r.ok || r.code))}, Y ${J([ys, ys2].map((r) => r.ok || r.code))}; a refused account write is redone inside the machine, so both may answer ok while each one's cached state is the other's to overwrite`);
        await e.tab("close", "X1");
        await f.tab("close", "Y1");
        check((await f.tab("destroyStore", "Yd", CAROL)).status === "destroyed", "Carol's store destroyed under the lock");
        check((await bob.tab("destroyOwned", "bob")).ok, "Bob's store destroyed");
        return { phase: "the owner lock across tabs: one owner, \"Use here\", a hand-over in a sync, a steal, a closed and a crashed tab, a reader, destroy, and the control with no lock", passed };
    } catch (e) {
        return { error: String(e?.stack ?? e), log };
    } finally {
        for (const t of tabs) await cdp.send("Target.closeTarget", { targetId: t.targetId }).catch(() => undefined);
    }
}

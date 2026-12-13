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
//   4. a steal from an owner that does not answer (its page busy), syncing
//      (from its first sync on): its worker stops by itself before the new owner's
//      machine is made, none of its writes lands after, and its
//      recreate() starts nothing;
//  4b. seat A's case, 5 runs each with the owner's main thread blocked
//      6 s and 20 s while an encrypt flood and a decrypt flood run in its
//      worker, and "Use here" from another tab with a 1 s answer bound: by
//      an observer that survives self.close() (synchronous XHR to the test
//      server), the old worker makes no transaction after its loss, commits
//      none, and posts no `ok`; it commits nothing after the new owner's
//      open began; and no `ok` of any kind reaches the old page after its
//      block began;
//  4c. a frozen tab (Page.setWebLifecycleState): the new owner does not
//      open beside its worker;
//  4d. a paused worker (the debugger): with its page responsive, the
//      hand-over terminates it past the close bound; with its page busy
//      too, the new owner answers `store-in-use`, and opens once the
//      worker runs again and stops by itself;
//  4e. on Dana's store: one hold per context; forged requests (no request
//      lock, a request lock but not queued, another tenure) reach neither
//      the owner's prompt nor its store; `busy` to a second requester while
//      the owner decides; `deciding` then yes, then no, then no decision
//      (the owner's bound), and an owner still deciding at the requester's
//      own cap (`held`, no steal); the close bound plus the margin; "Use
//      here" against a reader; sign-out (takeOverAndDestroy) declined, then
//      accepted, the owner told the reason; a tab navigated away ends
//      `context-ending`; a bare worker refuses a stored store; and the
//      page-side confirm refusing `ok` encrypts its worker DID post (a
//      worker served without its locks, so only the page refuses);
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
const DANA = { user: "@dana:a.test", device: "DANA1", store: "chat-crypto-tabs-dana", passphrase: "dana's tab passphrase" };
// The page-side confirm check's own user and store (Dana's store is deleted and made again above).
const ERIN = { user: "@erin:a.test", device: "ERIN1", store: "chat-crypto-tabs-erin", passphrase: "erin's tab passphrase" };
const MEMBERS = [ALICE.user, BOB.user];
// Bounds for "Use here", generous for a loaded machine (they are the owner's time to answer, not waits of the test).
const TAKE = { answerWithinMs: 3_000, releaseWithinMs: 30_000 };
// Seat A's bound: one second to answer.
const TAKE_1S = { answerWithinMs: 1_000, releaseWithinMs: 30_000 };
const J = JSON.stringify;

export async function ownerLockTest({ cdp, origin }) {
    const passed = [];
    const log = [];
    const tabs = [];
    const check = (ok, what) => {
        if (!ok) throw new Error(`failed: ${what}`);
        passed.push(what);
        // HYBRID_TABS_PROGRESS=1: each check as it passes, so a run that stops shows where.
        if (process.env.HYBRID_TABS_PROGRESS === "1") process.stderr.write(`  · ${new Date().toISOString().slice(11, 19)} ${what.slice(0, 160)}\n`);
    };
    const sessions = new Map();
    /** Workers attached under each tab's session: { sessionId, url }. */
    const workersOf = new Map();
    cdp.on((msg) => {
        const id = sessions.get(msg.sessionId);
        if (!id) return;
        if (msg.method === "Target.attachedToTarget" && msg.params.targetInfo.type === "worker") {
            const list = workersOf.get(msg.sessionId) ?? [];
            list.push({ sessionId: msg.params.sessionId, url: msg.params.targetInfo.url });
            workersOf.set(msg.sessionId, list);
        }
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
    const writesOf = async (t, label) => (await t.tab("writes")).filter((w) => w.label === label && w.kind === "commit");
    /** Answers by kind and outcome: { "encrypt:ok": n, "decrypt:not-open": m, ... }. */
    const tally = (results) => {
        const out = {};
        for (const x of results) {
            const k = `${x.kind}:${x.ok ? "ok" : x.code}`;
            out[k] = (out[k] ?? 0) + 1;
        }
        return out;
    };
    const announcedOf = async (t, label) => (await t.tab("writes")).filter((w) => w.label === label);
    /** The debugger session of the tab's worker labelled `label` (attached on the tab's own session). */
    const workerSession = async (t, label) => {
        await t.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
        const w = (workersOf.get(t.sessionId) ?? []).findLast((x) => x.url.includes(`live=${encodeURIComponent(label)}&`));
        if (!w) throw new Error(`no worker ${label} attached under tab ${t.id}`);
        return w.sessionId;
    };
    /**
     * What the old worker `old` did around a steal by `fresh` (both labels):
     * what it announced on the channel before its loss, and what it reported
     * to the test server by synchronous XHR from its loss on (which survives
     * self.close(): Chrome drops channel posts made after it). A loss, a
     * transaction, a commit or an `ok` result after the loss is in the
     * second, whatever the channel dropped.
     */
    const aroundSteal = async (t, old, fresh, freshOpenStart) => {
        const announced = await announcedOf(t, old);
        const observed = await t.tab("observed", old);
        const seen = new Set(announced.map((x) => `${x.kind}:${x.n ?? ""}`));
        const all = [...announced, ...observed.filter((x) => !seen.has(`${x.kind}:${x.n ?? ""}`))];
        const lost = observed.find((x) => x.kind === "lost") ?? all.find((x) => x.kind === "lost");
        const machine = (await announcedOf(t, fresh)).find((x) => x.kind === "machine-open");
        const created = all.filter((x) => x.kind === "tx");
        const done = new Set(all.filter((x) => x.kind === "commit" || x.kind === "abort").map((x) => x.n));
        return {
            lostAt: lost?.at ?? null,
            machineAt: machine?.at ?? null,
            lossReported: observed.filter((x) => x.kind === "lost").length,
            txAfterLoss: lost ? created.filter((x) => x.at > lost.at).length : null,
            commitsAfterLoss: lost ? all.filter((x) => x.kind === "commit" && x.at > lost.at).length : null,
            okPostedAfterLoss: observed.filter((x) => x.kind === "ok-after-loss").length,
            commitsAfterMachine: machine ? all.filter((x) => x.kind === "commit" && x.at > machine.at).length : null,
            commitsAfterOpenStart: all.filter((x) => x.kind === "commit" && x.at > freshOpenStart).length,
            inFlightAtLoss: lost ? created.filter((x) => x.at <= lost.at && !done.has(x.n)).length : null,
            failedAtLoss: lost?.failed ?? null,
            commits: all.filter((x) => x.kind === "commit").length,
        };
    };
    /**
     * The `ok` answers in `results` that passed a confirm taken after `after`
     * (the page's own queries: the first one begun after `after` to answer).
     * An `ok` confirmed by a query begun before the page blocked may still
     * reach the caller after the loss: that is the one-query window.
     */
    const confirmedAfter = async (t, results, after) => {
        const fresh = (await t.tab("queries")).filter((q) => q.start > after && q.end !== null).map((q) => q.end);
        const firstFresh = fresh.length > 0 ? Math.min(...fresh) : Infinity;
        return results.filter((x) => x.ok && x.at >= firstFresh).length;
    };
    /**
     * The `ok` encrypts and decrypts the page could rightly hand over after
     * `blockStart`: those that had arrived from the worker before the block
     * but were not yet handed over (their confirm still running). Every
     * other `ok` after the block would be one no confirm stopped.
     */
    const pendingAtBlock = async (t, label, results, blockStart) => {
        const arrived = (await t.tab("rawOks", label)).filter((at) => at <= blockStart).length;
        const handed = results.filter((x) => x.ok && x.at <= blockStart).length;
        return arrived - handed;
    };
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
        await b.tab("waitEvent", "B1:request-held");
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
        const since = (await a.tab("events")).length;
        await a.tab("startSyncLoop", "A2");
        await a.tab("waitEvent", "A2:sync-ok", since); // the loop is running: its first sync is done
        await a.tab("blockMain", 8_000, "s4"); // and its page stops answering
        await c.tab("waitAnnounced", "page-A", "block-start:s4");
        const stolen = await c.tab("openOwned", "C1", ALICE, { takeOver: TAKE });
        check(stolen.status === "opened" && stolen.via === "steal", `an owner that does not answer (its page busy, its sync loop running) is stolen from; tab C opens (${J(stolen)})`);
        check((await a.tab("ended", "A2")) === "stolen", "tab A's hold reports the loss (stolen)");
        const loop = await a.tab("loop", "A2");
        check(loop.syncs >= 1 && (loop.ended === "module-stopped" || loop.ended === "not-open"), `tab A was syncing when it was stolen from (${loop.syncs} syncs), and its sync loop ended (${loop.ended})`);
        const s4 = await aroundSteal(c, "A2", "C1", await when(c, "C1:open-start"));
        check(s4.lostAt !== null && s4.machineAt !== null && s4.lostAt < s4.machineAt, `tab A's worker lost the store (and stopped) before tab C's machine was made (${J(s4)})`);
        check(s4.txAfterLoss === 0 && s4.commitsAfterMachine === 0, `tab A's worker made no transaction after its loss and committed none after tab C's machine (${J(s4)})`);
        check(J(await a.tab("recreate", "A2")) === J({ ok: false, code: "not-open" }), "tab A's recreate() is refused: no new worker opens the store");
        check(J(await a.tab("call", "A2", "recreate")) === J({ ok: false, code: "invalid-argument" }), "and its port refuses recreate() outright (lifecycle calls go through the owned store)");
        const r1 = await c.tab("read", "C1", m1);
        const r2 = await c.tab("read", "C1", m2);
        check(r1.replayCheck === "same" && r2.replayCheck === "same", "tab C reads the history as the same events");
        const stores_ = { owner: { t: c, label: "C1" } };

        // 4b. Seat A's case: the owner's page busy, its worker alive and flooded; "Use here" with a 1 s bound.
        const seatA = [];
        for (const blockMs of [6_000, 20_000]) {
            for (let run = 1; run <= 5; run++) {
                const n = `${blockMs / 1000}s-${run}`;
                const prev = stores_.owner;
                check((await prev.t.tab("close", prev.label)).ok, `${n}: the previous owner closes`);
                const own = await a.tab("openOwned", `S${n}`, ALICE);
                check(own.status === "opened", `${n}: tab A owns the store`);
                // A flood the worker is still working through at the steal, and small enough to finish under a loaded machine.
                const events = await bob.tab("sendMany", "bob", 300, `flood-${n}`, MEMBERS);
                await a.tab("startFlood", `S${n}`, { encrypt: 3_000, decrypt: 3_000, events, members: MEMBERS });
                await a.tab("floodCount", `S${n}`, 20); // the worker is working through the queue
                await a.tab("blockMain", blockMs, n);
                await c.tab("waitAnnounced", "page-A", `block-start:${n}`);
                let label = `T${n}`;
                let taken = await c.tab("openOwned", label, ALICE, { takeOver: TAKE_1S });
                // The new open never runs beside a live writer: if tab A's worker has not stopped within tab C's
                // bound (a deep backlog of messages ahead of the steal's notice), tab C answers store-in-use; it
                // opens once that worker has announced its loss.
                const firstTry = taken.status === "opened" ? null : taken;
                if (firstTry) {
                    check(firstTry.status === "open-failed" && firstTry.error?.code === "store-in-use", `${n}: tab C either opens or answers store-in-use (${J(firstTry)})`);
                    check(!(await announcedOf(c, label)).some((x) => x.kind === "machine-open"), `${n}: no machine was made by the open that answered store-in-use`);
                    await c.tab("waitAnnounced", `S${n}`, "lost");
                    label = `T${n}b`;
                    taken = await c.tab("openOwned", label, ALICE, { takeOver: TAKE_1S });
                }
                check(taken.status === "opened", `${n}: tab C opened (${J(taken)})`);
                const tookAt = await when(c, `${label}:openOwned:opened`);
                const openStart = await when(c, `T${n}:open-start`); // the first attempt's open
                // Tab A's page is still blocked (unless the retry outlasted it): what follows is only what its worker did.
                const s = await aroundSteal(c, `S${n}`, label, openStart);
                const results = await a.tab("flood", `S${n}`); // answers once A's page runs again and its loops end
                const blockStart = await when(a, `block-start:${n}`);
                const blockEnd = await when(a, `block-end:${n}`);
                const afterBlock = results.filter((x) => x.at > blockStart);
                const okAfter = afterBlock.filter((x) => x.ok).length;
                const okAfterLoss = results.filter((x) => x.ok && x.at > s.lostAt).length;
                const okConfirmedAfterBlock = await confirmedAfter(a, results, blockStart);
                const pendingOk = await pendingAtBlock(a, `S${n}`, results, blockStart);
                const codes = tally(afterBlock);
                const ended = await a.tab("ended", `S${n}`);
                const read = await c.tab("read", label, m1);
                seatA.push({ n, via: firstTry ? `store-in-use, then ${taken.via}` : taken.via, lostMs: Math.round(s.lostAt - blockStart), machineMs: Math.round(s.machineAt - blockStart), openAnsweredMs: Math.round(tookAt - blockStart), blockedUntilMs: Math.round(blockEnd - blockStart), ...s, flood: results.length, pageBeforeBlock: tally(results.filter((x) => x.at <= blockStart)), pageAfterBlock: codes, okAfterBlock: okAfter, okAfterLoss, okConfirmedAfterBlock, pendingOkAtBlock: pendingOk, ended, readsAfter: read.replayCheck });
                check((firstTry || taken.via === "steal") && s.lostAt < blockEnd, `${n}: tab C took the store from tab A's blocked page${firstTry ? " (after store-in-use)" : " by steal"}, tab A's worker stopping by itself ${Math.round(s.lostAt - blockStart)} ms into the block (its page blocked until ${Math.round(blockEnd - blockStart)} ms); tab C's open answered at ${Math.round(tookAt - blockStart)} ms`);
                check(s.lostAt !== null && s.machineAt !== null && s.lostAt < s.machineAt, `${n}: tab A's worker lost the store before tab C's machine was made`);
                check(s.failedAtLoss > 0, `${n}: tab A's worker was busy at the steal: it answered ${s.failedAtLoss} calls in flight not-open at its loss`);
                check(s.lossReported === 1, `${n}: tab A's worker reported its loss to the test server (the observer that survives close())`);
                check(s.txAfterLoss === 0 && s.commitsAfterLoss === 0, `${n}: by the observer that survives close(), tab A's worker made no transaction (${s.txAfterLoss}) and committed none (${s.commitsAfterLoss}) after its loss`);
                check(s.okPostedAfterLoss === 0, `${n}: and posted no ok result of any kind after its loss (${s.okPostedAfterLoss})`);
                check(s.commitsAfterMachine === 0 && s.commitsAfterOpenStart === 0, `${n}: tab A's worker committed nothing after tab C's open began (${s.commitsAfterOpenStart}) or after its machine (${s.commitsAfterMachine})`);
                check(okAfter <= pendingOk, `${n}: every ok after the block began had arrived before it, its confirm already running (${okAfter} <= ${pendingOk}): none came from the worker after the block`);
                check(okConfirmedAfterBlock === 0, `${n}: no ok of any kind (ciphertext, plaintext) passed a confirm taken after the block began (${okConfirmedAfterBlock}); ${okAfterLoss} reached the page after the loss on a confirm begun before the block (the one-query window); what reached it: ${J(codes)}`);
                check(ended === "stolen", `${n}: tab A's hold ended as stolen`);
                check(read.replayCheck === "same", `${n}: tab C reads the history as the same events`);
                stores_.owner = { t: c, label };
            }
        }
        passed.push(`(measured) seat A's runs: ${J(seatA)}`);

        // 4c. A frozen tab: its page and its worker run nothing.
        {
            const prev = stores_.owner;
            check((await prev.t.tab("close", prev.label)).ok, "frozen: the previous owner closes");
            check((await a.tab("openOwned", "Z1", ALICE)).status === "opened", "frozen: tab A owns the store");
            await a.send("Page.setWebLifecycleState", { state: "frozen" });
            const r = await c.tab("openOwned", "Y1", ALICE, { takeOver: TAKE_1S, previous: 5_000 });
            const zAnn = await announcedOf(c, "Z1");
            const frozenWorkerHeard = zAnn.some((x) => x.kind === "lost");
            if (frozenWorkerHeard) {
                // The platform did not freeze the dedicated worker with its page: it stopped by itself.
                check(r.status === "opened" && r.via === "steal", `frozen page, live worker: the worker stopped by itself, tab C opened (${J(r)})`);
            } else {
                check(r.status === "open-failed" && r.error?.code === "store-in-use", `frozen tab: tab C does not open beside its worker; it answers store-in-use (${J(r)})`);
            }
            await a.send("Page.setWebLifecycleState", { state: "active" });
            check((await a.tab("ended", "Z1")) === "stolen", "frozen: once the tab runs again, its hold ends as stolen");
            await c.tab("waitAnnounced", "Z1", "lost");
            let label = "Y1";
            if (!frozenWorkerHeard) {
                const again = await c.tab("openOwned", "Y2", ALICE, { takeOver: TAKE_1S });
                check(again.status === "opened", "frozen: once its worker has stopped, tab C opens");
                label = "Y2";
            }
            const s = await aroundSteal(c, "Z1", label, await when(c, `${label}:open-start`));
            check(s.commitsAfterMachine === 0 && s.txAfterLoss === 0, `frozen: the old worker wrote nothing after the new machine (${J(s)})`);
            passed.push(`(observed) a frozen tab's dedicated worker ${frozenWorkerHeard ? "kept running (Chrome does not freeze it with the page)" : "was frozen with it"}`);
            stores_.owner = { t: c, label };
        }

        // 4d. A paused worker (the debugger), its page responsive: the hand-over's close bound terminates it.
        {
            const prev = stores_.owner;
            check((await prev.t.tab("close", prev.label)).ok, "paused: the previous owner closes");
            check((await a.tab("openOwned", "P1", ALICE, { closeWithinMs: 3_000 })).status === "opened", "paused: tab A owns the store (close bound 3 s)");
            const ws = await workerSession(a, "P1");
            await cdp.send("Debugger.enable", {}, ws);
            await cdp.send("Debugger.pause", {}, ws);
            const r = await c.tab("openOwned", "Q1", ALICE, { takeOver: TAKE_1S });
            check(r.status === "opened" && r.via === "hand-over", `paused worker, responsive page: handed over (${J(r)})`);
            const term = await when(a, "P1:terminate");
            const closeStart = await when(a, "P1:close-start");
            check(term - closeStart >= 2_900, `the page terminated its worker at the close bound (${Math.round(term - closeStart)} ms after the close began)`);
            check(term < (await when(c, "Q1:open-start")), "before tab C began to open");
            check((await a.tab("ended", "P1")) === "handed-over", "and its hold ended as handed over");
            stores_.owner = { t: c, label: "Q1" };
        }

        // 4d. A paused worker and a busy page: store-in-use, then open once the worker runs and stops by itself.
        {
            const prev = stores_.owner;
            check((await prev.t.tab("close", prev.label)).ok, "paused+busy: the previous owner closes");
            check((await a.tab("openOwned", "P2", ALICE)).status === "opened", "paused+busy: tab A owns the store");
            const ws = await workerSession(a, "P2");
            await cdp.send("Debugger.enable", {}, ws);
            await cdp.send("Debugger.pause", {}, ws);
            await a.tab("blockMain", 20_000, "paused");
            await c.tab("waitAnnounced", "page-A", "block-start:paused");
            const r = await c.tab("openOwned", "Q2", ALICE, { takeOver: TAKE_1S, previous: 5_000 });
            check(r.status === "open-failed" && r.error?.code === "store-in-use", `paused worker, busy page: tab C does not open beside it (${J(r)})`);
            check(!(await announcedOf(c, "Q2")).some((x) => x.kind === "machine-open"), "no machine was made in tab C");
            await cdp.send("Debugger.resume", {}, ws);
            await c.tab("waitAnnounced", "P2", "lost");
            const again = await c.tab("openOwned", "Q3", ALICE, { takeOver: TAKE_1S });
            check(again.status === "opened", `once the worker runs, it stops by itself; tab C opens (${J(again)}), tab A's page still blocked`);
            const s = await aroundSteal(c, "P2", "Q3", await when(c, "Q3:open-start"));
            check(s.txAfterLoss === 0 && s.commitsAfterMachine === 0, `the old worker wrote nothing after (${J(s)})`);
            check((await a.tab("ended", "P2")) === "stolen", "tab A's hold ends as stolen once its page runs");
            check((await c.tab("read", "Q3", m1)).replayCheck === "same", "tab C reads the history");
            stores_.owner = { t: c, label: "Q3" };
        }
        // 4e. The hand-over's other answers and rules, on Dana's store (tabs A, B and C; Alice's store stays with tab C).
        {
            const V = 3; // the ownership protocol version, as a forger would write it
            const SHORT = { answerWithinMs: 1_000, releaseWithinMs: 3_000 };
            const elapsed = async (t, label) => (await when(t, `${label}:openOwned:opened`)) - (await when(t, `${label}:openOwned-start`));
            const closeOn = async (t, label, what) => check((await t.tab("close", label)).ok, `Dana: ${what} closes`);
            await b.tab("watchChannel", DANA);
            const channel = async () => (await b.tab("channelLog")).map((x) => x.data);

            // One hold per context.
            check((await a.tab("openOwned", "N1", DANA, { handOver: { answer: false, afterMs: 0 } })).status === "opened", "Dana: tab A owns Dana's store");
            check(J(await a.tab("openOwned", "N1b", DANA)) === J({ status: "held", holder: "this-context" }), "one hold per context: a second openOwned in the same tab answers `held` by this context");

            // Forged requests: no request lock; a request lock but not waiting in the queue; another tenure.
            const tenure = await c.tab("tenureOf", DANA);
            await c.tab("forge", DANA, { v: V, t: "release", id: "forged1", tenure, reason: "use-here" });
            await c.tab("holdRequestLock", DANA, "forged2");
            await c.tab("forge", DANA, { v: V, t: "release", id: "forged2", tenure, reason: "sign-out" });
            await c.tab("forge", DANA, { v: V, t: "release", id: "forged3", tenure: "another-tenure", reason: "use-here" });
            // A genuine request after them (answered `busy` while a forged one is still being checked: asked again).
            let genuine = await b.tab("openOwned", "Bg", DANA, { takeOver: SHORT });
            for (let i = 0; i < 3 && genuine.status === "held"; i++) genuine = await b.tab("openOwned", "Bg", DANA, { takeOver: SHORT });
            check(genuine.status === "declined", `a genuine request after the forged ones reaches the owner, which declines (${J(genuine)})`);
            const forgedAnswers = (await channel()).filter((m) => /^forged/.test(m.id ?? "") && m.t !== "release");
            check(forgedAnswers.length === 0, `forged requests (no request lock, a request lock but not queued, another tenure) got no answer at all: no \`deciding\`, no \`accepted\` (${J(forgedAnswers)})`);
            const prompted = (await a.tab("prompts")).filter((x) => x.label === "N1");
            check(prompted.length === 1 && prompted[0].reason === "use-here", `the owner's prompt ran only for the genuine request (${J(prompted)})`);
            check((await a.tab("status_", "N1")) === "owned" && J(await a.tab("call", "N1", "flushRequests")) === J({ ok: true }), "tab A still owns and works: nothing closed for a forged request");
            check(!(await a.tab("events")).some((e) => e.what === "N1:close-start"), "tab A's store was never closed");
            await closeOn(a, "N1", "tab A");

            // `busy`, and `deciding` then yes: tab B asks; while tab A decides, tab C is told `busy` at once.
            check((await a.tab("openOwned", "N2", DANA, { handOver: { answer: true, afterMs: 15_000 } })).status === "opened", "busy: tab A owns (it decides in 15 s)");
            const logAt = (await b.tab("channelLog")).length;
            const asking = b.tab("openOwned", "Bn2", DANA, { takeOver: TAKE });
            await b.tab("waitChannel", "deciding", null, logAt);
            const busyAt = Date.now();
            const second = await c.tab("openOwned", "Cn2", DANA, { takeOver: SHORT });
            check(J(second) === J({ status: "held", holder: "owner", while: "busy" }) && (await channel()).slice(logAt).some((m) => m.t === "busy"), `a second requester while the owner decides is told \`busy\`: \`held\` (${J(second)})`);
            check(Date.now() - busyAt < SHORT.answerWithinMs + 2_000, "and at once, not after a bound");
            const yes = await asking;
            check(yes.status === "opened" && yes.via === "hand-over", `\`deciding\`, then yes: tab B opens by hand-over (${J(yes)})`);
            check((await elapsed(b, "Bn2")) >= 14_900, "after the owner's decision (15 s), not at the requester's answer bound");
            check((await a.tab("ended", "N2")) === "handed-over", "tab A's hold ended handed over");
            await closeOn(b, "Bn2", "tab B");

            // `deciding`, then no.
            check((await a.tab("openOwned", "N3", DANA, { handOver: { answer: false, afterMs: 2_000 } })).status === "opened", "no: tab A owns (it declines in 2 s)");
            const no = await b.tab("openOwned", "Bn3", DANA, { takeOver: SHORT });
            check(J(no) === J({ status: "declined" }), `\`deciding\`, then no: \`declined\` (${J(no)})`);
            check((await a.tab("status_", "N3")) === "owned", "tab A keeps the store");
            await closeOn(a, "N3", "tab A");

            // No decision within the owner's own bound: a no.
            check((await a.tab("openOwned", "N4", DANA, { handOver: { answer: null }, decideWithinMs: 3_000 })).status === "opened", "no decision: tab A owns (its bound 3 s)");
            const t4 = Date.now();
            check(J(await b.tab("openOwned", "Bn4", DANA, { takeOver: SHORT })) === J({ status: "declined" }), "no decision within the owner's bound (3 s): `declined`");
            check(Date.now() - t4 >= 2_900, "at the owner's bound");
            await closeOn(a, "N4", "tab A");

            // An owner still deciding at the requester's own cap: `held`, never a steal.
            check((await a.tab("openOwned", "N5", DANA, { handOver: { answer: null }, decideWithinMs: 60_000 })).status === "opened", "cap: tab A owns (its bound 60 s)");
            const t5 = Date.now();
            const capped = await b.tab("openOwned", "Bn5", DANA, { takeOver: { ...SHORT, decideWithinMs: 2_000 } });
            check(J(capped) === J({ status: "held", holder: "owner", while: "deciding" }), `an owner still deciding at the requester's cap (2 s): \`held\`, not a steal (${J(capped)})`);
            check(Date.now() - t5 < 30_000, "at the requester's cap, not the owner's 60 s");
            check((await a.tab("status_", "N5")) === "owned" && J(await a.tab("call", "N5", "flushRequests")) === J({ ok: true }), "tab A still owns and works");
            await closeOn(a, "N5", "tab A");

            // The close bound plus the margin: tab A's worker paused, its close bound 3 s; the requester's own bound 3 s.
            check((await a.tab("openOwned", "N6", DANA, { closeWithinMs: 3_000 })).status === "opened", "margin: tab A owns (close bound 3 s)");
            const ws6 = await workerSession(a, "N6");
            await cdp.send("Debugger.enable", {}, ws6);
            await cdp.send("Debugger.pause", {}, ws6);
            const margin = await b.tab("openOwned", "Bn6", DANA, { takeOver: SHORT });
            check(margin.status === "opened" && margin.via === "hand-over", `the requester waits the owner's close bound plus the margin, past its own 3 s: handed over (${J(margin)})`);
            const accepted6 = (await b.tab("channelLog")).filter((x) => x.data.t === "accepted").at(-1);
            check(accepted6 && (await when(b, "Bn6:openOwned:opened")) - accepted6.at >= 2_900, "the lock came at the owner's close bound, after the requester's own release bound");
            check((await a.tab("ended", "N6")) === "handed-over", "tab A's hold ended handed over (its worker terminated at its bound)");
            await closeOn(b, "Bn6", "tab B");

            // "Use here" against a reader: the readers' wait, then a steal; the reader's worker stops by itself.
            check((await a.tab("openReader", "R1", DANA)).status === "opened", "readers: tab A reads Dana's store");
            // Its page busy, so only its worker can stop itself (a responsive page would terminate it first).
            await a.tab("blockMain", 8_000, "reader");
            await b.tab("waitAnnounced", "page-A", "block-start:reader");
            const overReader = await b.tab("openOwned", "Bn7", DANA, { takeOver: { answerWithinMs: 1_000, releaseWithinMs: 2_000 } });
            check(overReader.status === "opened" && overReader.via === "steal", `"Use here" against a reader: after the readers' wait, a steal (${J(overReader)})`);
            check((await a.tab("ended", "R1")) === "stolen", "the reader's hold ends stolen");
            await b.tab("waitAnnounced", "R1", "lost");
            check((await b.tab("observed", "R1")).filter((x) => x.afterLoss && x.kind !== "lost").length === 0, "the reader's worker stopped by itself and did nothing after its loss");
            await closeOn(b, "Bn7", "tab B");

            // Sign-out from a tab that does not own the store: declined, then accepted; the owner is told why.
            check((await a.tab("openOwned", "N8", DANA, { handOver: "no" })).status === "opened", "sign-out: tab A owns (it declines)");
            check(J(await b.tab("takeOverAndDestroy", "Bx8", DANA, TAKE)) === J({ status: "declined" }), "takeOverAndDestroy against a declining owner: `declined`");
            check((await b.tab("databases", DANA)).length === 3, "nothing deleted");
            check((await a.tab("prompts")).filter((x) => x.label === "N8").at(-1)?.reason === "sign-out", "the owner was told the request is a sign-out");
            await closeOn(a, "N8", "tab A");
            check((await a.tab("openOwned", "N9", DANA)).status === "opened", "sign-out: tab A owns (it hands over)");
            check(J(await b.tab("takeOverAndDestroy", "Bx9", DANA, TAKE)) === J({ status: "destroyed" }), "takeOverAndDestroy against an owner that hands over: `destroyed`");
            check((await a.tab("ended", "N9")) === "handed-over", "tab A's hold ended handed over");
            check((await b.tab("databases", DANA)).length === 0, "every database of the store deleted");

            // A tab navigated away: its hold ends `context-ending`, and the lock is free.
            const g = await openTab("G");
            check((await g.tab("openOwned", "G1", DANA)).status === "opened", "context-ending: tab G owns Dana's (new) store");
            const goneAt = c.tab("waitAnnounced", "page-G", "ended:G1:context-ending");
            await g.send("Page.navigate", { url: "about:blank" });
            check((await goneAt).kind === "ended:G1:context-ending", "tab G navigated away: its hold ended `context-ending`");
            await c.tab("waitFree", DANA);
            check((await c.tab("openOwned", "Cg", DANA)).status === "opened", "the lock is free: tab C opens the store");
            await closeOn(c, "Cg", "tab C");

            // A bare worker (neither withStoreLocks nor the opt-out) refuses a stored store.
            check(J(await c.tab("openBare", "bare1", DANA)) === J({ stored: "store-unavailable", memory: "ok" }), "a worker served without withStoreLocks or the opt-out: a stored store answers `store-unavailable`; a memory store opens");

            // The page-side confirm: tab A's worker has NO locks, so it keeps answering ok after the steal; the page must refuse them.
            check((await a.tab("openOwned", "U1", ERIN, { workerLocks: false })).status === "opened", "confirm: tab A owns, its worker served without locks");
            const su = await a.tab("setUp", "U1");
            check(su.cs === "ready", "confirm: tab A set up");
            await catchUp(a, "U1");
            await a.tab("startFlood", "U1", { encrypt: 1_500, decrypt: 0, members: [ERIN.user] });
            await a.tab("floodCount", "U1", 20);
            await a.tab("blockMain", 6_000, "confirm");
            await c.tab("waitAnnounced", "page-A", "block-start:confirm");
            const stealU = await c.tab("openOwned", "Cu", ERIN, { takeOver: TAKE_1S });
            check(stealU.status === "opened" && stealU.via === "steal", `confirm: tab C steals from the blocked page (${J(stealU)})`);
            const stealAt = await when(c, "Cu:openOwned:opened");
            check((await c.tab("close", "Cu")).ok, "confirm: tab C closes at once (two machines are the hazard here)");
            const resultsU = await a.tab("flood", "U1");
            const workerOk = (await announcedOf(c, "U1")).filter((x) => x.kind === "result-ok" && x.method === "encryptRoomEvent");
            const workerOkAfter = workerOk.filter((x) => x.at > stealAt).length;
            const blockU = await when(a, "block-start:confirm");
            const pageOkAfter = resultsU.filter((x) => x.ok && x.at > blockU).length;
            const pendingU = await pendingAtBlock(a, "U1", resultsU, blockU);
            const confirmedU = await confirmedAfter(a, resultsU, blockU);
            const refused = resultsU.filter((x) => x.kind === "encrypt" && !x.ok && x.code === "not-open").length;
            passed.push(`(measured) the page-side confirm: the lockless worker posted ${workerOk.length} ok encrypts (${workerOkAfter} after the steal); the page got ${J(tally(resultsU.filter((x) => x.at > stealAt)))} after it`);
            check(workerOkAfter > 0, `the worker did post ok encrypts after the steal (${workerOkAfter}): a refusal can be seen`);
            check(pageOkAfter <= pendingU && confirmedU === 0 && refused > 0, `the page refused them: ${refused} encrypts the worker answered ok came back not-open; the oks after the block (${pageOkAfter}) had all arrived before it (${pendingU}), none passed a confirm taken after it (${confirmedU})`);
            check((await a.tab("ended", "U1")) === "stolen", "confirm: tab A's hold ended stolen");
            check(J(await c.tab("destroyStore", "Cd", ERIN)) === J({ status: "destroyed" }), "the confirm check's store destroyed under the lock");
            check(J(await c.tab("destroyStore", "Cd2", DANA)) === J({ status: "destroyed" }), "Dana's store destroyed under the lock");
        }
        check((await stores_.owner.t.tab("close", stores_.owner.label)).ok, "the last owner closes");
        // Tab C owned the store last; step 5 closes a tab that owns it.
        check((await c.tab("openOwned", "C9", ALICE)).status === "opened", "tab C owns the store again");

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
        return { phase: "the owner lock across tabs: one owner, \"Use here\", a hand-over in a sync, a steal, seat A's busy page ×10, a frozen tab, a paused worker, a closed and a crashed tab, a reader, destroy, and the control with no lock", passed };
    } catch (e) {
        return { error: String(e?.stack ?? e), log };
    } finally {
        for (const t of tabs) await cdp.send("Target.closeTarget", { targetId: t.targetId }).catch(() => undefined);
    }
}

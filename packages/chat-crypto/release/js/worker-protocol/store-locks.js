// The worker's own hold on its store: where the writes happen, ownership is
// enforced (README, "The owner lock", "Inside the worker"). The page's owner
// lock decides WHO owns a store; a page whose main thread is busy cannot
// stop its worker, so the worker holds two locks of its own, taken around
// the port it serves:
//
//   chat-crypto-store-writer:<store>  taken before the machine is made,
//       exclusive for a full open (by steal: the page that asks holds the
//       owner lock, so any other holder is a stale worker), shared for a
//       decrypt-only one (waited for, never stolen). Losing it (stolen) is
//       how a stale worker learns, within milliseconds, even while its page
//       is blocked: every call is refused from then on, every call in
//       flight answers `not-open`, and the worker stops its realm
//       (`self.close()`): no task of it runs again, so the machine makes no
//       further write.
//   chat-crypto-store-alive:<store>   taken after the writer lock, in the
//       same mode, and never stolen and never let go on a loss: it goes
//       only when the worker's realm is gone (or after a clean close). A new
//       worker waits for it before it makes its machine, so the platform,
//       not a timer, orders "the old worker stopped" before "the new one
//       opens". A worker that cannot stop (hung in a long call, frozen with
//       its tab) keeps it: the new open waits up to `previousWriterWithinMs`
//       and then answers `store-in-use`, never opening beside a live writer.
//
// The driver itself takes no lock: it also runs in Node and in native
// shells. This wraps the port a worker serves:
//
//     serveCryptoPort(self, (transport) => withStoreLocks(new WasmCrypto({ binding, transport })));
import { err, PORT_METHODS } from "../port.js";
import { bound, requestLock } from "../ownership.js";
export function storeWriterLockName(storeName) {
    return `chat-crypto-store-writer:${storeName}`;
}
export function storeAliveLockName(storeName) {
    return `chat-crypto-store-alive:${storeName}`;
}
const LOST = { code: "not-open", message: "this worker lost the store to another context: nothing of this call was kept" };
const BUSY = { code: "store-in-use", message: "the store's previous worker has not stopped (another tab's worker is still running on it)" };
const NO_LOCKS = { code: "store-unavailable", message: "Web Locks are missing in this worker: a stored store is not opened without its lock" };
const OTHER_STORE = { code: "already-open", message: "this worker has another store open: close it before deleting a different one" };
/** The ports `withStoreLocks` made: `serveCryptoPort` serves a stored store in a worker only through one of these. */
const LOCKED_PORTS = new WeakSet();
/** @internal Whether `port` came from `withStoreLocks`. */
export function hasStoreLocks(port) {
    return typeof port === "object" && port !== null && LOCKED_PORTS.has(port);
}
const g = globalThis;
/**
 * The worker side's rules. `withStoreLocks` makes one; each rule is a
 * method a test can take out in a subclass.
 */
export class WorkerStoreLocks {
    inner;
    locks;
    clock;
    waitMs;
    stopRealm;
    onLost;
    held = null;
    lostStore = false;
    /** Calls running in the inner port, answered `not-open` at once on a loss. */
    inFlight = new Set();
    port;
    constructor(inner, options = {}) {
        this.inner = inner;
        const locks = options.env ? options.env.locks : (g.navigator?.locks ?? null);
        this.locks = locks && typeof locks.request === "function" ? locks : null;
        this.clock = options.env?.clock ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) };
        this.waitMs = bound("previousWriterWithinMs", options.previousWriterWithinMs ?? 10_000);
        this.onLost = options.onLost;
        this.stopRealm = options.stop ?? (g.WorkerGlobalScope !== undefined && typeof g.close === "function" ? () => g.close() : null);
        const port = {};
        for (const method of PORT_METHODS)
            port[method] = (...args) => this.call(method, args);
        this.port = port;
        LOCKED_PORTS.add(this.port);
    }
    /** True once this worker lost its store: it never serves another call. */
    get lost() {
        return this.lostStore;
    }
    // ------------------------------------------------------------ the rules
    /** A full open takes the writer lock by steal: the page that asks holds the owner lock, so any other holder is stale. */
    writerOptions(mode) {
        return mode === "full" ? { mode: "exclusive", steal: true } : { mode: "shared", steal: false };
    }
    /** The machine is made only once the previous worker's alive lock is free (it is gone). */
    waitForPreviousWorker() {
        return true;
    }
    /** On a loss, every call in flight answers `not-open` at once (no `ok` after the loss is posted). */
    failInFlight() {
        return true;
    }
    /** A worker that has one store open deletes another only after closing it (never without that store's locks). */
    refuseOtherStoreDestroy() {
        return true;
    }
    /** On a loss, the realm stops: no task of it runs again. */
    stopOnLoss() {
        if (this.stopRealm) {
            this.stopRealm();
            return;
        }
        // Not in a worker (a test, a native shell): close the store, then let the locks go.
        const held = this.held;
        void Promise.resolve(this.inner.close()).finally(() => {
            held?.writer.letGo();
            held?.alive.letGo();
        });
    }
    // ------------------------------------------------------------ the port
    async call(method, args) {
        if (this.lostStore)
            return err(LOST);
        switch (method) {
            case "open":
                return this.open(args[0]);
            case "close":
                return this.close();
            case "destroy":
                return this.destroy(args[0]);
            default:
                return this.run(() => this.inner[method].apply(this.inner, args));
        }
    }
    /** Runs an inner call; a loss meanwhile answers it `not-open` at once, and its own answer is dropped. */
    run(fn) {
        return new Promise((resolve) => {
            let done = false;
            const fail = (r) => {
                if (done)
                    return;
                done = true;
                resolve(r);
            };
            this.inFlight.add(fail);
            Promise.resolve()
                .then(fn)
                .then((r) => r, () => err({ code: "internal", message: "an unexpected failure" }))
                .then((r) => {
                this.inFlight.delete(fail);
                // Failed at a loss already: this answer is dropped.
                if (done)
                    return;
                done = true;
                resolve(r);
            });
        });
    }
    onLoss() {
        if (this.lostStore)
            return;
        this.lostStore = true;
        let failed = 0;
        if (this.failInFlight()) {
            failed = this.inFlight.size;
            for (const fail of [...this.inFlight])
                fail(err(LOST));
            this.inFlight.clear();
        }
        try {
            this.onLost?.({ failed });
        }
        catch {
            // A probe's failure never keeps the realm running.
        }
        this.stopOnLoss();
    }
    /** Takes the store's two locks for `mode`, or answers why not. */
    async take(name, mode) {
        const locks = this.locks;
        if (!locks)
            return NO_LOCKS;
        const w = this.writerOptions(mode);
        const abortWriter = new AbortController();
        const writerTimer = w.steal ? null : this.clock.setTimeout(() => abortWriter.abort(), this.waitMs);
        const writer = requestLock(locks, storeWriterLockName(name), w.steal ? { mode: w.mode, steal: true } : { mode: w.mode, signal: abortWriter.signal });
        const gotWriter = await writer.granted;
        if (writerTimer !== null)
            this.clock.clearTimeout(writerTimer);
        if (!gotWriter)
            return BUSY;
        // Stolen while waiting for the old worker: this open gives way to the newer one at once.
        let stolenEarly = false;
        const abortAlive = new AbortController();
        void writer.outcome.then((o) => {
            if (o !== "stolen" && o !== "failed")
                return;
            stolenEarly = true;
            abortAlive.abort();
            if (this.held?.writer === writer)
                this.onLoss();
        });
        const aliveTimer = this.clock.setTimeout(() => abortAlive.abort(), this.waitMs);
        const alive = this.waitForPreviousWorker()
            ? requestLock(locks, storeAliveLockName(name), { mode: w.mode, signal: abortAlive.signal })
            : { granted: Promise.resolve(true), outcome: new Promise(() => undefined), letGo: () => undefined };
        const gotAlive = await alive.granted;
        this.clock.clearTimeout(aliveTimer);
        if (!gotAlive || stolenEarly) {
            alive.letGo();
            writer.letGo();
            return stolenEarly ? LOST : BUSY;
        }
        return { name, writer, alive };
    }
    async open(params) {
        if (this.held)
            return err({ code: "already-open", message: "this instance already has a store open" });
        const name = params?.storeName;
        if (typeof name !== "string" || name === "")
            return this.run(() => this.inner.open(params));
        const taken = await this.take(name, params.mode === "decrypt-only" ? "decrypt-only" : "full");
        if (!("writer" in taken))
            return err(taken);
        this.held = taken;
        const r = await this.run(() => this.inner.open(params));
        if (!r.ok && !this.lostStore)
            this.letGo();
        return r;
    }
    letGo() {
        const held = this.held;
        this.held = null;
        held?.writer.letGo();
        held?.alive.letGo();
    }
    async close() {
        const r = await this.run(() => this.inner.close());
        if (!this.lostStore && (r.ok || r.error.code === "not-open"))
            this.letGo();
        return r;
    }
    async destroy(storeName) {
        if (this.held && this.held.name === storeName) {
            const r = await this.run(() => this.inner.destroy(storeName));
            if (!this.lostStore)
                this.letGo();
            return r;
        }
        if (this.held)
            return this.refuseOtherStoreDestroy() ? err(OTHER_STORE) : this.run(() => this.inner.destroy(storeName));
        if (typeof storeName !== "string" || storeName === "")
            return this.run(() => this.inner.destroy(storeName));
        // A store this worker does not have: deleted under its locks, so never beside a live writer.
        const taken = await this.take(storeName, "full");
        if (!("writer" in taken))
            return err(taken);
        this.held = taken;
        const r = await this.run(() => this.inner.destroy(storeName));
        if (!this.lostStore)
            this.letGo();
        return r;
    }
}
/** The port a worker serves, holding its store's writer and alive locks (above). */
export function withStoreLocks(port, options = {}) {
    return new WorkerStoreLocks(port, options).port;
}

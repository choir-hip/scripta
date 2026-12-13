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

import { err, PORT_METHODS, type CryptoError, type CryptoPort, type OpenParams, type PortMethod, type Result } from "../port.ts";
import { bound, requestLock, type Grant, type LockManagerLike, type OwnershipClock } from "../ownership.ts";

export function storeWriterLockName(storeName: string): string {
    return `chat-crypto-store-writer:${storeName}`;
}

export function storeAliveLockName(storeName: string): string {
    return `chat-crypto-store-alive:${storeName}`;
}

export interface StoreLocksOptions {
    /** The worker's Web Locks and timers (default: the realm's own). */
    readonly env?: { readonly locks: LockManagerLike | null; readonly clock: OwnershipClock };
    /** How long an open waits for the store's previous worker to be gone. Default 10 s; past it, `store-in-use`. MIN_BOUND_MS to MAX_BOUND_MS (a RangeError otherwise). */
    readonly previousWriterWithinMs?: number;
    /** Stops this realm once the store is lost. Default: `self.close()` in a worker; elsewhere the port is closed and the locks let go. */
    readonly stop?: () => void;
    /** Told synchronously at the loss, after the calls in flight are answered `not-open` (`failed`, how many) and before the realm stops: a log line, a test's probe. */
    readonly onLost?: (loss: { readonly failed: number }) => void;
}

const LOST: CryptoError = { code: "not-open", message: "this worker lost the store to another context: nothing of this call was kept" };
const BUSY: CryptoError = { code: "store-in-use", message: "the store's previous worker has not stopped (another tab's worker is still running on it)" };
const NO_LOCKS: CryptoError = { code: "store-unavailable", message: "Web Locks are missing in this worker: a stored store is not opened without its lock" };
const OTHER_STORE: CryptoError = { code: "already-open", message: "this worker has another store open: close it before deleting a different one" };

/** The ports `withStoreLocks` made: `serveCryptoPort` serves a stored store in a worker only through one of these. */
const LOCKED_PORTS = new WeakSet<object>();

/** @internal Whether `port` came from `withStoreLocks`. */
export function hasStoreLocks(port: unknown): boolean {
    return typeof port === "object" && port !== null && LOCKED_PORTS.has(port);
}

interface Held {
    readonly name: string;
    readonly writer: Grant;
    readonly alive: Grant;
}

const g = globalThis as unknown as { navigator?: { locks?: LockManagerLike }; close?: () => void; WorkerGlobalScope?: unknown };

/**
 * The worker side's rules. `withStoreLocks` makes one; each rule is a
 * method a test can take out in a subclass.
 */
export class WorkerStoreLocks {
    private readonly inner: CryptoPort;
    private readonly locks: LockManagerLike | null;
    private readonly clock: OwnershipClock;
    private readonly waitMs: number;
    private readonly stopRealm: (() => void) | null;
    private readonly onLost: ((loss: { readonly failed: number }) => void) | undefined;
    private held: Held | null = null;
    private lostStore = false;
    /** Calls running in the inner port, answered `not-open` at once on a loss. */
    private readonly inFlight = new Set<(r: Result<never>) => void>();
    readonly port: CryptoPort;

    constructor(inner: CryptoPort, options: StoreLocksOptions = {}) {
        this.inner = inner;
        const locks = options.env ? options.env.locks : (g.navigator?.locks ?? null);
        this.locks = locks && typeof locks.request === "function" ? locks : null;
        this.clock = options.env?.clock ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
        this.waitMs = bound("previousWriterWithinMs", options.previousWriterWithinMs ?? 10_000);
        this.onLost = options.onLost;
        this.stopRealm = options.stop ?? (g.WorkerGlobalScope !== undefined && typeof g.close === "function" ? () => g.close!() : null);
        const port = {} as Record<PortMethod, (...args: unknown[]) => Promise<Result<unknown>>>;
        for (const method of PORT_METHODS) port[method] = (...args: unknown[]) => this.call(method, args);
        this.port = port as unknown as CryptoPort;
        LOCKED_PORTS.add(this.port);
    }

    /** True once this worker lost its store: it never serves another call. */
    get lost(): boolean {
        return this.lostStore;
    }

    // ------------------------------------------------------------ the rules

    /** A full open takes the writer lock by steal: the page that asks holds the owner lock, so any other holder is stale. */
    protected writerOptions(mode: "full" | "decrypt-only"): { mode: "exclusive" | "shared"; steal: boolean } {
        return mode === "full" ? { mode: "exclusive", steal: true } : { mode: "shared", steal: false };
    }

    /** The machine is made only once the previous worker's alive lock is free (it is gone). */
    protected waitForPreviousWorker(): boolean {
        return true;
    }

    /** On a loss, every call in flight answers `not-open` at once (no `ok` after the loss is posted). */
    protected failInFlight(): boolean {
        return true;
    }

    /** A worker that has one store open deletes another only after closing it (never without that store's locks). */
    protected refuseOtherStoreDestroy(): boolean {
        return true;
    }

    /** On a loss, the realm stops: no task of it runs again. */
    protected stopOnLoss(): void {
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

    private async call(method: PortMethod, args: unknown[]): Promise<Result<unknown>> {
        if (this.lostStore) return err(LOST);
        switch (method) {
            case "open":
                return this.open(args[0] as OpenParams);
            case "close":
                return this.close();
            case "destroy":
                return this.destroy(args[0] as string);
            default:
                return this.run(() => (this.inner[method] as (...a: unknown[]) => Promise<Result<unknown>>).apply(this.inner, args));
        }
    }

    /** Runs an inner call; a loss meanwhile answers it `not-open` at once, and its own answer is dropped. */
    private run<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
        return new Promise<Result<T>>((resolve) => {
            let done = false;
            const fail = (r: Result<never>) => {
                if (done) return;
                done = true;
                resolve(r);
            };
            this.inFlight.add(fail);
            Promise.resolve()
                .then(fn)
                .then(
                    (r) => r,
                    () => err<T>({ code: "internal", message: "an unexpected failure" }),
                )
                .then((r) => {
                    this.inFlight.delete(fail);
                    // Failed at a loss already: this answer is dropped.
                    if (done) return;
                    done = true;
                    resolve(r);
                });
        });
    }

    private onLoss(): void {
        if (this.lostStore) return;
        this.lostStore = true;
        let failed = 0;
        if (this.failInFlight()) {
            failed = this.inFlight.size;
            for (const fail of [...this.inFlight]) fail(err(LOST));
            this.inFlight.clear();
        }
        try {
            this.onLost?.({ failed });
        } catch {
            // A probe's failure never keeps the realm running.
        }
        this.stopOnLoss();
    }

    /** Takes the store's two locks for `mode`, or answers why not. */
    private async take(name: string, mode: "full" | "decrypt-only"): Promise<Held | CryptoError> {
        const locks = this.locks;
        if (!locks) return NO_LOCKS;
        const w = this.writerOptions(mode);
        const abortWriter = new AbortController();
        const writerTimer = w.steal ? null : this.clock.setTimeout(() => abortWriter.abort(), this.waitMs);
        const writer = requestLock(locks, storeWriterLockName(name), w.steal ? { mode: w.mode, steal: true } : { mode: w.mode, signal: abortWriter.signal });
        const gotWriter = await writer.granted;
        if (writerTimer !== null) this.clock.clearTimeout(writerTimer);
        if (!gotWriter) return BUSY;
        // Stolen while waiting for the old worker: this open gives way to the newer one at once.
        let stolenEarly = false;
        const abortAlive = new AbortController();
        void writer.outcome.then((o) => {
            if (o !== "stolen" && o !== "failed") return;
            stolenEarly = true;
            abortAlive.abort();
            if (this.held?.writer === writer) this.onLoss();
        });
        const aliveTimer = this.clock.setTimeout(() => abortAlive.abort(), this.waitMs);
        const alive: Grant = this.waitForPreviousWorker()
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

    private async open(params: OpenParams): Promise<Result<unknown>> {
        if (this.held) return err({ code: "already-open", message: "this instance already has a store open" });
        const name = params?.storeName;
        if (typeof name !== "string" || name === "") return this.run(() => this.inner.open(params));
        const taken = await this.take(name, params.mode === "decrypt-only" ? "decrypt-only" : "full");
        if (!("writer" in taken)) return err(taken);
        this.held = taken;
        const r = await this.run(() => this.inner.open(params));
        if (!r.ok && !this.lostStore) this.letGo();
        return r;
    }

    private letGo(): void {
        const held = this.held;
        this.held = null;
        held?.writer.letGo();
        held?.alive.letGo();
    }

    private async close(): Promise<Result<unknown>> {
        const r = await this.run(() => this.inner.close());
        if (!this.lostStore && (r.ok || r.error.code === "not-open")) this.letGo();
        return r;
    }

    private async destroy(storeName: string): Promise<Result<unknown>> {
        if (this.held && this.held.name === storeName) {
            const r = await this.run(() => this.inner.destroy(storeName));
            if (!this.lostStore) this.letGo();
            return r;
        }
        if (this.held) return this.refuseOtherStoreDestroy() ? err(OTHER_STORE) : this.run(() => this.inner.destroy(storeName));
        if (typeof storeName !== "string" || storeName === "") return this.run(() => this.inner.destroy(storeName));
        // A store this worker does not have: deleted under its locks, so never beside a live writer.
        const taken = await this.take(storeName, "full");
        if (!("writer" in taken)) return err(taken);
        this.held = taken;
        const r = await this.run(() => this.inner.destroy(storeName));
        if (!this.lostStore) this.letGo();
        return r;
    }
}

/** The port a worker serves, holding its store's writer and alive locks (above). */
export function withStoreLocks(port: CryptoPort, options: StoreLocksOptions = {}): CryptoPort {
    return new WorkerStoreLocks(port, options).port;
}

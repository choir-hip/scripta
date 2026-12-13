import { type CryptoPort } from "../port.ts";
import { type LockManagerLike, type OwnershipClock } from "../ownership.ts";
export declare function storeWriterLockName(storeName: string): string;
export declare function storeAliveLockName(storeName: string): string;
export interface StoreLocksOptions {
    /** The worker's Web Locks and timers (default: the realm's own). */
    readonly env?: {
        readonly locks: LockManagerLike | null;
        readonly clock: OwnershipClock;
    };
    /** How long an open waits for the store's previous worker to be gone. Default 10 s; past it, `store-in-use`. MIN_BOUND_MS to MAX_BOUND_MS (a RangeError otherwise). */
    readonly previousWriterWithinMs?: number;
    /** Stops this realm once the store is lost. Default: `self.close()` in a worker; elsewhere the port is closed and the locks let go. */
    readonly stop?: () => void;
    /** Told synchronously at the loss, after the calls in flight are answered `not-open` (`failed`, how many) and before the realm stops: a log line, a test's probe. */
    readonly onLost?: (loss: {
        readonly failed: number;
    }) => void;
}
/** @internal Whether `port` came from `withStoreLocks`. */
export declare function hasStoreLocks(port: unknown): boolean;
/**
 * The worker side's rules. `withStoreLocks` makes one; each rule is a
 * method a test can take out in a subclass.
 */
export declare class WorkerStoreLocks {
    private readonly inner;
    private readonly locks;
    private readonly clock;
    private readonly waitMs;
    private readonly stopRealm;
    private readonly onLost;
    private held;
    private lostStore;
    /** Calls running in the inner port, answered `not-open` at once on a loss. */
    private readonly inFlight;
    readonly port: CryptoPort;
    constructor(inner: CryptoPort, options?: StoreLocksOptions);
    /** True once this worker lost its store: it never serves another call. */
    get lost(): boolean;
    /** A full open takes the writer lock by steal: the page that asks holds the owner lock, so any other holder is stale. */
    protected writerOptions(mode: "full" | "decrypt-only"): {
        mode: "exclusive" | "shared";
        steal: boolean;
    };
    /** The machine is made only once the previous worker's alive lock is free (it is gone). */
    protected waitForPreviousWorker(): boolean;
    /** On a loss, every call in flight answers `not-open` at once (no `ok` after the loss is posted). */
    protected failInFlight(): boolean;
    /** A worker that has one store open deletes another only after closing it (never without that store's locks). */
    protected refuseOtherStoreDestroy(): boolean;
    /** On a loss, the realm stops: no task of it runs again. */
    protected stopOnLoss(): void;
    private call;
    /** Runs an inner call; a loss meanwhile answers it `not-open` at once, and its own answer is dropped. */
    private run;
    private onLoss;
    /** Takes the store's two locks for `mode`, or answers why not. */
    private take;
    private open;
    private letGo;
    private close;
    private destroy;
}
/** The port a worker serves, holding its store's writer and alive locks (above). */
export declare function withStoreLocks(port: CryptoPort, options?: StoreLocksOptions): CryptoPort;

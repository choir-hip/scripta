import { type CryptoError, type CryptoPort, type OpenInfo, type OpenParams, type Result } from "./port.ts";
import type { CryptoTransport } from "./transport.ts";
export declare const OWNERSHIP_PROTOCOL_VERSION = 3;
/** The smallest bound accepted: a bound of 0 would steal from every owner before it could answer. */
export declare const MIN_BOUND_MS = 100;
/** Added to the owner's close bound when a requester waits for the lock after `accepted`. */
export declare const RELEASE_MARGIN_MS = 2000;
/** The largest bound accepted, and the largest a hand-over message carries (one hour: far below a timer's 2^31 - 1 ms). */
export declare const MAX_BOUND_MS = 3600000;
export declare const DEFAULT_CLOSE_WITHIN_MS = 10000;
export declare const DEFAULT_DECIDE_WITHIN_MS = 30000;
/** The owner lock's name: a fixed prefix and the store's name (never the passphrase, never a product name). */
export declare function storeLockName(storeName: string): string;
/** The hand-over channel's name. */
export declare function handOverChannelName(storeName: string): string;
/** A lock held for a moment to read this context's `clientId` in `query()`. */
export declare function probeLockName(storeName: string, id: string): string;
/** The lock a requester holds while its request `id` is open. */
export declare function requestLockName(storeName: string, id: string): string;
/** What this module needs of a lock: the Web Locks API's `Lock`. */
export interface LockLike {
    readonly name: string;
    readonly mode: "exclusive" | "shared";
}
export interface LockRequestOptions {
    readonly mode?: "exclusive" | "shared";
    readonly ifAvailable?: boolean;
    readonly steal?: boolean;
    readonly signal?: AbortSignal;
}
export interface LockInfoLike {
    readonly name?: string;
    readonly mode?: string;
    readonly clientId?: string;
}
/** What this module needs of `navigator.locks`. */
export interface LockManagerLike {
    request(name: string, options: LockRequestOptions, callback: (lock: LockLike | null) => unknown): Promise<unknown>;
    query(): Promise<{
        readonly held?: readonly LockInfoLike[];
        readonly pending?: readonly LockInfoLike[];
    }>;
}
/** What this module needs of a `BroadcastChannel`. */
export interface ChannelLike {
    postMessage(message: unknown): void;
    addEventListener(type: "message", listener: (event: {
        readonly data: unknown;
    }) => void): void;
    removeEventListener(type: "message", listener: (event: {
        readonly data: unknown;
    }) => void): void;
    close(): void;
}
export interface OwnershipClock {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}
/** Everything the lock touches, injectable for tests. `browserOwnershipEnv()` reads the platform's. */
export interface OwnershipEnv {
    /** `navigator.locks`, or null where the platform has none. */
    readonly locks: LockManagerLike | null;
    /** `new BroadcastChannel(name)`, or null where the platform has none. */
    readonly openChannel: ((name: string) => ChannelLike) | null;
    readonly clock: OwnershipClock;
    /** A random id (tenures and request ids). */
    readonly randomId: () => string;
    /** Calls `fn` when this context is being unloaded (a `pagehide` that does not keep the page); returns how to stop listening. */
    readonly onContextEnding?: (fn: () => void) => () => void;
}
/** The platform's Web Locks, `BroadcastChannel`, timers and randomness, in a window or a worker. */
export declare function browserOwnershipEnv(): OwnershipEnv;
export type MissingFeature = "web-locks" | "broadcast-channel";
export type OwnershipSupport = {
    readonly supported: true;
} | {
    readonly supported: false;
    readonly missing: readonly MissingFeature[];
};
/** How a hold ended. `released`: by `release()`; the others are losses. */
export type HoldEnd = "released" | "stolen" | "context-ending" | "failed";
export type HoldLoss = Exclude<HoldEnd, "released">;
export type HoldRole = "owner" | "reader";
/** Who holds a store this context could not take. */
export type Holder = "owner" | "readers" | "this-context" | "unknown";
/**
 * Why a "Use here" ended `held` by an owner that answered (no field: it
 * did not ask, or a new owner answered): `busy` (serving another request),
 * `deciding` (still deciding at this side's cap), `closing` (accepted, but
 * the lock did not come within the wait). A local result: nothing on the
 * channel changes.
 */
export type HeldWhile = "busy" | "deciding" | "closing";
/** The result of trying to take a store's lock. */
export type AcquireResult = {
    readonly status: "acquired";
    readonly lock: StoreLock;
    readonly via: "free" | "hand-over" | "steal";
} | {
    readonly status: "held";
    readonly holder: Holder;
    readonly while?: HeldWhile;
} | {
    readonly status: "declined";
} | {
    readonly status: "unsupported";
    readonly missing: readonly MissingFeature[];
};
/** Why a requester asks: "Use here" in another tab, or a sign-out there (the owner should then sign out too). */
export type HandOverReason = "use-here" | "sign-out";
/** A hand-over request, as the owner's `handOver` sees it. */
export interface HandOverRequest {
    readonly id: string;
    readonly reason: HandOverReason;
}
/** What the owner's side does with a hand-over request (`StoreLock.serveHandOver`). */
export interface HandOverService {
    /** Whether to hand over (default: yes). A promise is bounded by `decideWithinMs` (past it: no). */
    readonly decide?: (request: HandOverRequest) => boolean | Promise<boolean>;
    readonly decideWithinMs: number;
    /** The owner's bound on `stop`, sent to the requester with `accepted`. */
    readonly closeWithinMs: number;
    /** A hand-over was accepted (true) or ended without one (false). */
    readonly onHandingOver?: (now: boolean) => void;
    /** Stops the crypto side before the lock goes: close the store. Must settle within `closeWithinMs`. */
    readonly stop: () => Promise<void>;
    /** The requester went away while the store closed: open it again and keep the lock (true), or release anyway (false). */
    readonly resume: () => Promise<boolean>;
}
/** A confirm's answer: still held, lost, or unknown (the lock manager failed or did not answer within the bound: fail closed). */
export type Confirmed = "held" | "lost" | "unknown";
/** A held lock on one store. */
export interface StoreLock {
    readonly storeName: string;
    readonly role: HoldRole;
    readonly tenure: string;
    readonly held: boolean;
    readonly ended: Promise<HoldEnd>;
    /** Whether this context still holds the lock in the lock manager's own view (its `clientId`): `unknown` if the lock manager failed or did not answer in time. */
    confirm(): Promise<Confirmed>;
    /** Whether this context's `clientId` was read when the lock came (without it nothing can be confirmed). */
    readonly identified: boolean;
    release(): Promise<void>;
    serveHandOver(service: HandOverService): void;
}
export interface AcquireOptions {
    readonly role?: HoldRole;
    /** Called synchronously the moment the hold is lost (stolen, the context unloading, the platform failing the lock). Never for `release()`. */
    readonly onLost?: (reason: HoldLoss) => void;
}
export interface TakeOverOptions {
    /** How long the holder has to answer each message. Past it, the lock is stolen. At least MIN_BOUND_MS. */
    readonly answerWithinMs: number;
    /** How long to wait for the lock after an acceptance (at least the owner's close bound plus RELEASE_MARGIN_MS), and for readers to finish. */
    readonly releaseWithinMs: number;
    /** The longest owner decision this side waits for after `deciding` (default DEFAULT_DECIDE_WITHIN_MS). */
    readonly decideWithinMs?: number;
    /** Sent with the request (default "use-here"). */
    readonly reason?: HandOverReason;
    readonly onLost?: (reason: HoldLoss) => void;
}
/** The page's side of the crypto worker: a port, and how to stop it for good (`CryptoWorkerClient`). */
export interface StoppableCryptoPort extends CryptoPort {
    terminate(): void;
}
/** Wraps the client's transport so nothing is sent once this context no longer owns the store. */
export type TransportGuard = (transport: CryptoTransport) => CryptoTransport;
/**
 * Makes a client (and its worker), called only once the lock is held. It
 * MUST pass its transport through `guard` (the client is refused, and
 * terminated, if it does not call it).
 */
export type ClientFactory = (guard: TransportGuard) => StoppableCryptoPort;
/**
 * How an owned (or read) store's hold ended: `closed` and `destroyed` by
 * this side; `handed-over` to a requester; `hand-over-failed` (the
 * requester went away while the store closed, and it could not be opened
 * here again: nobody has it, offer to open it here); and the losses.
 */
export type OwnershipEnd = "closed" | "destroyed" | "handed-over" | "hand-over-failed" | HoldLoss;
/** `owned`; `handing-over` (calls answer `not-open` for now: wait for `ended`, the hand-over may still fail); `ended`. */
export type OwnedStatus = "owned" | "handing-over" | "ended";
export interface OwnedStore {
    readonly storeName: string;
    readonly role: HoldRole;
    /** The port to use. Refuses `open`, `close`, `destroy` and `recreate` (use the store's own); every call answers `not-open` once the hold has ended. */
    readonly port: CryptoPort;
    /** Settles when this context no longer has the store. */
    readonly ended: Promise<OwnershipEnd>;
    status(): OwnedStatus;
    /** Closes the store, then releases the lock, then stops the worker. */
    close(): Promise<Result<null>>;
    /** Owner only: deletes the store under the lock, then releases it, then stops the worker. */
    destroy(): Promise<Result<null>>;
    /** After `module-stopped`: the client's own `recreate()`, under the lock. */
    recreate(): Promise<Result<OpenInfo>>;
}
export type OpenOwnedResult = {
    readonly status: "opened";
    readonly store: OwnedStore;
    readonly info: OpenInfo;
    readonly via: "free" | "hand-over" | "steal";
} | {
    readonly status: "held";
    readonly holder: Holder;
    readonly while?: HeldWhile;
} | {
    readonly status: "declined";
} | {
    readonly status: "unsupported";
    readonly missing: readonly MissingFeature[];
}
/** The lock was taken and released again: the open failed (`store-in-use`: another tab's worker has not stopped). */
 | {
    readonly status: "open-failed";
    readonly error: CryptoError;
};
export interface OpenOwnedOptions {
    /** A stored store (`storeName`), full mode. */
    readonly params: OpenParams;
    /** Makes the client once the lock is held (and again to reopen after a failed hand-over). */
    readonly newClient: ClientFactory;
    /** "Use here": ask the current owner to hand over (and steal past the bounds), instead of answering `held`. */
    readonly takeOver?: {
        readonly answerWithinMs: number;
        readonly releaseWithinMs: number;
        readonly decideWithinMs?: number;
    };
    /** Whether to hand over when another context asks (default: yes). `reason` "sign-out": the other tab is signing out; sign out here too. */
    readonly handOver?: (request: HandOverRequest) => boolean | Promise<boolean>;
    /** Bound on `handOver` (default 30 s; past it: no). */
    readonly decideWithinMs?: number;
    /** Bound on `close()` during a hand-over (default 10 s; past it the worker is terminated). */
    readonly closeWithinMs?: number;
    readonly env?: OwnershipEnv;
}
export type DestroyStoreResult = {
    readonly status: "destroyed";
} | {
    readonly status: "failed";
    readonly error: CryptoError;
} | {
    readonly status: "held";
    readonly holder: Holder;
    readonly while?: HeldWhile;
} | {
    readonly status: "declined";
} | {
    readonly status: "unsupported";
    readonly missing: readonly MissingFeature[];
};
export type OwnershipMessage = {
    readonly t: "who";
    readonly id: string;
} | {
    readonly t: "here";
    readonly id: string;
    readonly tenure: string;
    readonly role: HoldRole;
} | {
    readonly t: "release";
    readonly id: string;
    readonly tenure: string;
    readonly reason: HandOverReason;
} | {
    readonly t: "deciding";
    readonly id: string;
    readonly withinMs: number;
} | {
    readonly t: "accepted";
    readonly id: string;
    readonly closeWithinMs: number;
} | {
    readonly t: "declined";
    readonly id: string;
} | {
    readonly t: "busy";
    readonly id: string;
};
/** A hand-over message's shape, or null. */
export declare function parseOwnershipMessage(x: unknown): OwnershipMessage | null;
/** A bound given by the caller: MIN_BOUND_MS to MAX_BOUND_MS, or a RangeError. */
export declare function bound(name: string, ms: unknown): number;
/** One request to the lock manager, kept open by a promise this side resolves. */
export interface Grant {
    readonly granted: Promise<boolean>;
    readonly outcome: Promise<"released" | "stolen" | "failed" | "not-granted">;
    /** Lets the lock go (a grant that comes after this is let go at once). */
    letGo(): void;
}
export declare function requestLock(locks: LockManagerLike, name: string, options: LockRequestOptions): Grant;
/**
 * The owner lock's rules for one environment (internal: the package's
 * entry exports only the functions below). Each rule is a method a test
 * can take out in a subclass.
 * @internal
 */
export declare class StoreOwnership {
    readonly env: OwnershipEnv;
    /** @internal Stores this context holds. */
    readonly heldHere: Set<string>;
    constructor(env: OwnershipEnv);
    support(): OwnershipSupport;
    /** An owner excludes everyone; readers exclude only owners. */
    lockMode(role: HoldRole): "exclusive" | "shared";
    /** Never queue unless asked: a store held elsewhere answers at once. */
    waitWhenHeld(): boolean;
    /** One hold of a store per context. */
    heldInThisContext(storeName: string): boolean;
    /** A hand-over request is for this hold only if it names this hold's tenure. */
    addressedToThisHold(requested: string, mine: string): boolean;
    /** The owner's answer is followed: only an explicit `false` (or a failure, or no answer in time) declines. */
    handOverAgreed(answer: boolean | undefined): boolean;
    /** An owner's decision that does not come within its bound is a no. */
    boundDecision(answer: Promise<boolean>, ms: number): Promise<boolean | undefined>;
    /** While one hand-over is served, others are answered `busy` (they get `held` at once). */
    busyWhileHandingOver(): boolean;
    /** A served request, whatever its end, frees the owner for the next. */
    resetAfterHandOver(): boolean;
    /** The requester of `id` still waits: it holds its request lock AND waits in the owner lock's queue, as one context. */
    requesterWaiting(storeName: string, id: string): Promise<boolean>;
    /** The requester is checked before the owner's prompt runs or `deciding` is posted: a forged request reaches neither. */
    checkRequesterFirst(): boolean;
    /** The store is closed first, the lock released after. */
    handOverSteps(stop: () => Promise<void>, release: () => Promise<void>): Promise<void>;
    /** Lost: the caller's crypto side is stopped at once (synchronously). */
    stopOnLoss(onLost: (reason: HoldLoss) => void, reason: HoldLoss): void;
    /** After `accepted`, the requester waits at least the owner's close bound plus a margin. */
    waitForOwnersClose(closeWithinMs: number, releaseWithinMs: number): number;
    /** A bound the owner sent is the requester's to cap: a close at its own `releaseWithinMs`, a decision at its own `decideWithinMs`. */
    capReceivedBound(received: number, own: number): number;
    /** An owner that said `deciding` (or `accepted`) in this request is alive: past the requester's cap, `held`, never a steal. */
    holdWhileDeciding(): boolean;
    /** An owner whose `clientId` could not be read confirms nothing (fail closed). */
    confirmWithoutClientId(): boolean;
    /** Every `ok` that carries plaintext, ciphertext or key material is confirmed before the page sees it (not only ciphertext). */
    confirmEveryResult(): boolean;
    /** A hold whose `clientId` could not be read is refused at open (`open-failed`), not opened with every `ok` refused. */
    refuseUnidentified(): boolean;
    /** A client whose transport did not go through the guard is refused. */
    requireGuard(): boolean;
    /** After `deciding`, the requester waits for the decision (up to its own cap). */
    waitForDecision(): boolean;
    /** An owner that accepted is never stolen from. */
    stealAfterAccepted(): boolean;
    /** Before a steal for an unanswered request, who owns is asked again. */
    askAgainBeforeSteal(): boolean;
    /** Every call refused once the hold ended, and lifecycle calls go through the owned store. */
    refuseAfterEnd(): boolean;
    /** Ciphertext and requests leave the page only while the lock manager still shows this context as the owner. */
    confirmBeforeSending(): boolean;
    /** The open runs under the lock, and the worker starts only once it is held. */
    lockBeforeOpen(): boolean;
    private setUp;
    holderOf(storeName: string): Promise<Holder>;
    /** This context's `clientId` as the lock manager shows it: read from a probe lock whose name only this request uses. */
    private ownClientId;
    private hold;
    /** Takes a store's lock if it is free now. Never waits in the queue. */
    acquire(storeName: string, options?: AcquireOptions): Promise<AcquireResult>;
    /** "Use here" (README, "Hand-over"). */
    takeOver(storeName: string, options: TakeOverOptions): Promise<AcquireResult>;
    /**
     * The port, refusing lifecycle calls, every call once the hold ended,
     * and every `ok` (plaintext, ciphertext, key material, verification
     * codes) the lock manager no longer shows as this context's: answered
     * `not-open` instead.
     */
    private guardedPort;
    /** `newClient(guard)`, refused (terminated, and null) when it did not pass its transport through the guard. */
    private guardedClient;
    openOwned(options: Omit<OpenOwnedOptions, "env">): Promise<OpenOwnedResult>;
    openReader(options: Omit<OpenOwnedOptions, "env" | "takeOver" | "handOver" | "closeWithinMs" | "decideWithinMs">): Promise<OpenOwnedResult>;
    private openHeld;
    destroy(storeName: string, newClient: ClientFactory): Promise<DestroyStoreResult>;
    takeOverAndDestroy(storeName: string, newClient: ClientFactory, takeOver: TakeOverOptions): Promise<DestroyStoreResult>;
    private destroyUnder;
}
/** Whether `error` is a confirm the lock manager could not answer (`not-open`, the hold NOT ended: retry), not a loss. */
export declare function isOwnershipUnknown(error: CryptoError): boolean;
/** @internal The instance for an environment (the platform's when none is given). */
export declare function ownershipFor(env?: OwnershipEnv): StoreOwnership;
/** Whether the lock can run here. Without it the web client refuses chat (design H9). */
export declare function ownershipSupport(env?: OwnershipEnv): OwnershipSupport;
/**
 * Takes a store's owner lock, then makes the client (`newClient`), then
 * opens; and keeps the order of every way out (README, "The owner lock").
 */
export declare function openOwned(options: OpenOwnedOptions): Promise<OpenOwnedResult>;
/** A decrypt-only reader: the owner lock taken shared, then the store opened decrypt-only. */
export declare function openReader(options: Omit<OpenOwnedOptions, "takeOver" | "handOver" | "closeWithinMs" | "decideWithinMs">): Promise<OpenOwnedResult>;
/** Deletes a store this context does not have, under its owner lock: `held` (nothing deleted) while another context owns or reads it. */
export declare function destroyStore(storeName: string, newClient: ClientFactory, env?: OwnershipEnv): Promise<DestroyStoreResult>;
/** Sign-out from a tab that does not own the store: "Use here" (a steal if the owner does not answer), then the delete under the lock. */
export declare function takeOverAndDestroy(storeName: string, options: {
    readonly newClient: ClientFactory;
    readonly takeOver: {
        readonly answerWithinMs: number;
        readonly releaseWithinMs: number;
        readonly decideWithinMs?: number;
    };
    readonly env?: OwnershipEnv;
}): Promise<DestroyStoreResult>;

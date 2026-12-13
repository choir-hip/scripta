// The owner lock: one writer per crypto store across the tabs, windows and
// workers of one origin (README, "The owner lock"). Two layers:
//
// - This module, on the page: who OWNS a store. The owner lock
//   (`chat-crypto-store:<store>`, exclusive for the owner, shared for
//   decrypt-only readers) and the hand-over over a BroadcastChannel ("Use
//   here"): the cooperative path, which closes the store, then releases.
// - `withStoreLocks` (worker-protocol/store-locks.ts), in the worker: where
//   the writes happen, the worker holds a writer lock (stolen by the next
//   owner's worker) and an alive lock (never stolen, gone with the worker),
//   and stops by itself when it loses the store, even while its page is
//   blocked. A new worker makes its machine only once the old one is gone.
//
// The page takes its lock first, then starts the worker (`newClient`),
// whose open takes the worker's locks. The driver takes none (it also runs
// in Node and in native shells).
//
// Hand-over messages, on `chat-crypto-store-handover:<store>` (each with
// `v`, OWNERSHIP_PROTOCOL_VERSION; anything else is ignored):
//   requester -> all   { v, t: "who", id }                        who holds it?
//   holder -> all      { v, t: "here", id, tenure, role }         a hold's tenure, "owner" or "reader"
//   requester -> all   { v, t: "release", id, tenure, reason }    asks the owner of that tenure to hand over ("use-here" or "sign-out")
//   owner -> all       { v, t: "deciding", id, withinMs }         its answer comes within withinMs
//   owner -> all       { v, t: "accepted", id, closeWithinMs }    it is closing (within closeWithinMs); the lock follows
//   owner -> all       { v, t: "declined", id }                   it keeps the store
//   owner -> all       { v, t: "busy", id }                       another hand-over is in progress
// A requester holds `chat-crypto-store-request:<store>:<id>` while it asks:
// the owner hands over only while that context both holds it and waits in
// the owner lock's queue (`navigator.locks.query()`'s `clientId`), so a
// forged or stale request, or one whose requester died, closes nothing.
// Ids and tenures are 1-64 characters of [A-Za-z0-9_-], so a request
// lock's name (`...:<store>:<id>`) reads one way only. Every bound is at
// most MAX_BOUND_MS, the most a message carries (a timer takes up to
// 2^31 - 1 ms; past it, it fires at once).

import { err, PORT_METHODS, type CryptoError, type CryptoPort, type OpenInfo, type OpenParams, type PortMethod, type Result } from "./port.ts";
import type { CryptoTransport } from "./transport.ts";

export const OWNERSHIP_PROTOCOL_VERSION = 3;

/** The smallest bound accepted: a bound of 0 would steal from every owner before it could answer. */
export const MIN_BOUND_MS = 100;
/** Added to the owner's close bound when a requester waits for the lock after `accepted`. */
export const RELEASE_MARGIN_MS = 2_000;
/** The largest bound accepted, and the largest a hand-over message carries (one hour: far below a timer's 2^31 - 1 ms). */
export const MAX_BOUND_MS = 3_600_000;
export const DEFAULT_CLOSE_WITHIN_MS = 10_000;
export const DEFAULT_DECIDE_WITHIN_MS = 30_000;

/** The owner lock's name: a fixed prefix and the store's name (never the passphrase, never a product name). */
export function storeLockName(storeName: string): string {
    return `chat-crypto-store:${storeName}`;
}

/** The hand-over channel's name. */
export function handOverChannelName(storeName: string): string {
    return `chat-crypto-store-handover:${storeName}`;
}

/** A lock held for a moment to read this context's `clientId` in `query()`. */
export function probeLockName(storeName: string, id: string): string {
    return `chat-crypto-store-probe:${storeName}:${id}`;
}

/** The lock a requester holds while its request `id` is open. */
export function requestLockName(storeName: string, id: string): string {
    return `chat-crypto-store-request:${storeName}:${id}`;
}

// ---------------------------------------------------------------- environment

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
    query(): Promise<{ readonly held?: readonly LockInfoLike[]; readonly pending?: readonly LockInfoLike[] }>;
}

/** What this module needs of a `BroadcastChannel`. */
export interface ChannelLike {
    postMessage(message: unknown): void;
    addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
    removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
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

const g = globalThis as unknown as {
    navigator?: { locks?: LockManagerLike };
    BroadcastChannel?: new (name: string) => ChannelLike;
    crypto?: { getRandomValues(a: Uint8Array): Uint8Array };
    addEventListener?: (type: string, fn: (e: { persisted?: boolean }) => void) => void;
    removeEventListener?: (type: string, fn: (e: { persisted?: boolean }) => void) => void;
    document?: unknown;
};

/** The platform's Web Locks, `BroadcastChannel`, timers and randomness, in a window or a worker. */
export function browserOwnershipEnv(): OwnershipEnv {
    const locks = g.navigator?.locks;
    const Channel = g.BroadcastChannel;
    const inWindow = g.document !== undefined && typeof g.addEventListener === "function";
    return {
        locks: locks && typeof locks.request === "function" && typeof locks.query === "function" ? locks : null,
        openChannel: typeof Channel === "function" ? (name) => new Channel(name) : null,
        clock: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
        randomId: () => {
            const b = new Uint8Array(16);
            g.crypto!.getRandomValues(b);
            return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
        },
        onContextEnding: inWindow
            ? (fn) => {
                  const listener = (e: { persisted?: boolean }) => {
                      if (!e.persisted) fn();
                  };
                  g.addEventListener!("pagehide", listener);
                  return () => g.removeEventListener?.("pagehide", listener);
              }
            : undefined,
    };
}

export type MissingFeature = "web-locks" | "broadcast-channel";

export type OwnershipSupport = { readonly supported: true } | { readonly supported: false; readonly missing: readonly MissingFeature[] };

// ---------------------------------------------------------------- types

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
export type AcquireResult =
    | { readonly status: "acquired"; readonly lock: StoreLock; readonly via: "free" | "hand-over" | "steal" }
    | { readonly status: "held"; readonly holder: Holder; readonly while?: HeldWhile }
    | { readonly status: "declined" }
    | { readonly status: "unsupported"; readonly missing: readonly MissingFeature[] };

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

export type OpenOwnedResult =
    | { readonly status: "opened"; readonly store: OwnedStore; readonly info: OpenInfo; readonly via: "free" | "hand-over" | "steal" }
    | { readonly status: "held"; readonly holder: Holder; readonly while?: HeldWhile }
    | { readonly status: "declined" }
    | { readonly status: "unsupported"; readonly missing: readonly MissingFeature[] }
    /** The lock was taken and released again: the open failed (`store-in-use`: another tab's worker has not stopped). */
    | { readonly status: "open-failed"; readonly error: CryptoError };

export interface OpenOwnedOptions {
    /** A stored store (`storeName`), full mode. */
    readonly params: OpenParams;
    /** Makes the client once the lock is held (and again to reopen after a failed hand-over). */
    readonly newClient: ClientFactory;
    /** "Use here": ask the current owner to hand over (and steal past the bounds), instead of answering `held`. */
    readonly takeOver?: { readonly answerWithinMs: number; readonly releaseWithinMs: number; readonly decideWithinMs?: number };
    /** Whether to hand over when another context asks (default: yes). `reason` "sign-out": the other tab is signing out; sign out here too. */
    readonly handOver?: (request: HandOverRequest) => boolean | Promise<boolean>;
    /** Bound on `handOver` (default 30 s; past it: no). */
    readonly decideWithinMs?: number;
    /** Bound on `close()` during a hand-over (default 10 s; past it the worker is terminated). */
    readonly closeWithinMs?: number;
    readonly env?: OwnershipEnv;
}

export type DestroyStoreResult =
    | { readonly status: "destroyed" }
    | { readonly status: "failed"; readonly error: CryptoError }
    | { readonly status: "held"; readonly holder: Holder; readonly while?: HeldWhile }
    | { readonly status: "declined" }
    | { readonly status: "unsupported"; readonly missing: readonly MissingFeature[] };

// ---------------------------------------------------------------- messages

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isText = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 256;
/** A request id or a tenure: a safe alphabet, so lock names built from them are never ambiguous. */
const isId = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(x);
const isMs = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= MAX_BOUND_MS;
const isReason = (x: unknown): x is HandOverReason => x === "use-here" || x === "sign-out";

export type OwnershipMessage =
    | { readonly t: "who"; readonly id: string }
    | { readonly t: "here"; readonly id: string; readonly tenure: string; readonly role: HoldRole }
    | { readonly t: "release"; readonly id: string; readonly tenure: string; readonly reason: HandOverReason }
    | { readonly t: "deciding"; readonly id: string; readonly withinMs: number }
    | { readonly t: "accepted"; readonly id: string; readonly closeWithinMs: number }
    | { readonly t: "declined"; readonly id: string }
    | { readonly t: "busy"; readonly id: string };

/** A hand-over message's shape, or null. */
export function parseOwnershipMessage(x: unknown): OwnershipMessage | null {
    if (!isObject(x) || x.v !== OWNERSHIP_PROTOCOL_VERSION) return null;
    switch (x.t) {
        case "who":
        case "declined":
        case "busy":
            return isId(x.id) ? { t: x.t, id: x.id } : null;
        case "here":
            return isId(x.id) && isId(x.tenure) && (x.role === "owner" || x.role === "reader") ? { t: "here", id: x.id, tenure: x.tenure, role: x.role } : null;
        case "release":
            return isId(x.id) && isId(x.tenure) && isReason(x.reason) ? { t: "release", id: x.id, tenure: x.tenure, reason: x.reason } : null;
        case "deciding":
            return isId(x.id) && isMs(x.withinMs) ? { t: "deciding", id: x.id, withinMs: x.withinMs } : null;
        case "accepted":
            return isId(x.id) && isMs(x.closeWithinMs) ? { t: "accepted", id: x.id, closeWithinMs: x.closeWithinMs } : null;
        default:
            return null;
    }
}

function post(channel: ChannelLike, m: OwnershipMessage): void {
    try {
        channel.postMessage({ v: OWNERSHIP_PROTOCOL_VERSION, ...m });
    } catch {
        // A closed channel: nobody to tell.
    }
}

const isAbort = (e: unknown): boolean => isObject(e) && e.name === "AbortError";

/** A bound given by the caller: MIN_BOUND_MS to MAX_BOUND_MS, or a RangeError. */
export function bound(name: string, ms: unknown): number {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < MIN_BOUND_MS || ms > MAX_BOUND_MS) {
        throw new RangeError(`${name} must be a number of milliseconds, from ${MIN_BOUND_MS} to ${MAX_BOUND_MS}`);
    }
    return ms;
}

// ---------------------------------------------------------------- one request to the lock manager

/** One request to the lock manager, kept open by a promise this side resolves. */
export interface Grant {
    readonly granted: Promise<boolean>;
    readonly outcome: Promise<"released" | "stolen" | "failed" | "not-granted">;
    /** Lets the lock go (a grant that comes after this is let go at once). */
    letGo(): void;
}

export function requestLock(locks: LockManagerLike, name: string, options: LockRequestOptions): Grant {
    let letGo!: () => void;
    const gone = new Promise<void>((resolve) => (letGo = resolve));
    let given = false;
    let answer!: (granted: boolean) => void;
    const granted = new Promise<boolean>((resolve) => (answer = resolve));
    let request: Promise<unknown>;
    try {
        request = locks.request(name, options, (lock) => {
            if (!lock) {
                answer(false);
                return null;
            }
            given = true;
            answer(true);
            return gone;
        });
    } catch (e) {
        request = Promise.reject(e);
    }
    const outcome = request.then(
        () => (given ? ("released" as const) : ("not-granted" as const)),
        (e: unknown) => {
            answer(false);
            if (!given) return "not-granted" as const;
            return isAbort(e) ? ("stolen" as const) : ("failed" as const);
        },
    );
    return { granted, outcome, letGo };
}

/** Answers `fallback` if `p` has not settled within `ms`. */
function within<T>(clock: OwnershipClock, p: Promise<T>, ms: number, fallback: T): Promise<T> {
    return new Promise<T>((resolve) => {
        const timer = clock.setTimeout(() => resolve(fallback), ms);
        p.then(
            (v) => {
                clock.clearTimeout(timer);
                resolve(v);
            },
            () => {
                clock.clearTimeout(timer);
                resolve(fallback);
            },
        );
    });
}

// ---------------------------------------------------------------- a hold

class Hold implements StoreLock {
    readonly storeName: string;
    readonly role: HoldRole;
    readonly tenure: string;
    held = true;
    readonly ended: Promise<HoldEnd>;
    private end!: (e: HoldEnd) => void;
    private readonly owner: StoreOwnership;
    private readonly grant: Grant;
    private readonly channel: ChannelLike;
    private readonly clientId: string | null;
    private readonly onLost: (reason: HoldLoss) => void;
    private service: HandOverService | null = null;
    /** A hand-over request is being served: others are answered `busy`. */
    handingOver = false;
    private readonly unlisten: () => void;
    private readonly stopContextWatch: () => void;

    constructor(storeName: string, role: HoldRole, owner: StoreOwnership, grant: Grant, channel: ChannelLike, clientId: string | null, onLost: (reason: HoldLoss) => void) {
        this.storeName = storeName;
        this.role = role;
        this.owner = owner;
        this.grant = grant;
        this.channel = channel;
        this.clientId = clientId;
        this.onLost = onLost;
        this.tenure = owner.env.randomId();
        this.ended = new Promise((resolve) => (this.end = resolve));
        owner.heldHere.add(storeName);
        const listener = (event: { readonly data: unknown }) => void this.onMessage(parseOwnershipMessage(event.data));
        channel.addEventListener("message", listener);
        this.unlisten = () => channel.removeEventListener("message", listener);
        this.stopContextWatch = owner.env.onContextEnding?.(() => this.lose("context-ending")) ?? (() => undefined);
        void grant.outcome.then((o) => {
            if (o === "stolen" || o === "failed") this.lose(o);
        });
    }

    private finish(how: HoldEnd): boolean {
        if (!this.held) return false;
        this.held = false;
        this.owner.heldHere.delete(this.storeName);
        this.stopContextWatch();
        this.end(how);
        return true;
    }

    private lose(reason: HoldLoss): void {
        if (!this.finish(reason)) return;
        try {
            this.owner.stopOnLoss(this.onLost, reason);
        } finally {
            this.grant.letGo();
            this.unlisten();
            this.channel.close();
        }
    }

    /** The next query, not yet started: every confirm asked before it starts shares it. */
    private nextQuery: Promise<Confirmed> | null = null;
    /** The query running. */
    private runningQuery: Promise<Confirmed> | null = null;
    /** How long a confirm waits for `query()` (the owned store's close bound); past it: `unknown`. */
    confirmWithinMs = DEFAULT_CLOSE_WITHIN_MS;

    get identified(): boolean {
        return this.clientId !== null;
    }

    confirm(): Promise<Confirmed> {
        const yes = (b: boolean): Confirmed => (b ? "held" : "lost");
        if (!this.held) return Promise.resolve("lost");
        if (!this.owner.confirmBeforeSending()) return Promise.resolve(yes(this.held));
        // This context's id could not be read when the lock came: nothing can be confirmed, so nothing is.
        if (this.clientId === null) return Promise.resolve(this.owner.confirmWithoutClientId() && this.held ? "held" : "unknown");
        if (this.nextQuery) return this.nextQuery;
        // A query already running may have looked before the answer being confirmed came: the next one starts after it.
        const after = this.runningQuery ?? Promise.resolve<Confirmed>("held");
        const next: Promise<Confirmed> = after.then(() => {
            if (this.nextQuery === next) this.nextQuery = null;
            const running = this.queryHeld();
            this.runningQuery = running;
            void running.then(() => {
                if (this.runningQuery === running) this.runningQuery = null;
            });
            return running;
        });
        this.nextQuery = next;
        return next;
    }

    private async queryHeld(): Promise<Confirmed> {
        let q: Awaited<ReturnType<LockManagerLike["query"]>> | null;
        try {
            // A query() that never settles: unknown at the bound.
            q = await within(this.owner.env.clock, this.owner.env.locks!.query(), this.confirmWithinMs, null);
        } catch {
            q = null;
        }
        // The hold may have ended while the query ran (a close, a hand-over's release).
        if (!this.held) return "lost";
        if (q === null) return "unknown";
        const name = storeLockName(this.storeName);
        const mode = this.owner.lockMode(this.role);
        return (q.held ?? []).some((h) => h.name === name && h.mode === mode && h.clientId === this.clientId) ? "held" : "lost";
    }

    async release(): Promise<void> {
        if (this.finish("released")) {
            this.unlisten();
            this.channel.close();
            this.grant.letGo();
        }
        await this.grant.outcome;
    }

    serveHandOver(service: HandOverService): void {
        if (this.role !== "owner") throw new TypeError("only an owner hands over");
        this.service = service;
    }

    private async onMessage(m: OwnershipMessage | null): Promise<void> {
        if (!m || !this.held) return;
        if (m.t === "who") {
            post(this.channel, { t: "here", id: m.id, tenure: this.tenure, role: this.role });
            return;
        }
        if (m.t !== "release" || this.role !== "owner" || !this.owner.addressedToThisHold(m.tenure, this.tenure)) return;
        const service = this.service;
        if (!service) {
            post(this.channel, { t: "declined", id: m.id });
            return;
        }
        if (this.handingOver && this.owner.busyWhileHandingOver()) {
            post(this.channel, { t: "busy", id: m.id });
            return;
        }
        this.handingOver = true;
        let accepted = false;
        try {
            // A forged or stale request, or one whose requester died: nothing is closed for it.
            if (this.owner.checkRequesterFirst() && (!(await this.owner.requesterWaiting(this.storeName, m.id)) || !this.held)) return;
            const yes = await this.decide(service, { id: m.id, reason: m.reason });
            if (!this.held) return;
            if (!yes) {
                post(this.channel, { t: "declined", id: m.id });
                return;
            }
            if (!(await this.owner.requesterWaiting(this.storeName, m.id)) || !this.held) return;
            accepted = true;
            service.onHandingOver?.(true);
            post(this.channel, { t: "accepted", id: m.id, closeWithinMs: service.closeWithinMs });
            await this.owner.handOverSteps(
                () => service.stop().catch(() => undefined),
                async () => {
                    if (!this.held) return;
                    // It died while the store closed: the store opens here again, and the lock stays.
                    if (!(await this.owner.requesterWaiting(this.storeName, m.id)) && this.held) {
                        const resumed = await service.resume().catch(() => false);
                        if (resumed && this.held) {
                            service.onHandingOver?.(false);
                            return;
                        }
                    }
                    await this.release();
                },
            );
        } finally {
            if (this.owner.resetAfterHandOver()) this.handingOver = false;
            if (!accepted) service.onHandingOver?.(false);
        }
    }

    /** The owner's answer: at once, or `deciding` posted and the answer bounded. */
    private async decide(service: HandOverService, request: HandOverRequest): Promise<boolean> {
        const id = request.id;
        let raw: boolean | Promise<boolean> | undefined;
        try {
            raw = service.decide?.(request);
        } catch {
            return false;
        }
        if (raw === undefined || typeof raw === "boolean") return this.owner.handOverAgreed(raw);
        post(this.channel, { t: "deciding", id, withinMs: service.decideWithinMs });
        const answer = await this.owner.boundDecision(raw, service.decideWithinMs);
        return this.owner.handOverAgreed(answer);
    }
}

// ---------------------------------------------------------------- the rules

/**
 * The owner lock's rules for one environment (internal: the package's
 * entry exports only the functions below). Each rule is a method a test
 * can take out in a subclass.
 * @internal
 */
export class StoreOwnership {
    readonly env: OwnershipEnv;
    /** @internal Stores this context holds. */
    readonly heldHere = new Set<string>();

    constructor(env: OwnershipEnv) {
        this.env = env;
    }

    support(): OwnershipSupport {
        const missing: MissingFeature[] = [];
        if (!this.env.locks) missing.push("web-locks");
        if (!this.env.openChannel) missing.push("broadcast-channel");
        return missing.length === 0 ? { supported: true } : { supported: false, missing };
    }

    /** An owner excludes everyone; readers exclude only owners. */
    lockMode(role: HoldRole): "exclusive" | "shared" {
        return role === "owner" ? "exclusive" : "shared";
    }

    /** Never queue unless asked: a store held elsewhere answers at once. */
    waitWhenHeld(): boolean {
        return false;
    }

    /** One hold of a store per context. */
    heldInThisContext(storeName: string): boolean {
        return this.heldHere.has(storeName);
    }

    /** A hand-over request is for this hold only if it names this hold's tenure. */
    addressedToThisHold(requested: string, mine: string): boolean {
        return requested === mine;
    }

    /** The owner's answer is followed: only an explicit `false` (or a failure, or no answer in time) declines. */
    handOverAgreed(answer: boolean | undefined): boolean {
        return answer ?? true;
    }

    /** An owner's decision that does not come within its bound is a no. */
    boundDecision(answer: Promise<boolean>, ms: number): Promise<boolean | undefined> {
        return within(this.env.clock, answer, ms, false);
    }

    /** While one hand-over is served, others are answered `busy` (they get `held` at once). */
    busyWhileHandingOver(): boolean {
        return true;
    }

    /** A served request, whatever its end, frees the owner for the next. */
    resetAfterHandOver(): boolean {
        return true;
    }

    /** The requester of `id` still waits: it holds its request lock AND waits in the owner lock's queue, as one context. */
    async requesterWaiting(storeName: string, id: string): Promise<boolean> {
        try {
            const q = await this.env.locks!.query();
            const request = (q.held ?? []).find((h) => h.name === requestLockName(storeName, id));
            if (!request) return false;
            const queued = (q.pending ?? []).filter((p) => p.name === storeLockName(storeName));
            return request.clientId === undefined ? queued.length > 0 : queued.some((p) => p.clientId === request.clientId);
        } catch {
            return false;
        }
    }

    /** The requester is checked before the owner's prompt runs or `deciding` is posted: a forged request reaches neither. */
    checkRequesterFirst(): boolean {
        return true;
    }

    /** The store is closed first, the lock released after. */
    async handOverSteps(stop: () => Promise<void>, release: () => Promise<void>): Promise<void> {
        await stop();
        await release();
    }

    /** Lost: the caller's crypto side is stopped at once (synchronously). */
    stopOnLoss(onLost: (reason: HoldLoss) => void, reason: HoldLoss): void {
        onLost(reason);
    }

    /** After `accepted`, the requester waits at least the owner's close bound plus a margin. */
    waitForOwnersClose(closeWithinMs: number, releaseWithinMs: number): number {
        return Math.max(releaseWithinMs, closeWithinMs + RELEASE_MARGIN_MS);
    }

    /** A bound the owner sent is the requester's to cap: a close at its own `releaseWithinMs`, a decision at its own `decideWithinMs`. */
    capReceivedBound(received: number, own: number): number {
        return Math.min(received, own);
    }

    /** An owner that said `deciding` (or `accepted`) in this request is alive: past the requester's cap, `held`, never a steal. */
    holdWhileDeciding(): boolean {
        return true;
    }

    /** An owner whose `clientId` could not be read confirms nothing (fail closed). */
    confirmWithoutClientId(): boolean {
        return false;
    }

    /** Every `ok` that carries plaintext, ciphertext or key material is confirmed before the page sees it (not only ciphertext). */
    confirmEveryResult(): boolean {
        return true;
    }

    /** A hold whose `clientId` could not be read is refused at open (`open-failed`), not opened with every `ok` refused. */
    refuseUnidentified(): boolean {
        return true;
    }

    /** A client whose transport did not go through the guard is refused. */
    requireGuard(): boolean {
        return true;
    }

    /** After `deciding`, the requester waits for the decision (up to its own cap). */
    waitForDecision(): boolean {
        return true;
    }

    /** An owner that accepted is never stolen from. */
    stealAfterAccepted(): boolean {
        return false;
    }

    /** Before a steal for an unanswered request, who owns is asked again. */
    askAgainBeforeSteal(): boolean {
        return true;
    }

    /** Every call refused once the hold ended, and lifecycle calls go through the owned store. */
    refuseAfterEnd(): boolean {
        return true;
    }

    /** Ciphertext and requests leave the page only while the lock manager still shows this context as the owner. */
    confirmBeforeSending(): boolean {
        return true;
    }

    /** The open runs under the lock, and the worker starts only once it is held. */
    lockBeforeOpen(): boolean {
        return true;
    }

    private setUp(storeName: string): { locks: LockManagerLike; channel: ChannelLike } | AcquireResult {
        if (!isText(storeName)) throw new TypeError("a store name is required");
        const support = this.support();
        if (!support.supported) return { status: "unsupported", missing: support.missing };
        if (this.heldInThisContext(storeName)) return { status: "held", holder: "this-context" };
        return { locks: this.env.locks!, channel: this.env.openChannel!(handOverChannelName(storeName)) };
    }

    async holderOf(storeName: string): Promise<Holder> {
        try {
            const q = await this.env.locks!.query();
            const name = storeLockName(storeName);
            const held = (q.held ?? []).filter((h) => h.name === name);
            if (held.some((h) => h.mode === "exclusive")) return "owner";
            if (held.length > 0) return "readers";
        } catch {
            // Unknown.
        }
        return "unknown";
    }

    /** This context's `clientId` as the lock manager shows it: read from a probe lock whose name only this request uses. */
    private async ownClientId(storeName: string): Promise<string | null> {
        const locks = this.env.locks!;
        const name = probeLockName(storeName, this.env.randomId());
        const probe = requestLock(locks, name, { mode: "exclusive", ifAvailable: true });
        try {
            if (!(await probe.granted)) return null;
            const q = await locks.query();
            return (q.held ?? []).find((h) => h.name === name)?.clientId ?? null;
        } catch {
            return null;
        } finally {
            probe.letGo();
        }
    }

    private async hold(storeName: string, role: HoldRole, grant: Grant, channel: ChannelLike, onLost: ((reason: HoldLoss) => void) | undefined): Promise<Hold | null> {
        if (this.heldInThisContext(storeName)) {
            grant.letGo();
            channel.close();
            return null;
        }
        this.heldHere.add(storeName);
        const clientId = await this.ownClientId(storeName);
        this.heldHere.delete(storeName);
        return new Hold(storeName, role, this, grant, channel, clientId, onLost ?? (() => undefined));
    }

    /** Takes a store's lock if it is free now. Never waits in the queue. */
    async acquire(storeName: string, options: AcquireOptions = {}): Promise<AcquireResult> {
        const role = options.role ?? "owner";
        const ready = this.setUp(storeName);
        if ("status" in ready) return ready;
        const grant = requestLock(ready.locks, storeLockName(storeName), { mode: this.lockMode(role), ifAvailable: !this.waitWhenHeld() });
        if (!(await grant.granted)) {
            ready.channel.close();
            return { status: "held", holder: await this.holderOf(storeName) };
        }
        const lock = await this.hold(storeName, role, grant, ready.channel, options.onLost);
        return lock ? { status: "acquired", lock, via: "free" } : { status: "held", holder: "this-context" };
    }

    /** "Use here" (README, "Hand-over"). */
    async takeOver(storeName: string, options: TakeOverOptions): Promise<AcquireResult> {
        const answerMs = bound("answerWithinMs", options.answerWithinMs);
        const releaseMs = bound("releaseWithinMs", options.releaseWithinMs);
        const decideCap = bound("decideWithinMs", options.decideWithinMs ?? DEFAULT_DECIDE_WITHIN_MS);
        const reason = options.reason ?? "use-here";
        if (!isReason(reason)) throw new TypeError("reason must be \"use-here\" or \"sign-out\"");
        const first = await this.acquire(storeName, { onLost: options.onLost });
        if (first.status !== "held" || first.holder === "this-context") return first;
        const ready = this.setUp(storeName);
        if ("status" in ready) return ready;
        const { locks, channel } = ready;
        const clock = this.env.clock;
        const name = storeLockName(storeName);
        const id = this.env.randomId();
        const asks = new Set<string>();
        const inbox: OwnershipMessage[] = [];
        let wake: () => void = () => undefined;
        const listener = (event: { readonly data: unknown }) => {
            const m = parseOwnershipMessage(event.data);
            if (!m) return;
            inbox.push(m);
            wake();
        };
        channel.addEventListener("message", listener);
        // One wait at a time: it ends on what it wants, or at its bound (a late timer of an ended wait does nothing).
        const until = <T>(want: () => T | null, ms: number): Promise<T | null> =>
            new Promise<T | null>((resolve) => {
                const now = want();
                if (now !== null) return resolve(now);
                let over = false;
                const end = (v: T | null) => {
                    if (over) return;
                    over = true;
                    if (wake === mine) wake = () => undefined;
                    clock.clearTimeout(timer);
                    resolve(v);
                };
                const timer = clock.setTimeout(() => end(null), ms);
                const mine = () => {
                    const v = want();
                    if (v !== null) end(v);
                };
                wake = mine;
            });
        // The request lock: held while this request is open, so the owner can tell this requester still waits.
        const requestHold = requestLock(locks, requestLockName(storeName, id), { mode: "exclusive", ifAvailable: true });
        await requestHold.granted;
        const finish = (r: AcquireResult): AcquireResult => {
            requestHold.letGo();
            channel.removeEventListener("message", listener);
            if (r.status !== "acquired") channel.close();
            return r;
        };
        const done = async (grant: Grant, via: "hand-over" | "free" | "steal"): Promise<AcquireResult> => {
            requestHold.letGo();
            channel.removeEventListener("message", listener);
            const lock = await this.hold(storeName, "owner", grant, channel, options.onLost);
            return lock ? { status: "acquired", lock, via } : { status: "held", holder: "this-context" };
        };

        const abort = new AbortController();
        const queued = requestLock(locks, name, { mode: "exclusive", signal: abort.signal });
        let grantedNow = false;
        void queued.granted.then((yes) => {
            if (!yes) return;
            grantedNow = true;
            wake();
        });
        // Leaves the queue; a grant already on its way is let go as it comes (letGo before the grant).
        const giveUp = () => {
            abort.abort();
            queued.letGo();
        };

        type Here = Extract<OwnershipMessage, { t: "here" }>;
        const ownerAnswer = (askId: string) => inbox.find((m): m is Here => m.t === "here" && m.id === askId && m.role === "owner") ?? null;
        const ask = (askId: string): Promise<"granted" | Here | null> => {
            asks.add(askId);
            post(channel, { t: "who", id: askId });
            return until<"granted" | Here>(() => (grantedNow ? "granted" : ownerAnswer(askId)), answerMs);
        };
        const reply = <T extends OwnershipMessage["t"]>(t: T) => (inbox.find((m) => m.t === t && "id" in m && m.id === id) as Extract<OwnershipMessage, { t: T }> | undefined) ?? null;
        const answerNow = () => (grantedNow ? "granted" : reply("declined") ? "declined" : reply("busy") ? "busy" : reply("accepted") ? "accepted" : null);

        const owner = await ask(id);
        if (owner === "granted") return done(queued, "free");
        if (owner !== null) {
            post(channel, { t: "release", id, tenure: owner.tenure, reason });
            let answer = await until(() => answerNow() ?? (reply("deciding") ? "deciding" : null), answerMs);
            if (answer === "deciding" && this.waitForDecision()) {
                const decideMs = this.capReceivedBound(reply("deciding")!.withinMs, decideCap) + answerMs;
                answer = (await until(answerNow, decideMs)) ?? "deciding";
            }
            if (answer === "granted") return done(queued, "hand-over");
            if (answer === "declined" || answer === "busy") {
                giveUp();
                return finish(answer === "declined" ? { status: "declined" } : { status: "held", holder: "owner", while: "busy" });
            }
            // Still deciding at this side's cap: the owner is alive and has not said yes. It keeps the store.
            if (answer === "deciding" && this.holdWhileDeciding()) {
                giveUp();
                return finish({ status: "held", holder: "owner", while: "deciding" });
            }
            if (answer === "accepted") {
                const waitMs = this.waitForOwnersClose(this.capReceivedBound(reply("accepted")!.closeWithinMs, releaseMs), releaseMs);
                const got = await until(() => (grantedNow ? true : null), waitMs);
                if (got || grantedNow) return done(queued, "hand-over");
                if (!this.stealAfterAccepted()) {
                    giveUp();
                    return finish({ status: "held", holder: await this.holderOf(storeName), while: "closing" });
                }
            }
            if ((answer === null || answer === "deciding") && this.askAgainBeforeSteal()) {
                // The owner that answered may have handed over to someone else since: a new owner is not stolen from.
                const now = await ask(this.env.randomId());
                if (now === "granted") return done(queued, "free");
                if (now !== null && now.tenure !== owner.tenure) {
                    giveUp();
                    return finish({ status: "held", holder: "owner" });
                }
            }
        } else if ((await this.holderOf(storeName)) === "readers") {
            const got = await until(() => (grantedNow ? true : null), releaseMs);
            if (got) return done(queued, "free");
        }
        if (grantedNow) return done(queued, "free");
        // Nobody answered in time: steal. The old page's worker loses its writer lock to the new worker and stops by itself.
        giveUp();
        const stolen = requestLock(locks, name, { mode: "exclusive", steal: true });
        if (!(await stolen.granted)) return finish({ status: "held", holder: await this.holderOf(storeName) });
        return done(stolen, "steal");
    }

    /**
     * The port, refusing lifecycle calls, every call once the hold ended,
     * and every `ok` (plaintext, ciphertext, key material, verification
     * codes) the lock manager no longer shows as this context's: answered
     * `not-open` instead.
     */
    private guardedPort(client: () => CryptoPort, open: () => boolean, handingOver: () => boolean, confirm: () => Promise<Confirmed>): CryptoPort {
        const refuse = this.refuseAfterEnd();
        const every = this.confirmEveryResult();
        const port = {} as Record<PortMethod, (...args: unknown[]) => Promise<Result<unknown>>>;
        for (const method of PORT_METHODS) {
            port[method] = async (...args: unknown[]) => {
                if (refuse && LIFECYCLE.has(method)) return err({ code: "invalid-argument", message: `use the owned store's own ${method}()`, argument: "method" });
                if (refuse && !open()) return err(handingOver() ? HANDING_OVER : ENDED_HERE);
                const r = await (client()[method] as (...a: unknown[]) => Promise<Result<unknown>>).apply(client(), args);
                const carries = every ? !UNCONFIRMED.has(method) : method === "encryptRoomEvent";
                if (!r.ok || !carries) return r;
                const c = await confirm();
                if (c === "unknown") return err(OWNERSHIP_UNKNOWN);
                return c === "held" ? r : err(ENDED_HERE);
            };
        }
        return port as unknown as CryptoPort;
    }

    /** `newClient(guard)`, refused (terminated, and null) when it did not pass its transport through the guard. */
    private guardedClient(newClient: ClientFactory, guard: TransportGuard): StoppableCryptoPort | null {
        let used = false;
        const client = newClient((transport) => {
            used = true;
            return guard(transport);
        });
        if (used || !this.requireGuard()) return client;
        client.terminate();
        return null;
    }

    async openOwned(options: Omit<OpenOwnedOptions, "env">): Promise<OpenOwnedResult> {
        if (options.params.mode === "decrypt-only") throw new TypeError("a decrypt-only open is a reader's: openReader");
        if (options.takeOver) {
            bound("answerWithinMs", options.takeOver.answerWithinMs);
            bound("releaseWithinMs", options.takeOver.releaseWithinMs);
            if (options.takeOver.decideWithinMs !== undefined) bound("decideWithinMs", options.takeOver.decideWithinMs);
        }
        return this.openHeld(options, "owner");
    }

    async openReader(options: Omit<OpenOwnedOptions, "env" | "takeOver" | "handOver" | "closeWithinMs" | "decideWithinMs">): Promise<OpenOwnedResult> {
        return this.openHeld({ ...options, params: { ...options.params, mode: "decrypt-only" } }, "reader");
    }

    private async openHeld(options: Omit<OpenOwnedOptions, "env">, role: HoldRole): Promise<OpenOwnedResult> {
        const { params } = options;
        const storeName = params.storeName;
        if (!isText(storeName)) throw new TypeError("an owned open needs a stored store (params.storeName)");
        const closeWithinMs = bound("closeWithinMs", options.closeWithinMs ?? DEFAULT_CLOSE_WITHIN_MS);
        const decideWithinMs = bound("decideWithinMs", options.decideWithinMs ?? DEFAULT_DECIDE_WITHIN_MS);
        let usable = true;
        let handing = false;
        let over = false;
        let lock: StoreLock | null = null;
        let client: StoppableCryptoPort | null = null;
        let ended!: (e: OwnershipEnd) => void;
        const endedP = new Promise<OwnershipEnd>((resolve) => (ended = resolve));
        const end = (e: OwnershipEnd) => {
            if (over) return;
            over = true;
            usable = false;
            handing = false;
            ended(e);
        };
        const confirm = async (): Promise<Confirmed> => (usable && lock !== null ? lock.confirm() : "lost");
        const guard: TransportGuard = (transport) => ({
            send: async (request, o) => {
                if (this.confirmBeforeSending()) {
                    const c = await confirm();
                    if (c === "unknown") return { ok: false, retryable: false, message: OWNERSHIP_UNKNOWN.message };
                    if (c !== "held") return { ok: false, retryable: false, message: "this context no longer owns the store: nothing was sent" };
                }
                return transport.send(request, o);
            },
        });
        const onLost = (reason: HoldLoss) => {
            usable = false;
            client?.terminate();
            end(reason);
        };
        // The control without the lock: the worker started and the store opened first.
        if (!this.lockBeforeOpen()) {
            client = options.newClient(guard);
            const early = await client.open(params);
            const taken = await this.acquire(storeName, { role, onLost });
            if (taken.status === "acquired") lock = taken.lock;
            return early.ok ? { status: "opened", store: unlocked(storeName, role, client), info: early.value, via: "free" } : { status: "open-failed", error: early.error };
        }
        const taken = role === "owner" && options.takeOver ? await this.takeOver(storeName, { ...options.takeOver, onLost }) : await this.acquire(storeName, { role, onLost });
        if (taken.status !== "acquired") return taken;
        lock = taken.lock;
        const held = lock;
        // Its clientId could not be read: nothing could ever be confirmed. Refused, before any worker starts.
        if (!held.identified && this.refuseUnidentified()) {
            await held.release();
            end("closed");
            return { status: "open-failed", error: UNIDENTIFIED };
        }
        if (held instanceof Hold) held.confirmWithinMs = closeWithinMs;
        client = this.guardedClient(options.newClient, guard);
        if (!client) {
            await held.release();
            end("closed");
            return { status: "open-failed", error: NO_GUARD };
        }
        const opened = await client.open(params);
        if (!opened.ok || !held.held) {
            if (held.held) {
                if (opened.ok) await client.close();
                await held.release();
                client.terminate();
                end("closed");
            }
            return { status: "open-failed", error: opened.ok ? ENDED_HERE : opened.error };
        }
        const port = this.guardedPort(
            () => client!,
            () => usable && held.held,
            () => handing,
            confirm,
        );
        let turn: Promise<unknown> = Promise.resolve();
        const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
            const run = turn.then(fn, fn);
            turn = run.catch(() => undefined);
            return run;
        };
        let leaving = false;
        let resumeFailed = false;
        const finishWith = async (how: OwnershipEnd): Promise<void> => {
            usable = false;
            leaving = true;
            await held.release();
            client!.terminate();
            end(how);
        };
        const clock = this.env.clock;
        if (role === "owner") {
            held.serveHandOver({
                decide: options.handOver,
                decideWithinMs,
                closeWithinMs,
                onHandingOver: (now) => {
                    handing = now && !over;
                },
                stop: () =>
                    inTurn(async () => {
                        if (over) return;
                        usable = false;
                        const closed = await within(clock, client!.close(), closeWithinMs, null);
                        // A close that did not answer: the worker cannot be trusted to have stopped writing.
                        if (closed === null) client!.terminate();
                        stoppedClient = closed === null;
                    }),
                resume: () =>
                    inTurn(async () => {
                        if (over || !held.held) return false;
                        if (stoppedClient) {
                            // The old worker was terminated: a new one, for the same store.
                            const fresh = this.guardedClient(options.newClient, guard);
                            if (!fresh) {
                                resumeFailed = true;
                                return false;
                            }
                            client = fresh;
                            stoppedClient = false;
                        }
                        const again = await client!.open(params);
                        if (!again.ok) {
                            resumeFailed = true;
                            return false;
                        }
                        usable = true;
                        return true;
                    }),
            });
        }
        let stoppedClient = false;
        void held.ended.then((how) => {
            if (how === "released" && !over && !leaving) {
                usable = false;
                client!.terminate();
                end(resumeFailed ? "hand-over-failed" : "handed-over");
            }
        });
        const store: OwnedStore = {
            storeName,
            role,
            port,
            ended: endedP,
            status: () => (over ? "ended" : handing ? "handing-over" : "owned"),
            close: () =>
                inTurn(async () => {
                    if (over || !held.held) return err<null>(ENDED_HERE);
                    usable = false;
                    const r = await client!.close();
                    await finishWith("closed");
                    return r;
                }),
            destroy: () =>
                inTurn(async () => {
                    if (role !== "owner") return err<null>({ code: "read-only", message: "a reader does not delete the store" });
                    if (over || !held.held) return err<null>(ENDED_HERE);
                    usable = false;
                    const r = await client!.destroy(storeName);
                    await finishWith("destroyed");
                    return r;
                }),
            recreate: () =>
                inTurn(async () => {
                    if (over || !held.held) return err<OpenInfo>(ENDED_HERE);
                    return client!.recreate();
                }),
        };
        return { status: "opened", store, info: opened.value, via: taken.via };
    }

    async destroy(storeName: string, newClient: ClientFactory): Promise<DestroyStoreResult> {
        if (!this.lockBeforeOpen()) {
            // The control without the lock: deleted whoever owns it.
            const client = newClient((t) => t);
            const r = await client.destroy(storeName);
            client.terminate();
            return r.ok ? { status: "destroyed" } : { status: "failed", error: r.error };
        }
        const taken = await this.acquire(storeName, {});
        return this.destroyUnder(storeName, taken, newClient);
    }

    async takeOverAndDestroy(storeName: string, newClient: ClientFactory, takeOver: TakeOverOptions): Promise<DestroyStoreResult> {
        let client: StoppableCryptoPort | null = null;
        const taken = await this.takeOver(storeName, { ...takeOver, reason: "sign-out", onLost: () => client?.terminate() });
        return this.destroyUnder(storeName, taken, (g) => (client = newClient(g)));
    }

    private async destroyUnder(storeName: string, taken: AcquireResult, newClient: ClientFactory): Promise<DestroyStoreResult> {
        if (taken.status === "unsupported" || taken.status === "declined" || taken.status === "held") return taken;
        const client = newClient((t) => t);
        try {
            const r = await client.destroy(storeName);
            return r.ok ? { status: "destroyed" } : { status: "failed", error: r.error };
        } finally {
            await taken.lock.release();
            client.terminate();
        }
    }
}

const LIFECYCLE = new Set<string>(["open", "close", "destroy", "recreate"]);
/** The one method whose `ok` carries nothing of the store (the worker's health): every other `ok` is confirmed. */
const UNCONFIRMED = new Set<string>(["health"]);
/** A confirm the lock manager could not answer (it failed, or not within the bound): nothing handed over, the hold not ended. */
const OWNERSHIP_UNKNOWN: CryptoError = {
    code: "not-open",
    message: "ownership unknown: the lock manager did not answer, so this answer was not handed over; the store is still this context's as far as it knows: retry the call, or close and open again",
};
const UNIDENTIFIED: CryptoError = { code: "store-unavailable", message: "the lock manager did not show this context's id, so ownership could never be confirmed: nothing was opened" };

/** Whether `error` is a confirm the lock manager could not answer (`not-open`, the hold NOT ended: retry), not a loss. */
export function isOwnershipUnknown(error: CryptoError): boolean {
    return error.code === "not-open" && error.message === OWNERSHIP_UNKNOWN.message;
}

const NO_GUARD: CryptoError = { code: "invalid-argument", message: "newClient must pass its transport through the guard it is given", argument: "newClient" };
const ENDED_HERE: CryptoError = { code: "not-open", message: "this context no longer has the store (another context owns it now)" };
const HANDING_OVER: CryptoError = { code: "not-open", message: "a hand-over to another context is in progress: wait for the store's end, it may still stay here" };

/** Only the control without the lock gets here: a store opened with no hold at all. */
function unlocked(storeName: string, role: HoldRole, client: StoppableCryptoPort): OwnedStore {
    return {
        storeName,
        role,
        port: client,
        ended: new Promise(() => undefined),
        status: () => "owned",
        close: () => client.close(),
        destroy: () => client.destroy(storeName),
        recreate: () => client.recreate(),
    };
}

// ---------------------------------------------------------------- the functions

const INSTANCES = new WeakMap<OwnershipEnv, StoreOwnership>();
let platformEnv: OwnershipEnv | null = null;

/** @internal The instance for an environment (the platform's when none is given). */
export function ownershipFor(env?: OwnershipEnv): StoreOwnership {
    const e = env ?? (platformEnv ??= browserOwnershipEnv());
    let o = INSTANCES.get(e);
    if (!o) INSTANCES.set(e, (o = new StoreOwnership(e)));
    return o;
}

/** Whether the lock can run here. Without it the web client refuses chat (design H9). */
export function ownershipSupport(env?: OwnershipEnv): OwnershipSupport {
    return ownershipFor(env).support();
}

/**
 * Takes a store's owner lock, then makes the client (`newClient`), then
 * opens; and keeps the order of every way out (README, "The owner lock").
 */
export function openOwned(options: OpenOwnedOptions): Promise<OpenOwnedResult> {
    return ownershipFor(options.env).openOwned(options);
}

/** A decrypt-only reader: the owner lock taken shared, then the store opened decrypt-only. */
export function openReader(options: Omit<OpenOwnedOptions, "takeOver" | "handOver" | "closeWithinMs" | "decideWithinMs">): Promise<OpenOwnedResult> {
    return ownershipFor(options.env).openReader(options);
}

/** Deletes a store this context does not have, under its owner lock: `held` (nothing deleted) while another context owns or reads it. */
export function destroyStore(storeName: string, newClient: ClientFactory, env?: OwnershipEnv): Promise<DestroyStoreResult> {
    return ownershipFor(env).destroy(storeName, newClient);
}

/** Sign-out from a tab that does not own the store: "Use here" (a steal if the owner does not answer), then the delete under the lock. */
export function takeOverAndDestroy(storeName: string, options: { readonly newClient: ClientFactory; readonly takeOver: { readonly answerWithinMs: number; readonly releaseWithinMs: number; readonly decideWithinMs?: number }; readonly env?: OwnershipEnv }): Promise<DestroyStoreResult> {
    return ownershipFor(options.env).takeOverAndDestroy(storeName, options.newClient, options.takeOver);
}

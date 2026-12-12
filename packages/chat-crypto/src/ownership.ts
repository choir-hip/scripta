// The owner lock: one writer per crypto store across the tabs, windows and
// workers of one origin (README, "The owner lock"). The driver keeps one
// machine per store inside a realm (`store-in-use`); nothing in the driver
// can see another realm, so this module does it with the Web Locks API
// (`navigator.locks`), and a `BroadcastChannel` carries the hand-over
// messages ("Use here"). The driver never takes the lock (it also runs in
// Node and in native shells): the web client takes it around its
// `CryptoWorkerClient`, with `openOwned` (which keeps the order of every
// step), or with `acquireStore` and `takeOverStore` directly.
//
// One lock per store, `chat-crypto-store:<store name>`:
//   - the owner holds it exclusive for as long as it has the store open;
//   - a decrypt-only reader holds it shared for as long as it has the
//     store open, so readers are admitted only while no owner exists (and
//     an owner only while no reader is open);
//   - `destroy()` runs under the exclusive lock.
//
// Hand-over messages, on the channel `chat-crypto-store-handover:<store name>`
// (each carries `v`, OWNERSHIP_PROTOCOL_VERSION; anything else is ignored):
//   requester -> all   { v, t: "who", id }                    who holds it?
//   holder -> all      { v, t: "here", id, tenure, role }     the answer: the hold's tenure, "owner" or "reader"
//   requester -> all   { v, t: "release", id, tenure }        asks the owner of that tenure to hand over
//   owner -> all       { v, t: "accepted", id }               it is closing; the lock follows
//   owner -> all       { v, t: "declined", id }               it keeps the store
//   holder -> all      { v, t: "stopped", tenure }            its hold was lost and its crypto side stopped
// A tenure is one hold's random id: a request naming another tenure (a
// stale one) is ignored, and a requester reads only answers to its own id.
//
// Every rule is a named method of `StoreOwnership` (or of the hold it
// makes), so a test can take one out in a subclass (README, rules table).

import { err, PORT_METHODS, type CryptoError, type CryptoPort, type OpenInfo, type OpenParams, type PortMethod, type Result } from "./port.ts";

export const OWNERSHIP_PROTOCOL_VERSION = 1;

/** The lock's name: a fixed prefix and the store's name (never the passphrase, never a product name). */
export function storeLockName(storeName: string): string {
    return `chat-crypto-store:${storeName}`;
}

/** The hand-over channel's name. */
export function handOverChannelName(storeName: string): string {
    return `chat-crypto-store-handover:${storeName}`;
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
    /**
     * Calls `fn` when this context is being unloaded (a window's `pagehide`
     * that does not keep the page), so a hold reports its loss before the
     * browser frees the lock; returns how to stop listening. Absent: not
     * reported (the browser still frees the lock).
     */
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

/** The result of trying to take a store's lock. */
export type AcquireResult =
    | { readonly status: "acquired"; readonly lock: StoreLock; readonly via: "free" | "hand-over" | "steal"; readonly previousStopped: boolean | null }
    | { readonly status: "held"; readonly holder: Holder }
    | { readonly status: "declined" }
    | { readonly status: "unsupported"; readonly missing: readonly MissingFeature[] };

/** What the owner's side does with a hand-over request (`StoreLock.serveHandOver`). */
export interface HandOverService {
    /** Whether to hand over (default: yes). The answer is the owner's: for example no while a call is in progress. */
    readonly decide?: (request: { readonly id: string }) => boolean | Promise<boolean>;
    /** Stops the crypto side before the lock goes: close the store. Must settle (bound it). */
    readonly stop: () => Promise<void>;
    /** The requester went away while the store closed: open it again and keep the lock (true), or release anyway (false). */
    readonly resume: () => Promise<boolean>;
}

/** A held lock on one store. */
export interface StoreLock {
    readonly storeName: string;
    readonly role: HoldRole;
    /** This hold's random id. */
    readonly tenure: string;
    /** True until the hold ends. */
    readonly held: boolean;
    /** Settles when the hold ends, for any reason. */
    readonly ended: Promise<HoldEnd>;
    /** Releases the lock; settles once the platform has released it. Idempotent. */
    release(): Promise<void>;
    /** Owner only: answers hand-over requests with this service (none set: every request is declined). */
    serveHandOver(service: HandOverService): void;
}

export interface AcquireOptions {
    readonly role?: HoldRole;
    /**
     * Called synchronously the moment the hold is lost (stolen, the context
     * unloading, the platform failing the lock), before anything else runs
     * and before `stopped` is posted: stop the crypto side here (terminate
     * the worker). Never called for `release()`.
     */
    readonly onLost?: (reason: HoldLoss) => void;
}

export interface TakeOverOptions {
    /** How long the holder has to answer each message (who holds it; the hand-over request). Past it, the lock is stolen. */
    readonly answerWithinMs: number;
    /** How long the owner has to close and release after accepting (and readers to finish). Past it: `held` after an acceptance, a steal otherwise. */
    readonly releaseWithinMs: number;
    readonly onLost?: (reason: HoldLoss) => void;
}

/** The page's side of the crypto worker: a port, and how to stop it for good (`CryptoWorkerClient`). */
export interface StoppableCryptoPort extends CryptoPort {
    terminate(): void;
}

/** How an owned (or read) store's hold ended. */
export type OwnershipEnd = "closed" | "destroyed" | "handed-over" | HoldLoss;

export interface OwnedStore {
    readonly storeName: string;
    readonly role: HoldRole;
    /** The port to use: every call answers `not-open` once the hold has ended (and `recreate()` never starts a worker then). */
    readonly port: CryptoPort;
    /** Settles when this context no longer has the store. */
    readonly ended: Promise<OwnershipEnd>;
    /** Closes the store, then releases the lock, then stops the worker. */
    close(): Promise<Result<null>>;
    /** Owner only: deletes the store under the lock, then releases it, then stops the worker. */
    destroy(): Promise<Result<null>>;
}

export type OpenOwnedResult =
    | { readonly status: "opened"; readonly store: OwnedStore; readonly info: OpenInfo; readonly via: "free" | "hand-over" | "steal"; readonly previousStopped: boolean | null }
    | { readonly status: "held"; readonly holder: Holder }
    | { readonly status: "declined" }
    | { readonly status: "unsupported"; readonly missing: readonly MissingFeature[] }
    /** The lock was taken and released again: the open failed (or the hold was lost while it ran). */
    | { readonly status: "open-failed"; readonly error: CryptoError };

export interface OpenOwnedOptions {
    /** The open's parameters: a stored store (`storeName`), full mode. */
    readonly params: OpenParams;
    /** A fresh client (its worker started, nothing opened). It is terminated when the hold ends. */
    readonly client: StoppableCryptoPort;
    /** "Use here": ask the current owner to hand over (and steal past the bounds), instead of answering `held`. */
    readonly takeOver?: { readonly answerWithinMs: number; readonly releaseWithinMs: number };
    /** Whether to hand over when another context asks (default: yes). */
    readonly handOver?: (request: { readonly id: string }) => boolean | Promise<boolean>;
    /** How long `close()` may take during a hand-over before the worker is terminated instead. Default 10 s. */
    readonly closeWithinMs?: number;
    readonly env?: OwnershipEnv;
}

export type DestroyStoreResult =
    | { readonly status: "destroyed" }
    | { readonly status: "failed"; readonly error: CryptoError }
    | { readonly status: "held"; readonly holder: Holder }
    | { readonly status: "unsupported"; readonly missing: readonly MissingFeature[] };

// ---------------------------------------------------------------- messages

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isText = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 256;

export type OwnershipMessage =
    | { readonly t: "who"; readonly id: string }
    | { readonly t: "here"; readonly id: string; readonly tenure: string; readonly role: HoldRole }
    | { readonly t: "release"; readonly id: string; readonly tenure: string }
    | { readonly t: "accepted"; readonly id: string }
    | { readonly t: "declined"; readonly id: string }
    | { readonly t: "stopped"; readonly tenure: string };

/** A hand-over message's shape, or null. */
export function parseOwnershipMessage(x: unknown): OwnershipMessage | null {
    if (!isObject(x) || x.v !== OWNERSHIP_PROTOCOL_VERSION) return null;
    switch (x.t) {
        case "who":
        case "accepted":
        case "declined":
            return isText(x.id) ? { t: x.t, id: x.id } : null;
        case "here":
            return isText(x.id) && isText(x.tenure) && (x.role === "owner" || x.role === "reader") ? { t: "here", id: x.id, tenure: x.tenure, role: x.role } : null;
        case "release":
            return isText(x.id) && isText(x.tenure) ? { t: "release", id: x.id, tenure: x.tenure } : null;
        case "stopped":
            return isText(x.tenure) ? { t: "stopped", tenure: x.tenure } : null;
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

// ---------------------------------------------------------------- one request to the lock manager

/**
 * One request to the lock manager, kept open by a promise this side
 * resolves. `granted` says whether the lock was given (false for an
 * `ifAvailable` miss, an aborted wait or a failure); `outcome` how the
 * request ended.
 */
interface Grant {
    readonly granted: Promise<boolean>;
    readonly outcome: Promise<"released" | "stolen" | "failed" | "not-granted">;
    /** Lets the lock go (a grant that comes after this is let go at once). */
    letGo(): void;
}

function requestLock(locks: LockManagerLike, name: string, options: LockRequestOptions): Grant {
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
    private readonly onLost: (reason: HoldLoss) => void;
    private service: HandOverService | null = null;
    /** A hand-over in progress: further requests are answered `accepted` (the store is going anyway). */
    private handingOver = false;
    private readonly unlisten: () => void;
    private readonly stopContextWatch: () => void;

    constructor(storeName: string, role: HoldRole, owner: StoreOwnership, grant: Grant, channel: ChannelLike, onLost: (reason: HoldLoss) => void) {
        this.storeName = storeName;
        this.role = role;
        this.owner = owner;
        this.grant = grant;
        this.channel = channel;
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

    /** The hold ended: bookkeeping common to every way out. */
    private finish(how: HoldEnd): boolean {
        if (!this.held) return false;
        this.held = false;
        this.owner.heldHere.delete(this.storeName);
        this.stopContextWatch();
        this.end(how);
        return true;
    }

    /** Lost: the crypto side is stopped first (synchronously), then the others are told. */
    private lose(reason: HoldLoss): void {
        if (!this.finish(reason)) return;
        try {
            this.owner.stopOnLoss(this.onLost, reason);
        } finally {
            this.grant.letGo();
            post(this.channel, { t: "stopped", tenure: this.tenure });
            this.unlisten();
            this.channel.close();
        }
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
        if (this.handingOver) {
            post(this.channel, { t: "accepted", id: m.id });
            return;
        }
        const service = this.service;
        if (!service) {
            post(this.channel, { t: "declined", id: m.id });
            return;
        }
        this.handingOver = true;
        try {
            let yes = false;
            try {
                yes = this.owner.handOverAgreed(await service.decide?.({ id: m.id }));
            } catch {
                yes = false;
            }
            if (!this.held) return;
            if (!yes) {
                post(this.channel, { t: "declined", id: m.id });
                return;
            }
            // A requester that died before its request was read left the queue: nothing is closed for it.
            if (!(await this.owner.requesterWaiting(this.storeName)) || !this.held) return;
            post(this.channel, { t: "accepted", id: m.id });
            await this.owner.handOverSteps(
                () => service.stop().catch(() => undefined),
                async () => {
                    if (!this.held) return;
                    // It died while the store closed: the store opens here again, and the lock stays.
                    if (!(await this.owner.requesterWaiting(this.storeName)) && this.held) {
                        const resumed = await service.resume().catch(() => false);
                        if (resumed && this.held) return;
                    }
                    await this.release();
                },
            );
        } finally {
            this.handingOver = false;
        }
    }
}

// ---------------------------------------------------------------- the rules

/**
 * The owner lock's rules for one environment. The free functions below
 * (`acquireStore`, `takeOverStore`, `openOwned`, `openReader`,
 * `destroyStore`) use one instance per environment.
 */
export class StoreOwnership {
    readonly env: OwnershipEnv;
    /** Stores this context holds: a second hold of the same store answers `held` by `this-context`. */
    readonly heldHere = new Set<string>();

    constructor(env: OwnershipEnv) {
        this.env = env;
    }

    /** Feature detection: without Web Locks or `BroadcastChannel`, nothing is opened (design H9: the client refuses chat). */
    support(): OwnershipSupport {
        const missing: MissingFeature[] = [];
        if (!this.env.locks) missing.push("web-locks");
        if (!this.env.openChannel) missing.push("broadcast-channel");
        return missing.length === 0 ? { supported: true } : { supported: false, missing };
    }

    /** An owner excludes everyone; readers exclude only owners. */
    protected lockMode(role: HoldRole): "exclusive" | "shared" {
        return role === "owner" ? "exclusive" : "shared";
    }

    /** Never queue unless asked: a store held elsewhere answers at once. */
    protected waitWhenHeld(): boolean {
        return false;
    }

    /** One hold of a store per context. */
    protected heldInThisContext(storeName: string): boolean {
        return this.heldHere.has(storeName);
    }

    /** A hand-over request is for this hold only if it names this hold's tenure (a stale request names an older one). */
    addressedToThisHold(requested: string, mine: string): boolean {
        return requested === mine;
    }

    /** The owner's answer is followed: only an explicit `false` (or a failure) declines. */
    handOverAgreed(answer: boolean | undefined): boolean {
        return answer ?? true;
    }

    /** Someone still waits for this lock (a requester that died has left the queue). */
    async requesterWaiting(storeName: string): Promise<boolean> {
        try {
            const q = await this.env.locks!.query();
            const name = storeLockName(storeName);
            return (q.pending ?? []).some((p) => p.name === name);
        } catch {
            return false;
        }
    }

    /** The store is closed first, the lock released after: nothing of this context writes once another may own it. */
    async handOverSteps(stop: () => Promise<void>, release: () => Promise<void>): Promise<void> {
        await stop();
        await release();
    }

    /** Lost: the caller's crypto side is stopped at once (synchronously), before the others hear of it. */
    stopOnLoss(onLost: (reason: HoldLoss) => void, reason: HoldLoss): void {
        onLost(reason);
    }

    /** After a steal, the old holders are given `answerWithinMs` to say their crypto side stopped, before this side opens. */
    protected awaitStoppedAfterSteal(): boolean {
        return true;
    }

    /** Before a steal for an unanswered request, who owns is asked again: an owner that took over meanwhile is not stolen from. */
    protected askAgainBeforeSteal(): boolean {
        return true;
    }

    /** An owner that accepted a hand-over is never stolen from: it is closing (or another requester was ahead). */
    protected stealAfterAccepted(): boolean {
        return false;
    }

    /** Every call refused once the hold ended: a stale context never reaches the store (not even `recreate()`'s new worker). */
    protected refuseAfterEnd(): boolean {
        return true;
    }

    /** The open runs under the lock (taken before, released after a failure). */
    protected lockBeforeOpen(): boolean {
        return true;
    }

    private setUp(storeName: string): { locks: LockManagerLike; channel: ChannelLike } | AcquireResult {
        if (!isText(storeName)) throw new TypeError("a store name is required");
        const support = this.support();
        if (!support.supported) return { status: "unsupported", missing: support.missing };
        if (this.heldInThisContext(storeName)) return { status: "held", holder: "this-context" };
        return { locks: this.env.locks!, channel: this.env.openChannel!(handOverChannelName(storeName)) };
    }

    /** Who holds the store's lock now, from the lock manager's own view. */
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

    private hold(storeName: string, role: HoldRole, grant: Grant, channel: ChannelLike, onLost: ((reason: HoldLoss) => void) | undefined): Hold | null {
        if (this.heldInThisContext(storeName)) {
            grant.letGo();
            channel.close();
            return null;
        }
        return new Hold(storeName, role, this, grant, channel, onLost ?? (() => undefined));
    }

    /**
     * Takes a store's lock if it is free now: exclusive for an owner, shared
     * for a decrypt-only reader. Never waits in the queue: a store held
     * elsewhere answers `held` at once.
     */
    async acquire(storeName: string, options: AcquireOptions = {}): Promise<AcquireResult> {
        const role = options.role ?? "owner";
        const ready = this.setUp(storeName);
        if ("status" in ready) return ready;
        const grant = requestLock(ready.locks, storeLockName(storeName), { mode: this.lockMode(role), ifAvailable: !this.waitWhenHeld() });
        if (!(await grant.granted)) {
            ready.channel.close();
            return { status: "held", holder: await this.holderOf(storeName) };
        }
        const lock = this.hold(storeName, role, grant, ready.channel, options.onLost);
        return lock ? { status: "acquired", lock, via: "free", previousStopped: null } : { status: "held", holder: "this-context" };
    }

    /**
     * "Use here": the store's lock for this context as owner. Free: taken.
     * Held by an owner that answers: it is asked to hand over; it closes
     * the store, then releases, and the lock comes here (`hand-over`), or
     * it declines (`declined`). An owner that does not answer within
     * `answerWithinMs`, or readers still open after `releaseWithinMs`, lose
     * the lock to a steal (`steal`), after which this waits up to
     * `answerWithinMs` for the old holders to say their crypto side stopped
     * (`previousStopped`). An owner that accepted is never stolen from:
     * past `releaseWithinMs` the answer is `held`.
     */
    async takeOver(storeName: string, options: TakeOverOptions): Promise<AcquireResult> {
        const first = await this.acquire(storeName, { onLost: options.onLost });
        if (first.status !== "held" || first.holder === "this-context") return first;
        const ready = this.setUp(storeName);
        if ("status" in ready) return ready;
        const { locks, channel } = ready;
        const clock = this.env.clock;
        const name = storeLockName(storeName);
        const id = this.env.randomId();
        const tenures = new Set<string>();
        /** The ids of this side's "who" messages. */
        const asks = new Set<string>();
        const stopped = new Set<string>();
        const inbox: OwnershipMessage[] = [];
        let wake: () => void = () => undefined;
        const listener = (event: { readonly data: unknown }) => {
            const m = parseOwnershipMessage(event.data);
            if (!m) return;
            if (m.t === "here" && asks.has(m.id)) tenures.add(m.tenure);
            if (m.t === "stopped") stopped.add(m.tenure);
            inbox.push(m);
            wake();
        };
        channel.addEventListener("message", listener);
        // Waits until `want` answers (checked on every message and on the grant), or `ms` passed (null).
        const until = <T>(want: () => T | null, ms: number): Promise<T | null> =>
            new Promise<T | null>((resolve) => {
                const now = want();
                if (now !== null) return resolve(now);
                const timer = clock.setTimeout(() => {
                    wake = () => undefined;
                    resolve(null);
                }, ms);
                wake = () => {
                    const v = want();
                    if (v === null) return;
                    wake = () => undefined;
                    clock.clearTimeout(timer);
                    resolve(v);
                };
            });
        const finish = (r: AcquireResult): AcquireResult => {
            channel.removeEventListener("message", listener);
            if (r.status !== "acquired") channel.close();
            return r;
        };
        const done = (grant: Grant, via: "hand-over" | "free" | "steal", previousStopped: boolean | null): AcquireResult => {
            channel.removeEventListener("message", listener);
            const lock = this.hold(storeName, "owner", grant, channel, options.onLost);
            return lock ? { status: "acquired", lock, via, previousStopped } : { status: "held", holder: "this-context" };
        };

        // In the queue from here on: the owner sees a requester waiting, and the lock comes straight here when it is let go.
        const abort = new AbortController();
        const queued = requestLock(locks, name, { mode: "exclusive", signal: abort.signal });
        let grantedNow = false;
        let wanted = true;
        void queued.granted.then((yes) => {
            if (!yes) return;
            if (!wanted) return queued.letGo();
            grantedNow = true;
            wake();
        });
        const giveUp = () => {
            wanted = false;
            abort.abort();
            queued.letGo();
        };

        type Here = Extract<OwnershipMessage, { t: "here" }>;
        const ownerAnswer = (askId: string) => inbox.find((m): m is Here => m.t === "here" && m.id === askId && m.role === "owner") ?? null;
        const ask = (askId: string): Promise<"granted" | Here | null> => {
            asks.add(askId);
            post(channel, { t: "who", id: askId });
            return until<"granted" | Here>(() => (grantedNow ? "granted" : ownerAnswer(askId)), options.answerWithinMs);
        };
        const owner = await ask(id);
        if (owner === "granted") return done(queued, "free", null);
        if (owner !== null) {
            post(channel, { t: "release", id, tenure: owner.tenure });
            const reply = await until<"granted" | "declined" | "accepted">(
                () => (grantedNow ? "granted" : inbox.some((m) => m.t === "declined" && m.id === id) ? "declined" : inbox.some((m) => m.t === "accepted" && m.id === id) ? "accepted" : null),
                options.answerWithinMs,
            );
            if (reply === "granted") return done(queued, "hand-over", null);
            if (reply === "declined") {
                giveUp();
                return finish({ status: "declined" });
            }
            if (reply === "accepted") {
                const got = await until(() => (grantedNow ? true : null), options.releaseWithinMs);
                if (got || grantedNow) return done(queued, "hand-over", null);
                if (!this.stealAfterAccepted()) {
                    giveUp();
                    return finish({ status: "held", holder: await this.holderOf(storeName) });
                }
            }
            if (reply === null && this.askAgainBeforeSteal()) {
                // The owner that answered may have handed over to someone else since (it could not answer then): a new owner is not stolen from.
                const now = await ask(this.env.randomId());
                if (now === "granted") return done(queued, "free", null);
                if (now !== null && now.tenure !== owner.tenure) {
                    giveUp();
                    return finish({ status: "held", holder: "owner" });
                }
            }
        } else if ((await this.holderOf(storeName)) === "readers") {
            // Readers are short-lived: they get their time first.
            const got = await until(() => (grantedNow ? true : null), options.releaseWithinMs);
            if (got) return done(queued, "free", null);
        }
        if (grantedNow) return done(queued, "free", null);
        // Nobody answered in time: steal. The old holders' loss fires; they stop their crypto side and say so.
        giveUp();
        const stolen = requestLock(locks, name, { mode: "exclusive", steal: true });
        if (!(await stolen.granted)) return finish({ status: "held", holder: await this.holderOf(storeName) });
        const known = [...tenures];
        if (known.length === 0 || !this.awaitStoppedAfterSteal()) return done(stolen, "steal", known.length === 0 ? null : known.every((t) => stopped.has(t)));
        const all = await until(() => (known.every((t) => stopped.has(t)) ? true : null), options.answerWithinMs);
        return done(stolen, "steal", all === true);
    }

    /** The port, refusing every call once `open()` is false. */
    protected guardedPort(client: CryptoPort, open: () => boolean): CryptoPort {
        const refuse = this.refuseAfterEnd();
        const port = {} as Record<PortMethod, (...args: unknown[]) => Promise<Result<unknown>>>;
        for (const method of PORT_METHODS) {
            port[method] = (...args: unknown[]) => {
                if (refuse && !open()) return Promise.resolve(err(ENDED_HERE));
                return (client[method] as (...a: unknown[]) => Promise<Result<unknown>>).apply(client, args);
            };
        }
        return port as unknown as CryptoPort;
    }

    /** See `openOwned`. */
    async openOwned(options: Omit<OpenOwnedOptions, "env">): Promise<OpenOwnedResult> {
        if (options.params.mode === "decrypt-only") throw new TypeError("a decrypt-only open is a reader's: openReader");
        return this.openHeld(options, "owner");
    }

    /** See `openReader`. */
    async openReader(options: Omit<OpenOwnedOptions, "env" | "takeOver" | "handOver" | "closeWithinMs">): Promise<OpenOwnedResult> {
        return this.openHeld({ ...options, params: { ...options.params, mode: "decrypt-only" } }, "reader");
    }

    private async openHeld(options: Omit<OpenOwnedOptions, "env">, role: HoldRole): Promise<OpenOwnedResult> {
        const { client, params } = options;
        const storeName = params.storeName;
        if (!isText(storeName)) throw new TypeError("an owned open needs a stored store (params.storeName)");
        let usable = true;
        let over = false;
        let ended!: (e: OwnershipEnd) => void;
        const endedP = new Promise<OwnershipEnd>((resolve) => (ended = resolve));
        const end = (e: OwnershipEnd) => {
            if (over) return;
            over = true;
            usable = false;
            ended(e);
        };
        const onLost = (reason: HoldLoss) => {
            // Refused first, then the worker stopped: nothing of this context reaches the store after this.
            usable = false;
            client.terminate();
            end(reason);
        };
        // The control without the lock: the store opened first, the lock taken (or not) after.
        const early = this.lockBeforeOpen() ? null : await client.open(params);
        const taken = role === "owner" && options.takeOver ? await this.takeOver(storeName, { ...options.takeOver, onLost }) : await this.acquire(storeName, { role, onLost });
        if (taken.status !== "acquired") {
            if (early?.ok) return { status: "opened", store: unlocked(storeName, role, client), info: early.value, via: "free", previousStopped: null };
            return taken;
        }
        const lock = taken.lock;
        const opened = early ?? (await client.open(params));
        if (!opened.ok || !lock.held) {
            if (lock.held) {
                if (opened.ok) await client.close();
                await lock.release();
                client.terminate();
                end("closed");
            }
            return { status: "open-failed", error: opened.ok ? ENDED_HERE : opened.error };
        }
        const port = this.guardedPort(client, () => usable && lock.held);
        // Lifecycle steps of the owned store (close, destroy, a hand-over's stop and resume) take turns.
        let turn: Promise<unknown> = Promise.resolve();
        const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
            const run = turn.then(fn, fn);
            turn = run.catch(() => undefined);
            return run;
        };
        /** Set when this side lets the lock go itself (close, destroy): its release is not a hand-over. */
        let leaving = false;
        const finishWith = async (how: OwnershipEnd): Promise<void> => {
            usable = false;
            leaving = true;
            await lock.release();
            client.terminate();
            end(how);
        };
        const clock = this.env.clock;
        if (role === "owner") {
            lock.serveHandOver({
                decide: options.handOver,
                stop: () =>
                    inTurn(async () => {
                        if (over) return;
                        usable = false;
                        const closed = await within(clock, client.close(), options.closeWithinMs ?? 10_000, null);
                        // A close that did not answer: the worker cannot be trusted to have stopped writing.
                        if (closed === null) client.terminate();
                    }),
                resume: () =>
                    inTurn(async () => {
                        if (over || !lock.held) return false;
                        const again = await client.open(params);
                        if (!again.ok) return false;
                        usable = true;
                        return true;
                    }),
            });
        }
        void lock.ended.then((how) => {
            if (how === "released" && !over && !leaving) {
                // Released by a hand-over (not by close or destroy here).
                usable = false;
                client.terminate();
                end("handed-over");
            }
        });
        const store: OwnedStore = {
            storeName,
            role,
            port,
            ended: endedP,
            close: () =>
                inTurn(async () => {
                    if (over || !lock.held) return err<null>(ENDED_HERE);
                    usable = false;
                    const r = await client.close();
                    await finishWith("closed");
                    return r;
                }),
            destroy: () =>
                inTurn(async () => {
                    if (role !== "owner") return err<null>({ code: "read-only", message: "a reader does not delete the store" });
                    if (over || !lock.held) return err<null>(ENDED_HERE);
                    usable = false;
                    const r = await client.destroy(storeName);
                    await finishWith("destroyed");
                    return r;
                }),
        };
        return { status: "opened", store, info: opened.value, via: taken.via, previousStopped: taken.previousStopped };
    }

    /** See `destroyStore`. */
    async destroy(storeName: string, client: StoppableCryptoPort): Promise<DestroyStoreResult> {
        if (!this.lockBeforeOpen()) {
            const r = await client.destroy(storeName);
            return r.ok ? { status: "destroyed" } : { status: "failed", error: r.error };
        }
        const taken = await this.acquire(storeName, { onLost: () => client.terminate() });
        if (taken.status === "unsupported") return taken;
        if (taken.status !== "acquired") return { status: "held", holder: taken.status === "held" ? taken.holder : "unknown" };
        try {
            const r = await client.destroy(storeName);
            return r.ok ? { status: "destroyed" } : { status: "failed", error: r.error };
        } finally {
            await taken.lock.release();
        }
    }
}

const ENDED_HERE: CryptoError = { code: "not-open", message: "this context no longer has the store (another context owns it now)" };

/** Only the control without the lock gets here: a store opened with no hold at all. */
function unlocked(storeName: string, role: HoldRole, client: StoppableCryptoPort): OwnedStore {
    return {
        storeName,
        role,
        port: client,
        ended: new Promise(() => undefined),
        close: () => client.close(),
        destroy: () => client.destroy(storeName),
    };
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

// ---------------------------------------------------------------- the functions

const INSTANCES = new WeakMap<OwnershipEnv, StoreOwnership>();
let platformEnv: OwnershipEnv | null = null;

/** The instance for an environment (the platform's when none is given). */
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

/** `StoreOwnership.acquire`, for the platform's environment (or `env`). */
export function acquireStore(storeName: string, options: AcquireOptions & { readonly env?: OwnershipEnv } = {}): Promise<AcquireResult> {
    return ownershipFor(options.env).acquire(storeName, options);
}

/** `StoreOwnership.takeOver` ("Use here"), for the platform's environment (or `env`). */
export function takeOverStore(storeName: string, options: TakeOverOptions & { readonly env?: OwnershipEnv }): Promise<AcquireResult> {
    return ownershipFor(options.env).takeOver(storeName, options);
}

/**
 * Takes a store's lock, then opens it, in that order; and on every way out
 * the order the lifecycle needs:
 *
 * - asked to hand over (and agreeing): calls refused, `close()` (bounded by
 *   `closeWithinMs`; past it the worker is terminated), then the lock
 *   released, then the worker terminated;
 * - lost (stolen, the context unloading): the worker terminated at once,
 *   before the new holder is told, and every later call refused;
 * - `close()` / `destroy()`: the store closed (or deleted) under the lock,
 *   then the lock released, then the worker terminated.
 */
export function openOwned(options: OpenOwnedOptions): Promise<OpenOwnedResult> {
    return ownershipFor(options.env).openOwned(options);
}

/**
 * A decrypt-only reader: the store's lock taken shared, then the store
 * opened decrypt-only. Admitted only while no owner holds the store (and
 * an owner only while no reader is open), so a reader's open never
 * overlaps an owner's open or a destroy. Readers do not hand over: an
 * owner's "Use here" gives them `releaseWithinMs`, then steals.
 */
export function openReader(options: Omit<OpenOwnedOptions, "takeOver" | "handOver" | "closeWithinMs">): Promise<OpenOwnedResult> {
    return ownershipFor(options.env).openReader(options);
}

/**
 * Deletes a store this context does not have open (sign-out from a tab
 * that is not the owner, a store found incomplete): under the store's
 * exclusive lock, so never while another context owns or reads it. Held
 * elsewhere: `held`, and nothing is deleted (ask the owner to hand over,
 * or to sign out itself). An owner deletes its own with `OwnedStore.destroy()`.
 */
export function destroyStore(storeName: string, client: StoppableCryptoPort, env?: OwnershipEnv): Promise<DestroyStoreResult> {
    return ownershipFor(env).destroy(storeName, client);
}

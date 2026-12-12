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
//   requester -> all   { v, t: "release", id, tenure }            asks the owner of that tenure to hand over
//   owner -> all       { v, t: "deciding", id, withinMs }         its answer comes within withinMs
//   owner -> all       { v, t: "accepted", id, closeWithinMs }    it is closing (within closeWithinMs); the lock follows
//   owner -> all       { v, t: "declined", id }                   it keeps the store
//   owner -> all       { v, t: "busy", id }                       another hand-over is in progress
// A requester holds `chat-crypto-store-request:<store>:<id>` while it asks:
// the owner hands over only while that context both holds it and waits in
// the owner lock's queue (`navigator.locks.query()`'s `clientId`), so a
// forged or stale request, or one whose requester died, closes nothing.

import { err, PORT_METHODS, type CryptoError, type CryptoPort, type OpenInfo, type OpenParams, type PortMethod, type Result } from "./port.ts";
import type { CryptoTransport } from "./transport.ts";

export const OWNERSHIP_PROTOCOL_VERSION = 2;

/** The smallest bound accepted: a bound of 0 would steal from every owner before it could answer. */
export const MIN_BOUND_MS = 100;
/** Added to the owner's close bound when a requester waits for the lock after `accepted`. */
export const RELEASE_MARGIN_MS = 2_000;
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

/** The result of trying to take a store's lock. */
export type AcquireResult =
    | { readonly status: "acquired"; readonly lock: StoreLock; readonly via: "free" | "hand-over" | "steal" }
    | { readonly status: "held"; readonly holder: Holder }
    | { readonly status: "declined" }
    | { readonly status: "unsupported"; readonly missing: readonly MissingFeature[] };

/** What the owner's side does with a hand-over request (`StoreLock.serveHandOver`). */
export interface HandOverService {
    /** Whether to hand over (default: yes). A promise is bounded by `decideWithinMs` (past it: no). */
    readonly decide?: (request: { readonly id: string }) => boolean | Promise<boolean>;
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

/** A held lock on one store. */
export interface StoreLock {
    readonly storeName: string;
    readonly role: HoldRole;
    readonly tenure: string;
    readonly held: boolean;
    readonly ended: Promise<HoldEnd>;
    /** Whether this context still holds the lock in the lock manager's own view (an owner's `clientId`). */
    confirm(): Promise<boolean>;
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
    readonly onLost?: (reason: HoldLoss) => void;
}

/** The page's side of the crypto worker: a port, and how to stop it for good (`CryptoWorkerClient`). */
export interface StoppableCryptoPort extends CryptoPort {
    terminate(): void;
}

/** Wraps the client's transport so nothing is sent once this context no longer owns the store. */
export type TransportGuard = (transport: CryptoTransport) => CryptoTransport;

/** Makes a client (and its worker), called only once the lock is held. Pass the guard's transport to it. */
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
    | { readonly status: "held"; readonly holder: Holder }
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
    /** Whether to hand over when another context asks (default: yes). */
    readonly handOver?: (request: { readonly id: string }) => boolean | Promise<boolean>;
    /** Bound on `handOver` (default 30 s; past it: no). */
    readonly decideWithinMs?: number;
    /** Bound on `close()` during a hand-over (default 10 s; past it the worker is terminated). */
    readonly closeWithinMs?: number;
    readonly env?: OwnershipEnv;
}

export type DestroyStoreResult =
    | { readonly status: "destroyed" }
    | { readonly status: "failed"; readonly error: CryptoError }
    | { readonly status: "held"; readonly holder: Holder }
    | { readonly status: "declined" }
    | { readonly status: "unsupported"; readonly missing: readonly MissingFeature[] };

// ---------------------------------------------------------------- messages

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isText = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 256;
const isMs = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 3_600_000;

export type OwnershipMessage =
    | { readonly t: "who"; readonly id: string }
    | { readonly t: "here"; readonly id: string; readonly tenure: string; readonly role: HoldRole }
    | { readonly t: "release"; readonly id: string; readonly tenure: string }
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
            return isText(x.id) ? { t: x.t, id: x.id } : null;
        case "here":
            return isText(x.id) && isText(x.tenure) && (x.role === "owner" || x.role === "reader") ? { t: "here", id: x.id, tenure: x.tenure, role: x.role } : null;
        case "release":
            return isText(x.id) && isText(x.tenure) ? { t: "release", id: x.id, tenure: x.tenure } : null;
        case "deciding":
            return isText(x.id) && isMs(x.withinMs) ? { t: "deciding", id: x.id, withinMs: x.withinMs } : null;
        case "accepted":
            return isText(x.id) && isMs(x.closeWithinMs) ? { t: "accepted", id: x.id, closeWithinMs: x.closeWithinMs } : null;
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

function bound(name: string, ms: unknown): number {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < MIN_BOUND_MS) throw new RangeError(`${name} must be a number of milliseconds, at least ${MIN_BOUND_MS}`);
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

    async confirm(): Promise<boolean> {
        if (!this.held) return false;
        if (this.clientId === null || !this.owner.confirmBeforeSending()) return this.held;
        try {
            const q = await this.owner.env.locks!.query();
            const name = storeLockName(this.storeName);
            return this.held && (q.held ?? []).some((h) => h.name === name && h.mode === "exclusive" && h.clientId === this.clientId);
        } catch {
            return false;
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
            if (!(await this.owner.requesterWaiting(this.storeName, m.id)) || !this.held) return;
            const yes = await this.decide(service, m.id);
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
    private async decide(service: HandOverService, id: string): Promise<boolean> {
        let raw: boolean | Promise<boolean> | undefined;
        try {
            raw = service.decide?.({ id });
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

    /** This context's `clientId` as the lock manager shows it, for an exclusive hold just granted. */
    private async ownClientId(storeName: string, role: HoldRole): Promise<string | null> {
        if (role !== "owner") return null;
        try {
            const q = await this.env.locks!.query();
            return (q.held ?? []).find((h) => h.name === storeLockName(storeName) && h.mode === "exclusive")?.clientId ?? null;
        } catch {
            return null;
        }
    }

    private async hold(storeName: string, role: HoldRole, grant: Grant, channel: ChannelLike, onLost: ((reason: HoldLoss) => void) | undefined): Promise<Hold | null> {
        if (this.heldInThisContext(storeName)) {
            grant.letGo();
            channel.close();
            return null;
        }
        this.heldHere.add(storeName);
        const clientId = await this.ownClientId(storeName, role);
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
            post(channel, { t: "release", id, tenure: owner.tenure });
            let answer = await until(() => answerNow() ?? (reply("deciding") ? "deciding" : null), answerMs);
            if (answer === "deciding" && this.waitForDecision()) {
                const decideMs = Math.min(reply("deciding")!.withinMs, decideCap) + answerMs;
                answer = await until(answerNow, decideMs);
            }
            if (answer === "granted") return done(queued, "hand-over");
            if (answer === "declined" || answer === "busy") {
                giveUp();
                return finish(answer === "declined" ? { status: "declined" } : { status: "held", holder: "owner" });
            }
            if (answer === "accepted") {
                const waitMs = this.waitForOwnersClose(reply("accepted")!.closeWithinMs, releaseMs);
                const got = await until(() => (grantedNow ? true : null), waitMs);
                if (got || grantedNow) return done(queued, "hand-over");
                if (!this.stealAfterAccepted()) {
                    giveUp();
                    return finish({ status: "held", holder: await this.holderOf(storeName) });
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

    /** The port, refusing lifecycle calls, every call once the hold ended, and ciphertext not confirmed as the owner's. */
    private guardedPort(client: () => CryptoPort, open: () => boolean, handingOver: () => boolean, confirm: () => Promise<boolean>): CryptoPort {
        const refuse = this.refuseAfterEnd();
        const port = {} as Record<PortMethod, (...args: unknown[]) => Promise<Result<unknown>>>;
        for (const method of PORT_METHODS) {
            port[method] = async (...args: unknown[]) => {
                if (refuse && LIFECYCLE.has(method)) return err({ code: "invalid-argument", message: `use the owned store's own ${method}()`, argument: "method" });
                if (refuse && !open()) return err(handingOver() ? HANDING_OVER : ENDED_HERE);
                const r = await (client()[method] as (...a: unknown[]) => Promise<Result<unknown>>).apply(client(), args);
                if (r.ok && SENDS.has(method) && !(await confirm())) return err(ENDED_HERE);
                return r;
            };
        }
        return port as unknown as CryptoPort;
    }

    async openOwned(options: Omit<OpenOwnedOptions, "env">): Promise<OpenOwnedResult> {
        if (options.params.mode === "decrypt-only") throw new TypeError("a decrypt-only open is a reader's: openReader");
        if (options.takeOver) {
            bound("answerWithinMs", options.takeOver.answerWithinMs);
            bound("releaseWithinMs", options.takeOver.releaseWithinMs);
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
        const confirm = async () => usable && lock !== null && (await lock.confirm());
        const guard: TransportGuard = (transport) => ({
            send: async (request, o) => {
                if (this.confirmBeforeSending() && !(await confirm())) return { ok: false, retryable: false, message: "this context no longer owns the store: nothing was sent" };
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
        client = options.newClient(guard);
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
                            client = options.newClient(guard);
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
        const taken = await this.takeOver(storeName, { ...takeOver, onLost: () => client?.terminate() });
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
/** Methods whose `ok` carries what the caller sends (a room event's ciphertext). */
const SENDS = new Set<string>(["encryptRoomEvent"]);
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

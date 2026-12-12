// An in-memory double of one origin's Web Locks API and BroadcastChannel,
// shared by several "contexts" (tabs, windows, workers), for the owner
// lock's Node tests. It follows the specification where the owner lock
// depends on it:
//
// - `request(name, { mode, ifAvailable, steal, signal }, callback)`: the
//   callback runs in a later task with the lock (or with null for an
//   `ifAvailable` miss); the lock is held until the callback's promise
//   settles, and the request's promise settles with it. Requests are
//   granted in queue order (FIFO per name): an exclusive request waits for
//   every holder; shared requests at the head are granted together; a
//   request behind a waiting one waits too.
// - `steal`: every holder of the name loses the lock, its request's
//   promise rejecting with an AbortError (delivered to its context as a
//   task, which a test may hold back, as a busy or frozen tab would), and
//   the stealer is granted at once.
// - `signal`: an aborted wait leaves the queue and rejects with AbortError.
// - `query()`: what is held and pending, with each context's id.
// - A context that dies (`kill()`, a crash or a closed tab) loses its
//   locks and its place in the queue at once, its channels close, and none
//   of its callbacks or promises ever settle again.
// - A context can be BLOCKED (`block()`: a busy main thread, a frozen tab, a
//   paused worker): every task meant for it (a lock callback, a steal
//   notice, a message, one of its timers) waits until `unblock()`, in
//   order, while every other context runs on.
// - `failHeld(ctx, name)`: the platform fails a held lock (its request
//   rejects with an error that is not an AbortError).
//
// `journal` records, in one order, the steals and deaths here and every
// step the store double (owner-rig.ts) records; `waitFor(pred)` settles
// once `pred()` holds, checked after every task: an event, not a count of
// turns, so a wait for something that never comes leaves the loop idle and
// `bounded` fails the test.
//
// BroadcastChannel: a message goes to every other open channel of the same
// name (never to the one that posted it), structured-cloned, in order per
// receiver, each delivery a task. `hub.policy` can drop or hold any
// delivery; `release()` delivers the held ones in order.

import type { ChannelLike, LockLike, LockManagerLike, LockRequestOptions, OwnershipClock, OwnershipEnv } from "../../src/ownership.ts";

const abortError = (message: string) => Object.assign(new Error(message), { name: "AbortError" });

interface Request {
    readonly name: string;
    readonly mode: "exclusive" | "shared";
    readonly ctx: Context;
    readonly callback: (lock: LockLike | null) => unknown;
    readonly resolve: (v: unknown) => void;
    readonly reject: (e: unknown) => void;
    stolen: boolean;
}

export type Delivery = "deliver" | "drop" | "hold";

export interface Envelope {
    readonly from: string;
    readonly to: string;
    readonly name: string;
    readonly data: unknown;
}

/** One origin (and storage partition): its locks and its channels. */
export class Origin {
    private readonly held = new Map<string, Request[]>();
    private readonly queue = new Map<string, Request[]>();
    readonly channels = new Set<Channel>();
    /** Decides each channel delivery (default: deliver). */
    policy: (e: Envelope) => Delivery = () => "deliver";
    /** Decides when a stolen holder hears of it (default: at once, as a task). */
    stealNotice: (ctx: string) => Delivery = () => "deliver";
    private readonly heldBack: Array<() => void> = [];
    private readonly heldNotices: Array<() => void> = [];
    /** Every message posted, for assertions. */
    readonly posted: Envelope[] = [];
    readonly contexts = new Map<string, Context>();
    /** Steals, deaths and the store's steps, in one order. */
    readonly journal: string[] = [];
    private readonly watchers = new Set<() => void>();
    private checking = false;

    readonly clock: OwnershipClock;

    constructor(clock: OwnershipClock) {
        this.clock = clock;
    }

    context(id: string): Context {
        const c = new Context(this, id);
        this.contexts.set(id, c);
        return c;
    }

    /** Delivers the held channel messages, in order. */
    release(): void {
        for (const d of this.heldBack.splice(0)) d();
    }

    /** Delivers the held steal notices. */
    releaseNotices(): void {
        for (const d of this.heldNotices.splice(0)) d();
    }

    get holdingMessages(): number {
        return this.heldBack.length;
    }

    get holdingNotices(): number {
        return this.heldNotices.length;
    }

    /** The contexts holding `name`, with their modes. */
    holders(name: string): Array<{ ctx: string; mode: string }> {
        return (this.held.get(name) ?? []).map((r) => ({ ctx: r.ctx.id, mode: r.mode }));
    }

    pending(name: string): string[] {
        return (this.queue.get(name) ?? []).map((r) => r.ctx.id);
    }

    task(ctx: Context, fn: () => void): void {
        if (ctx.blocked) {
            ctx.waiting.push(fn);
            return;
        }
        setImmediate(() => {
            if (!ctx.alive || ctx.closing) return;
            if (ctx.blocked) {
                ctx.waiting.push(fn);
                return;
            }
            fn();
            this.changed();
        });
    }

    note(entry: string): void {
        this.journal.push(entry);
        this.changed();
    }

    /** Something may have changed: the watchers look, once the promise callbacks it set off have run. */
    changed(): void {
        if (this.checking || this.watchers.size === 0) return;
        this.checking = true;
        setImmediate(() => {
            this.checking = false;
            for (const w of [...this.watchers]) w();
        });
    }

    /** Settles once `pred()` holds (looked at after every task of the origin and every journal entry). */
    waitFor(pred: () => boolean): Promise<void> {
        if (pred()) return Promise.resolve();
        return new Promise((resolve) => {
            const w = () => {
                if (!pred()) return;
                this.watchers.delete(w);
                resolve();
            };
            this.watchers.add(w);
            this.changed();
        });
    }

    /** The platform fails `ctx`'s hold of `name`. */
    failHeld(ctx: string, name: string): void {
        const held = this.held.get(name) ?? [];
        for (const h of held.filter((r) => r.ctx.id === ctx)) {
            held.splice(held.indexOf(h), 1);
            h.stolen = true;
            this.task(h.ctx, () => h.reject(Object.assign(new Error("the lock failed"), { name: "UnknownError" })));
        }
        this.process(name);
    }

    request(ctx: Context, name: string, options: LockRequestOptions, callback: (lock: LockLike | null) => unknown): Promise<unknown> {
        if (!ctx.alive) return new Promise(() => undefined);
        const mode = options.mode ?? "exclusive";
        if (options.steal && (options.ifAvailable || mode !== "exclusive" || options.signal)) {
            return Promise.reject(Object.assign(new Error("steal needs an exclusive request without ifAvailable or signal"), { name: "NotSupportedError" }));
        }
        if (options.signal?.aborted) return Promise.reject(abortError("aborted before the request"));
        return new Promise((resolve, reject) => {
            const r: Request = { name, mode, ctx, callback, resolve, reject, stolen: false };
            if (options.steal) {
                this.note(`steal ${name} by ${ctx.id} from ${(this.held.get(name) ?? []).map((h) => h.ctx.id).join(",") || "nobody"}`);
                for (const h of this.held.get(name) ?? []) {
                    h.stolen = true;
                    const notify = () => this.task(h.ctx, () => h.reject(abortError("Lock broken by another request with the 'steal' option.")));
                    if (this.stealNotice(h.ctx.id) === "hold") this.heldNotices.push(notify);
                    else notify();
                }
                this.held.set(name, []);
                this.grant(r);
                return;
            }
            if (options.ifAvailable) {
                if (this.grantable(r, true)) this.grant(r);
                else
                    this.task(ctx, () => {
                        Promise.resolve()
                            .then(() => callback(null))
                            .then(resolve, reject);
                    });
                return;
            }
            const q = this.queue.get(name) ?? [];
            q.push(r);
            this.queue.set(name, q);
            options.signal?.addEventListener("abort", () => {
                const at = q.indexOf(r);
                if (at < 0) return;
                q.splice(at, 1);
                reject(abortError("the wait was aborted"));
                this.process(name);
            });
            this.process(name);
        });
    }

    private grantable(r: Request, ifAvailable: boolean): boolean {
        const held = this.held.get(r.name) ?? [];
        const q = this.queue.get(r.name) ?? [];
        if (ifAvailable && q.length > 0) return false;
        if (r.mode === "exclusive") return held.length === 0;
        return held.every((h) => h.mode === "shared");
    }

    private process(name: string): void {
        const q = this.queue.get(name) ?? [];
        while (q.length > 0) {
            const head = q[0]!;
            const held = this.held.get(name) ?? [];
            const ok = head.mode === "exclusive" ? held.length === 0 : held.every((h) => h.mode === "shared");
            if (!ok) break;
            q.shift();
            this.grant(head);
        }
    }

    private grant(r: Request): void {
        const held = this.held.get(r.name) ?? [];
        held.push(r);
        this.held.set(r.name, held);
        this.task(r.ctx, () => {
            let result: Promise<unknown>;
            try {
                result = Promise.resolve(r.callback({ name: r.name, mode: r.mode }));
            } catch (e) {
                result = Promise.reject(e);
            }
            result.then(
                (v) => this.letGo(r, () => r.resolve(v)),
                (e: unknown) => this.letGo(r, () => r.reject(e)),
            );
        });
    }

    private letGo(r: Request, settle: () => void): void {
        if (!r.ctx.alive) return;
        if (!r.stolen) {
            const held = this.held.get(r.name) ?? [];
            const at = held.indexOf(r);
            if (at >= 0) held.splice(at, 1);
            settle();
            this.process(r.name);
        }
    }

    query(): { held: Array<{ name: string; mode: string; clientId: string }>; pending: Array<{ name: string; mode: string; clientId: string }> } {
        const flat = (m: Map<string, Request[]>) => [...m.values()].flat().map((r) => ({ name: r.name, mode: r.mode, clientId: r.ctx.id }));
        return { held: flat(this.held), pending: flat(this.queue) };
    }

    /** The context is gone: its locks and queue places go with it, at once. */
    drop(ctx: Context): void {
        this.note(`${ctx.id}:gone`);
        for (const [name, held] of this.held) {
            this.held.set(
                name,
                held.filter((r) => r.ctx !== ctx),
            );
        }
        for (const q of this.queue.values()) {
            for (let i = q.length - 1; i >= 0; i--) if (q[i]!.ctx === ctx) q.splice(i, 1);
        }
        for (const ch of [...this.channels]) if (ch.ctx === ctx) ch.close();
        for (const name of new Set([...this.held.keys(), ...this.queue.keys()])) this.process(name);
    }

    deliver(from: Channel, data: unknown): void {
        if (!from.ctx.alive || from.closed) return;
        for (const to of this.channels) {
            if (to === from || to.name !== from.name) continue;
            const e: Envelope = { from: from.ctx.id, to: to.ctx.id, name: from.name, data: structuredClone(data) };
            this.posted.push(e);
            const send = () => this.task(to.ctx, () => to.receive(e.data));
            const how = this.policy(e);
            if (how === "drop") continue;
            if (how === "hold") this.heldBack.push(send);
            else send();
        }
    }
}

export class Context {
    alive = true;
    /** `self.close()` was called: no further task runs; it dies once the current task (and its promise callbacks) ends. */
    closing = false;
    blocked = false;
    /** Tasks that came while blocked. */
    readonly waiting: Array<() => void> = [];
    private readonly deaths: Array<() => void> = [];
    private readonly timers = new Set<object>();
    private ending: Array<() => void> = [];
    private n = 0;
    readonly env: OwnershipEnv;
    readonly locks: LockManagerLike;

    readonly origin: Origin;
    readonly id: string;

    constructor(origin: Origin, id: string) {
        this.origin = origin;
        this.id = id;
        this.locks = {
            request: (name, options, callback) => origin.request(this, name, options, callback),
            query: async () => origin.query(),
        };
        this.env = {
            locks: this.locks,
            openChannel: (name) => new Channel(origin, this, name),
            // Its timers fire as its own tasks (held while it is blocked); a timer cleared after its task was queued does not run (HTML's map of active timers).
            clock: {
                setTimeout: (fn, ms) => {
                    const id = { inner: null as unknown };
                    this.timers.add(id);
                    id.inner = origin.clock.setTimeout(
                        () =>
                            origin.task(this, () => {
                                if (this.timers.delete(id)) fn();
                            }),
                        ms,
                    );
                    return id;
                },
                clearTimeout: (h) => {
                    const id = h as { inner: unknown };
                    this.timers.delete(id);
                    origin.clock.clearTimeout(id?.inner);
                },
            },
            randomId: () => `${id}-${++this.n}`,
            onContextEnding: (fn) => {
                this.ending.push(fn);
                return () => {
                    this.ending = this.ending.filter((f) => f !== fn);
                };
            },
        };
    }

    /** A crash, a killed tab, a terminated or closed worker: nothing of it runs again, and the platform frees what it held. */
    kill(): void {
        if (!this.alive) return;
        this.alive = false;
        this.waiting.length = 0;
        this.origin.drop(this);
        for (const fn of this.deaths.splice(0)) fn();
    }

    /**
     * Set before `close()`: the realm is torn down only at `tearDown()`, as
     * Chrome may take a while to end a closed worker. Meanwhile no task of
     * it runs, but the platform still counts it alive: its locks stay held.
     */
    delayTeardown = false;
    private teardownDue = false;

    /** A worker's `self.close()`: what it posts in the current task still goes out; no task of it runs after. */
    close(): void {
        if (this.closing || !this.alive) return;
        this.closing = true;
        this.waiting.length = 0;
        this.origin.note(`${this.id}:closing`);
        if (this.delayTeardown) this.teardownDue = true;
        else setImmediate(() => this.kill());
    }

    /** Ends a closed realm whose teardown was delayed. */
    tearDown(): void {
        if (!this.teardownDue) throw new Error(`${this.id} has no delayed teardown`);
        this.teardownDue = false;
        this.kill();
    }

    /** Calls `fn` (outside this context) when it dies. */
    onDeath(fn: () => void): void {
        if (!this.alive) fn();
        else this.deaths.push(fn);
    }

    /** Its main thread busy (or the tab frozen, or the worker paused): nothing of it runs until `unblock()`. */
    block(): void {
        this.blocked = true;
    }

    unblock(): void {
        this.blocked = false;
        for (const fn of this.waiting.splice(0)) this.origin.task(this, fn);
    }

    /** A tab closed normally: `pagehide`, then gone. */
    unload(): void {
        for (const fn of this.ending.splice(0)) fn();
        this.kill();
    }
}

export class Channel implements ChannelLike {
    closed = false;
    private readonly listeners = new Set<(event: { readonly data: unknown }) => void>();

    private readonly origin: Origin;
    readonly ctx: Context;
    readonly name: string;

    constructor(origin: Origin, ctx: Context, name: string) {
        this.origin = origin;
        this.ctx = ctx;
        this.name = name;
        origin.channels.add(this);
    }

    postMessage(message: unknown): void {
        if (this.closed) throw Object.assign(new Error("the channel is closed"), { name: "InvalidStateError" });
        this.origin.deliver(this, message);
    }

    addEventListener(_type: "message", listener: (event: { readonly data: unknown }) => void): void {
        this.listeners.add(listener);
    }

    removeEventListener(_type: "message", listener: (event: { readonly data: unknown }) => void): void {
        this.listeners.delete(listener);
    }

    close(): void {
        this.closed = true;
        this.origin.channels.delete(this);
    }

    receive(data: unknown): void {
        if (this.closed) return;
        for (const l of [...this.listeners]) l({ data });
    }
}

/** An environment with neither Web Locks nor BroadcastChannel (or one of them). */
export function bareEnv(clock: OwnershipClock, have: { locks?: LockManagerLike; channel?: boolean; origin?: Origin; ctx?: Context } = {}): OwnershipEnv {
    return {
        locks: have.locks ?? null,
        openChannel: have.channel && have.origin && have.ctx ? (name) => new Channel(have.origin!, have.ctx!, name) : null,
        clock,
        randomId: () => "bare",
    };
}

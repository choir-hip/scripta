// A crypto store shared by the contexts of one origin, for the owner lock's
// Node tests: each tab is a PAGE context (where the owner lock and the
// hand-over run) and, per client it makes, a WORKER context (where the
// writes happen), each with its own lock holder, as in a browser. The page
// can be blocked while its worker runs on (seat A's busy page), and either
// can be blocked or killed.
//
// - `Machine` is what the driver is inside a worker: it makes a machine on
//   the store at open, writes on a sync and an encrypt (an encrypt first
//   sends a key share through the page's transport), and lets the machine
//   go at close. It checks its realm before every step: a dead worker runs
//   nothing again. Any step can be held with a gate.
// - The worker serves the Machine through the REAL `withStoreLocks` (or a
//   control's replacement), with `stop` killing the worker's context: what
//   `self.close()` is.
// - `PageClient` is the page's `CryptoWorkerClient`: each call is a message
//   to the worker and its answer a message back (both tasks, so a blocked
//   page receives nothing until it runs again); `terminate()` kills the
//   worker and answers what waits `module-stopped`; a worker that dies by
//   itself has its waiting calls answered `module-stopped` too (the
//   client's call timeout); `recreate()` after a stop starts a new worker
//   and opens the store again.
//
// The store records, in the origin's journal, every machine made and every
// write and send, by worker, and as violations: two machines at once (a
// full one beside any other), and a write by a worker whose machine is not
// the store's newest.

import { err, ok, PORT_METHODS, type CryptoError, type CryptoPort, type OpenInfo, type OpenParams, type Result } from "../../src/port.ts";
import type { StoppableCryptoPort, TransportGuard } from "../../src/ownership.ts";
import type { CryptoTransport, OutgoingRequest, TransportResponse } from "../../src/transport.ts";
import { withStoreLocks, type StoreLocksOptions } from "../../src/worker-protocol/store-locks.ts";
import type { Context, Origin } from "./web-locks.ts";

export interface Gate {
    readonly promise: Promise<void>;
    open(): void;
}

export function gate(): Gate {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
}

/** What a worker serves its Machine through: the real `withStoreLocks` by default. */
export type WorkerWrap = (inner: CryptoPort, options: StoreLocksOptions) => CryptoPort;

export class StoreModel {
    readonly violations: string[] = [];
    readonly machines = new Map<string, "full" | "decrypt-only">();
    /** Every write that reached the store, with the worker that made it. */
    readonly writes: Array<{ ctx: string; what: string }> = [];
    /** Every request a page sent to the server, with the page. */
    readonly sends: Array<{ ctx: string; what: string }> = [];
    exists = true;
    private newest: string | null = null;

    readonly origin: Origin;
    readonly name: string;

    constructor(origin: Origin, name: string) {
        this.origin = origin;
        this.name = name;
    }

    get journal(): string[] {
        return this.origin.journal;
    }

    write(ctx: string, what: string): void {
        this.origin.note(`${ctx}:${what}`);
        this.writes.push({ ctx, what });
        if (this.newest !== ctx) this.violations.push(`${ctx} wrote (${what}) while ${this.newest ?? "nobody"} had the store's newest machine`);
    }

    construct(ctx: string, mode: "full" | "decrypt-only"): void {
        const others = [...this.machines].filter(([c]) => c !== ctx);
        if (others.length > 0 && (mode === "full" || others.some(([, m]) => m === "full"))) {
            this.violations.push(`two machines on the store: ${ctx} (${mode}) beside ${others.map(([c, m]) => `${c} (${m})`).join(", ")}`);
        }
        this.machines.set(ctx, mode);
        if (mode === "full") this.newest = ctx;
        this.origin.note(`${ctx}:open ${mode}`);
    }

    drop(ctx: string): void {
        this.machines.delete(ctx);
    }

    /** The journal's entries from `index` on, of one context (`A.w1`, or a page `A`). */
    since(index: number, ctx: string): string[] {
        return this.journal.slice(index).filter((e) => e.startsWith(`${ctx}:`) && !e.endsWith(":gone") && !e.endsWith(":closing"));
    }
}

const NOT_OPEN: CryptoError = { code: "not-open", message: "nothing is open" };
const STOPPED: CryptoError = { code: "module-stopped", message: "the crypto worker stopped: recreate it", restartRealm: true };
const never = <T>() => new Promise<T>(() => undefined);

/** The driver inside one worker. */
export class Machine {
    gates: { open?: Gate; close?: Gate; sync?: Gate; encrypt?: Gate; destroy?: Gate; other?: Gate } = {};
    /** What the next `close` answers after it ran (null: ok). */
    failClose: CryptoError | null = null;
    failOpen: CryptoError | null = null;
    /** Whether the next encrypt sends a key share first (decided as the call arrives). */
    shareNext = true;
    private open_: "full" | "decrypt-only" | null = null;
    readonly port: CryptoPort;

    readonly store: StoreModel;
    readonly w: Context;
    private readonly transport: CryptoTransport;

    constructor(store: StoreModel, w: Context, transport: CryptoTransport) {
        this.store = store;
        this.w = w;
        this.transport = transport;
        w.onDeath(() => store.drop(w.id));
        const p: Record<string, (...a: unknown[]) => Promise<Result<unknown>>> = {};
        for (const m of PORT_METHODS) p[m] = (...a: unknown[]) => this.call(m, a);
        this.port = p as unknown as CryptoPort;
    }

    /** Waits on a gate; a realm that died meanwhile runs nothing more. */
    private async step(g: Gate | undefined): Promise<boolean> {
        if (g) await g.promise;
        return this.running;
    }

    /** Its realm runs: not dead, not closing (a gate opened by the test is another task, which a closed worker never runs). */
    private get running(): boolean {
        return this.w.alive && !this.w.closing;
    }

    private async call(method: string, args: unknown[]): Promise<Result<unknown>> {
        if (!this.running) return never();
        this.store.origin.note(`${this.w.id}:> ${method}`);
        switch (method) {
            case "open": {
                const params = args[0] as OpenParams;
                if (this.open_) return err({ code: "already-open", message: "already open" });
                if (!(await this.step(this.gates.open))) return never();
                if (this.failOpen) {
                    const f = this.failOpen;
                    this.failOpen = null;
                    return err(f);
                }
                const mode = params.mode === "decrypt-only" ? "decrypt-only" : "full";
                this.store.construct(this.w.id, mode);
                this.open_ = mode;
                return ok<OpenInfo>({ userId: params.userId, deviceId: params.deviceId, identityKeys: { ed25519: "E", curve25519: "C" }, mode });
            }
            case "close": {
                if (!this.open_) return err(NOT_OPEN);
                this.open_ = null;
                this.store.origin.note(`${this.w.id}:close-start`);
                if (!(await this.step(this.gates.close))) return never();
                if (this.failClose) {
                    const f = this.failClose;
                    this.failClose = null;
                    return err(f);
                }
                this.store.drop(this.w.id);
                this.store.origin.note(`${this.w.id}:close`);
                return ok(null);
            }
            case "destroy": {
                this.open_ = null;
                if (!(await this.step(this.gates.destroy))) return never();
                this.store.drop(this.w.id);
                this.store.construct(this.w.id, "full");
                this.store.write(this.w.id, "destroy");
                this.store.drop(this.w.id);
                this.store.exists = false;
                return ok(null);
            }
            case "receiveSync": {
                if (!this.open_) return err(NOT_OPEN);
                if (!(await this.step(this.gates.sync))) return never();
                if (!this.open_) return err({ code: "not-open", message: "closed while this call ran: nothing of it was kept" });
                this.store.write(this.w.id, "sync");
                return ok({ synced: true });
            }
            case "encryptRoomEvent": {
                if (this.open_ !== "full") return err(NOT_OPEN);
                const share = this.shareNext;
                this.shareNext = false;
                if (!(await this.step(this.gates.encrypt))) return never();
                if (share) {
                    // A key share first, sent by the page.
                    const sent = await this.transport.send({ kind: "to-device", eventType: "m.room_key", body: "{}" } as unknown as OutgoingRequest);
                    if (!this.running) return never();
                    if (!sent.ok) return err({ code: "internal", message: "the key share was not sent" });
                }
                if (!this.open_) return err(NOT_OPEN);
                this.store.write(this.w.id, "encrypt");
                return ok({ content: { algorithm: "test", ciphertext: `from ${this.w.id}` } });
            }
            default: {
                if (!this.open_) return err(NOT_OPEN);
                if (!(await this.step(this.gates.other))) return never();
                // What a decrypt, a room's keys or a verification code would carry.
                return ok({ secret: `${method} from ${this.w.id}` });
            }
        }
    }
}

export interface Network {
    /** Answers every request (a page may hold it). */
    answer: (page: string, r: OutgoingRequest) => Promise<TransportResponse>;
}

/** The page's `CryptoWorkerClient` over one worker at a time. */
export class PageClient implements StoppableCryptoPort {
    terminated = false;
    readonly workers: Context[] = [];
    machine!: Machine;
    private served!: CryptoPort;
    private lastOpen: OpenParams | null = null;
    /** Calls waiting, by the worker they went to. */
    private readonly pending = new Map<(r: Result<never>) => void, Context>();
    readonly calls: string[] = [];
    /** What each worker posted back: `<worker> <method> <ok|code>`. */
    readonly answers: string[] = [];

    readonly rig: Rig;
    readonly page: Context;
    private readonly transport: CryptoTransport;

    constructor(rig: Rig, page: Context, transport: CryptoTransport) {
        this.rig = rig;
        this.page = page;
        this.transport = transport;
        this.spawn();
        for (const m of PORT_METHODS) {
            if (m === "recreate") continue;
            (this as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => this.call(m, a);
        }
    }

    get worker(): Context {
        return this.workers.at(-1)!;
    }

    private spawn(): void {
        const origin = this.rig.origin;
        const w = origin.context(`${this.page.id}.w${++this.rig.spawned[this.page.id]!}`);
        this.workers.push(w);
        w.delayTeardown = this.rig.delayTeardown;
        // The worker's transport: a message to the page, which sends it, and the answer back.
        const bridge: CryptoTransport = {
            send: (request) =>
                new Promise((resolve) =>
                    origin.task(this.page, () => {
                        void this.transport.send(request).then((r) => origin.task(w, () => resolve(r)));
                    }),
                ),
        };
        this.machine = new Machine(this.rig.store, w, bridge);
        this.rig.onSpawn?.(this.machine);
        this.served = this.rig.wrap(this.machine.port, { env: { locks: w.locks, clock: w.env.clock }, stop: () => w.close(), previousWriterWithinMs: this.rig.previousWriterWithinMs });
        // A worker that stops by itself: what waits on it is answered as the client's call timeout would.
        w.onDeath(() => origin.task(this.page, () => this.failPending(w)));
    }

    private failPending(w?: Context): void {
        for (const [answer, to] of [...this.pending]) if (!w || to === w) answer(err(STOPPED));
    }

    call(method: string, args: unknown[]): Promise<Result<never>> {
        this.calls.push(method);
        if (this.terminated || !this.worker.alive) return Promise.resolve(err(STOPPED));
        if (method === "open") this.lastOpen = args[0] as OpenParams;
        const origin = this.rig.origin;
        const w = this.worker;
        const served = this.served;
        return new Promise((resolve) => {
            let done = false;
            const answer = (r: Result<never>) => {
                if (done) return;
                done = true;
                this.pending.delete(answer);
                resolve(r);
            };
            this.pending.set(answer, w);
            origin.task(w, () => {
                // A dead worker posts nothing (a promise of its realm may still settle in this double).
                void (served[method as keyof CryptoPort] as (...a: unknown[]) => Promise<Result<never>>)(...args).then((r) => {
                    if (!w.alive) return;
                    this.answers.push(`${w.id} ${method} ${r.ok ? "ok" : r.error.code}`);
                    origin.task(this.page, () => answer(r));
                });
            });
        });
    }

    terminate(): void {
        if (this.terminated) return;
        this.terminated = true;
        this.rig.origin.note(`${this.page.id}:terminate ${this.worker.id}`);
        this.worker.kill();
        this.failPending();
    }

    async recreate(): Promise<Result<OpenInfo>> {
        this.calls.push("recreate");
        if (!this.terminated && this.worker.alive) return this.call("recreate", []);
        if (!this.lastOpen) return err(NOT_OPEN);
        this.terminated = false;
        this.spawn();
        return this.call("open", [this.lastOpen]);
    }
}
export interface PageClient extends Omit<CryptoPort, "recreate"> {}

/** One origin's store, its pages and their workers. */
export class Rig {
    readonly spawned: Record<string, number> = {};
    previousWriterWithinMs = 10_000;
    /** Called with each new worker's machine, before any call reaches it. */
    onSpawn: ((m: Machine) => void) | null = null;
    /** Each new worker's realm is torn down only at `tearDown()` after it closes. */
    delayTeardown = false;
    /** Sends a page holds back (key shares) until `releaseSends()`. */
    holdSends = false;
    private heldSends: Array<() => void> = [];

    readonly origin: Origin;
    readonly store: StoreModel;
    readonly wrap: WorkerWrap;

    constructor(origin: Origin, store: StoreModel, wrap: WorkerWrap = withStoreLocks) {
        this.origin = origin;
        this.store = store;
        this.wrap = wrap;
    }

    /** The page's raw transport: records the send, as the server sees it. */
    transport(page: Context): CryptoTransport {
        return {
            send: (request) =>
                new Promise((resolve) => {
                    const go = () => {
                        this.store.sends.push({ ctx: page.id, what: String((request as { eventType?: string }).eventType ?? request.kind) });
                        this.origin.note(`${page.id}:sent ${request.kind}`);
                        resolve({ ok: true, body: "{}" } as unknown as TransportResponse);
                    };
                    if (this.holdSends) this.heldSends.push(go);
                    else go();
                }),
        } as CryptoTransport;
    }

    releaseSends(): void {
        this.holdSends = false;
        for (const go of this.heldSends.splice(0)) go();
    }

    /** A client factory for a page: what `openOwned`'s `newClient` is in the web client. */
    factory(page: Context, made: PageClient[]): (guard: TransportGuard) => StoppableCryptoPort {
        this.spawned[page.id] ??= 0;
        return (guard) => {
            const c = new PageClient(this, page, guard(this.transport(page)));
            made.push(c);
            return c;
        };
    }
}

export const params = (storeName: string, ctx: string): OpenParams => ({ userId: "@u:test", deviceId: ctx, storeName, passphrase: "secret" });

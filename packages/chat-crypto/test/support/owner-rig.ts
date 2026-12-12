// A crypto store shared by several contexts, and each context's port to it
// (what a `CryptoWorkerClient` over its worker is to the owner lock), for
// the owner lock's Node tests. The store records what reaches it, in
// order, and every hazard the lock exists to prevent:
//
// - two machines on the store at once (a full one beside any other);
// - a write (a machine's construction, a sync's write, a delete) by a
//   context that does not hold the store's lock at that moment.
//
// A port behaves as the worker client does where the lock depends on it:
// `terminate()` answers every waiting call `module-stopped` and nothing of
// that worker reaches the store again; `recreate()` after it starts a new
// worker and opens the store again (the client's own recovery, which a
// stale context must never get to); `close()` answers a sync in flight
// `not-open`. Any step can be held with a gate.

import { err, ok, PORT_METHODS, type CryptoError, type OpenInfo, type OpenParams, type Result } from "../../src/port.ts";
import { storeLockName, type StoppableCryptoPort } from "../../src/ownership.ts";
import type { Origin } from "./web-locks.ts";

export interface Gate {
    readonly promise: Promise<void>;
    open(): void;
}

export function gate(): Gate {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
}

export class StoreModel {
    readonly log: string[] = [];
    readonly violations: string[] = [];
    readonly machines = new Map<string, "full" | "decrypt-only">();
    /** Every write that reached the store, with who made it. */
    readonly writes: Array<{ ctx: string; what: string }> = [];
    exists = true;

    readonly origin: Origin;
    readonly name: string;

    constructor(origin: Origin, name: string) {
        this.origin = origin;
        this.name = name;
    }

    private holds(ctx: string): boolean {
        return this.origin.holders(storeLockName(this.name)).some((h) => h.ctx === ctx);
    }

    write(ctx: string, what: string): void {
        this.log.push(`${ctx}:${what}`);
        this.writes.push({ ctx, what });
        if (!this.holds(ctx)) this.violations.push(`${ctx} wrote (${what}) without the lock`);
    }

    construct(ctx: string, mode: "full" | "decrypt-only"): void {
        const others = [...this.machines].filter(([c]) => c !== ctx);
        if (others.length > 0 && (mode === "full" || others.some(([, m]) => m === "full"))) {
            this.violations.push(`two machines on the store: ${ctx} (${mode}) beside ${others.map(([c, m]) => `${c} (${m})`).join(", ")}`);
        }
        this.machines.set(ctx, mode);
        this.write(ctx, `open ${mode}`);
    }
}

const NOT_OPEN: CryptoError = { code: "not-open", message: "nothing is open" };
const STOPPED: CryptoError = { code: "module-stopped", message: "the crypto worker stopped (terminated): recreate it", restartRealm: true };

/** One context's port to the store. */
export class TabPort {
    open_ = false;
    terminated = false;
    /** Workers started (the first, and one per restart). */
    spawned = 1;
    private lastOpen: OpenParams | null = null;
    private mode: "full" | "decrypt-only" = "full";
    private readonly waiting = new Set<(r: Result<never>) => void>();
    /** Gates: a step waits on its gate when one is set. */
    gates: { open?: Gate; close?: Gate; sync?: Gate; destroy?: Gate } = {};
    /** Answers the next open with this failure. */
    failOpen: CryptoError | null = null;
    readonly calls: string[] = [];

    readonly store: StoreModel;
    readonly ctx: string;

    constructor(store: StoreModel, ctx: string) {
        this.store = store;
        this.ctx = ctx;
    }

    /** The port, as a `StoppableCryptoPort`. */
    get port(): StoppableCryptoPort {
        const self = this;
        const p: Record<string, unknown> = {};
        for (const m of PORT_METHODS) p[m] = (...a: unknown[]) => self.call(m, a);
        p.terminate = () => self.terminate();
        return p as unknown as StoppableCryptoPort;
    }

    private log(what: string): void {
        this.store.log.push(`${this.ctx}:${what}`);
    }

    /** Runs `fn`, answered `module-stopped` instead if the worker is terminated meanwhile. */
    private track<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
        if (this.terminated) return Promise.resolve(err(STOPPED));
        return new Promise<Result<T>>((resolve) => {
            const stop = (r: Result<never>) => resolve(r);
            this.waiting.add(stop);
            fn().then((r) => {
                if (!this.waiting.delete(stop)) return;
                resolve(r);
            });
        });
    }

    private async wait(g: Gate | undefined): Promise<boolean> {
        if (g) await g.promise;
        return !this.terminated;
    }

    async call(method: string, args: unknown[]): Promise<Result<unknown>> {
        this.calls.push(method);
        switch (method) {
            case "open":
                return this.track(async () => {
                    const params = args[0] as OpenParams;
                    if (this.open_) return err({ code: "already-open", message: "already open" });
                    if (!(await this.wait(this.gates.open))) return err(STOPPED);
                    if (this.failOpen) {
                        const f = this.failOpen;
                        this.failOpen = null;
                        return err(f);
                    }
                    this.mode = params.mode === "decrypt-only" ? "decrypt-only" : "full";
                    this.store.construct(this.ctx, this.mode);
                    this.open_ = true;
                    this.lastOpen = params;
                    return ok<OpenInfo>({ userId: params.userId, deviceId: params.deviceId, identityKeys: { ed25519: "E", curve25519: "C" }, mode: this.mode });
                });
            case "close":
                return this.track(async () => {
                    if (!this.open_) return err(NOT_OPEN);
                    // The open ends at once (calls in flight answer not-open); the machine is let go after the slow part.
                    this.open_ = false;
                    this.log("close-start");
                    if (!(await this.wait(this.gates.close))) return err(STOPPED);
                    this.store.machines.delete(this.ctx);
                    this.log("close");
                    return ok(null);
                });
            case "destroy":
                if (this.terminated) this.restart();
                return this.track(async () => {
                    this.open_ = false;
                    if (!(await this.wait(this.gates.destroy))) return err(STOPPED);
                    this.store.machines.delete(this.ctx);
                    this.store.write(this.ctx, "destroy");
                    this.store.exists = false;
                    return ok(null);
                });
            case "recreate":
                if (this.terminated) {
                    // The worker client's recovery: a new worker, opened on the same store.
                    if (!this.lastOpen) return err(NOT_OPEN);
                    this.restart();
                    return this.call("open", [this.lastOpen]);
                }
                return this.track(async () => (this.open_ ? ok({ userId: "", deviceId: "", identityKeys: { ed25519: "E", curve25519: "C" }, mode: this.mode }) : err(NOT_OPEN)));
            case "receiveSync":
                return this.track(async () => {
                    if (!this.open_) return err(NOT_OPEN);
                    this.log("sync-start");
                    if (!(await this.wait(this.gates.sync))) return err(STOPPED);
                    // Closed while it ran: the driver's ended open answers not-open and keeps nothing.
                    if (!this.open_) return err({ code: "not-open", message: "the store was closed while this call ran: nothing of it was kept" });
                    this.store.write(this.ctx, "sync");
                    return ok({ synced: true });
                });
            default:
                return this.track(async () => (this.open_ ? ok(null) : err(NOT_OPEN)));
        }
    }

    terminate(): void {
        if (this.terminated) return;
        this.terminated = true;
        this.open_ = false;
        this.store.machines.delete(this.ctx);
        this.log("terminate");
        for (const answer of [...this.waiting]) answer(err(STOPPED));
        this.waiting.clear();
    }

    private restart(): void {
        this.terminated = false;
        this.spawned += 1;
        this.log("restart");
    }
}

export const params = (storeName: string, ctx: string): OpenParams => ({ userId: "@u:test", deviceId: ctx, storeName, passphrase: "secret" });

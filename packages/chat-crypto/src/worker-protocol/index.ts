// The port over a message channel. The crypto runs on one side (a dedicated
// worker holding the WebAssembly binding, or a native plugin); the chat
// client holds the other. Both sides exchange plain, structured-cloneable
// messages, so the same shapes serve a `MessagePort`, a `Worker`, or a
// native bridge that carries JSON.
//
// Messages (every one carries `v: 1`):
//
//   client -> crypto
//     { v, t: "call", id, method, args }          a port method and its arguments
//     { v, t: "transport-result", id, response }  the answer to a "transport" message
//
//   crypto -> client
//     { v, t: "ready" }                           sent once when the side is listening
//     { v, t: "result", id, result }              a method's `Result`, by the call's id
//     { v, t: "transport", id, request }          an `OutgoingRequest` for the client to send
//
// The crypto side never talks to the network itself: every request goes to
// the client as a "transport" message and comes back as a
// "transport-result", so the client keeps its own HTTP stack, auth and
// rate limits. Ids are per direction and per channel.
//
// The client sends no call before the crypto side's "ready": a dedicated
// worker drops a message that arrives before its module has loaded and
// added its listener.
//
// A WebAssembly module that stopped cannot be loaded again in its realm, so
// `CryptoWorkerClient.recreate()` after `module-stopped` with
// `restartRealm: true` terminates the worker, starts a new one and opens
// the same store with the parameters of the last successful `open`. A call
// with no answer within `callTimeoutMs` counts as a stopped module.

import { err, PORT_METHODS, type CryptoError, type CryptoPort, type OpenInfo, type OpenParams, type PortMethod, type Result } from "../port.ts";
import type { CryptoTransport, OutgoingRequest, TransportResponse } from "../transport.ts";

export const PROTOCOL_VERSION = 1;

export type ClientMessage =
    | { readonly v: 1; readonly t: "call"; readonly id: number; readonly method: PortMethod; readonly args: readonly unknown[] }
    | { readonly v: 1; readonly t: "transport-result"; readonly id: number; readonly response: TransportResponse };

export type CryptoSideMessage =
    | { readonly v: 1; readonly t: "ready" }
    | { readonly v: 1; readonly t: "result"; readonly id: number; readonly result: Result<unknown> }
    | { readonly v: 1; readonly t: "transport"; readonly id: number; readonly request: OutgoingRequest };

/** What both sides need of a channel end: a `MessagePort`, a `Worker`, or a worker's global scope. */
export interface Endpoint {
    postMessage(message: unknown): void;
    addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
    removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
    start?(): void;
}

// A compile-time check: the protocol's method list names every method of the port.
type AssertNever<T extends never> = T;
export type PortMethodsCoverThePort = AssertNever<Exclude<keyof CryptoPort, PortMethod>>;

const METHODS = new Set<string>(PORT_METHODS);
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isId = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

// ---------------------------------------------------------------- crypto side

export interface ServeOptions {
    /** How long a "transport" message may wait for its answer before it counts as a failure (retryable). */
    readonly transportTimeoutMs?: number;
}

/**
 * Serves a port on an endpoint. `makePort` receives the transport that
 * forwards requests to the client, and returns the port (for example
 * `new WasmCrypto({ binding, transport })`).
 */
export function serveCryptoPort(endpoint: Endpoint, makePort: (transport: CryptoTransport) => CryptoPort, options: ServeOptions = {}): { close(): void } {
    const pending = new Map<number, (r: TransportResponse) => void>();
    let nextId = 0;
    const transportTimeout = options.transportTimeoutMs ?? 120_000;
    const transport: CryptoTransport = {
        send(request) {
            const id = nextId++;
            return new Promise<TransportResponse>((resolve) => {
                const timer = setTimeout(() => {
                    pending.delete(id);
                    resolve({ ok: false, retryable: true, message: "the client did not answer the transport request in time" });
                }, transportTimeout);
                pending.set(id, (r) => {
                    clearTimeout(timer);
                    resolve(r);
                });
                endpoint.postMessage({ v: 1, t: "transport", id, request } satisfies CryptoSideMessage);
            });
        },
    };
    const port = makePort(transport);
    const reply = (id: number, result: Result<unknown>) => endpoint.postMessage({ v: 1, t: "result", id, result } satisfies CryptoSideMessage);

    const listener = (event: { readonly data: unknown }) => {
        const m = event.data;
        if (!isObject(m) || m.v !== PROTOCOL_VERSION || !isId(m.id)) return;
        if (m.t === "transport-result") {
            const answer = pending.get(m.id);
            pending.delete(m.id);
            const response = isTransportResponse(m.response) ? m.response : { ok: false as const, retryable: false, message: "the client sent a malformed transport answer" };
            answer?.(response);
            return;
        }
        if (m.t !== "call") return;
        const id = m.id;
        if (typeof m.method !== "string" || !METHODS.has(m.method) || !Array.isArray(m.args)) {
            reply(id, err({ code: "invalid-argument", message: "unknown method or malformed arguments", argument: "method" }));
            return;
        }
        const method = m.method as PortMethod;
        const fn = port[method] as (...args: unknown[]) => Promise<Result<unknown>>;
        Promise.resolve()
            .then(() => fn.apply(port, m.args as unknown[]))
            .then(
                (result) => reply(id, result),
                (e: unknown) => reply(id, err({ code: "internal", message: e instanceof Error ? e.message : String(e) })),
            );
    };
    endpoint.addEventListener("message", listener);
    endpoint.start?.();
    endpoint.postMessage({ v: 1, t: "ready" } satisfies CryptoSideMessage);
    return {
        close() {
            endpoint.removeEventListener("message", listener);
            for (const answer of pending.values()) answer({ ok: false, retryable: true, message: "the crypto side closed" });
            pending.clear();
        },
    };
}

function isTransportResponse(x: unknown): x is TransportResponse {
    if (!isObject(x)) return false;
    if (x.ok === true) return typeof x.body === "string";
    return x.ok === false && typeof x.retryable === "boolean" && typeof x.message === "string";
}

// ---------------------------------------------------------------- client side

/** A started crypto side: its endpoint, and how to stop it for good (`Worker.terminate`). */
export interface SpawnedCryptoSide {
    readonly endpoint: Endpoint;
    terminate(): void;
}

export interface CryptoWorkerClientOptions {
    /** Starts a crypto side (a new worker). Called at construction and again by `recreate()` after the module stopped. */
    readonly spawn: () => SpawnedCryptoSide;
    /** Sends the crypto side's requests (the client's own HTTP stack). */
    readonly transport: CryptoTransport;
    /** A call with no answer in this time counts as a stopped module. Default 180 s (beyond the binding's own timeouts). */
    readonly callTimeoutMs?: number;
}

/** `CryptoPort` on the client's side of the channel. */
export class CryptoWorkerClient implements CryptoPort {
    private readonly options: CryptoWorkerClientOptions;
    private side: SpawnedCryptoSide;
    /** Resolves when the current side sent "ready": a worker drops messages that arrive before its module has loaded and listens. */
    private ready: Promise<void> = Promise.resolve();
    private markReady: () => void = () => undefined;
    private listener: (event: { readonly data: unknown }) => void;
    private readonly calls = new Map<number, (r: Result<unknown>) => void>();
    private nextId = 0;
    private lastOpen: OpenParams | null = null;
    /** Set when this side decided the crypto side is gone (a timeout); cleared by `recreate()`. */
    private stopped: string | null = null;
    /** How many crypto sides were started (for tests and diagnostics). */
    spawned = 0;

    constructor(options: CryptoWorkerClientOptions) {
        this.options = options;
        this.listener = () => undefined;
        this.side = this.start();
    }

    private start(): SpawnedCryptoSide {
        this.ready = new Promise<void>((resolve) => (this.markReady = resolve));
        const side = this.options.spawn();
        this.spawned += 1;
        const listener = (event: { readonly data: unknown }) => this.onMessage(side, event.data);
        side.endpoint.addEventListener("message", listener);
        side.endpoint.start?.();
        this.listener = listener;
        return side;
    }

    private onMessage(side: SpawnedCryptoSide, m: unknown): void {
        if (side !== this.side || !isObject(m) || m.v !== PROTOCOL_VERSION) return;
        if (m.t === "ready") {
            this.markReady();
            return;
        }
        if (m.t === "result" && isId(m.id)) {
            const answer = this.calls.get(m.id);
            this.calls.delete(m.id);
            answer?.(isResult(m.result) ? m.result : err({ code: "internal", message: "the crypto side sent a malformed result" }));
            return;
        }
        if (m.t === "transport" && isId(m.id) && isObject(m.request)) {
            const id = m.id;
            const request = m.request as unknown as OutgoingRequest;
            Promise.resolve()
                .then(() => this.options.transport.send(request))
                .catch((e: unknown): TransportResponse => ({ ok: false, retryable: true, message: e instanceof Error ? e.message : String(e) }))
                .then((response) => {
                    if (side === this.side) side.endpoint.postMessage({ v: 1, t: "transport-result", id, response } satisfies ClientMessage);
                });
        }
    }

    private stoppedError(reason: string): CryptoError {
        return { code: "module-stopped", message: `the crypto worker stopped (${reason}): recreate it`, restartRealm: true };
    }

    private call<M extends PortMethod>(method: M, args: Parameters<CryptoPort[M]>): ReturnType<CryptoPort[M]> {
        return this.send(method, args) as ReturnType<CryptoPort[M]>;
    }

    private send(method: PortMethod, args: readonly unknown[]): Promise<Result<unknown>> {
        if (this.stopped) return Promise.resolve(err(this.stoppedError(this.stopped)));
        const id = this.nextId++;
        const timeoutMs = this.options.callTimeoutMs ?? 180_000;
        const side = this.side;
        return new Promise<Result<unknown>>((resolve) => {
            const timer = setTimeout(() => {
                this.calls.delete(id);
                this.markStopped(`no answer to ${method} within ${timeoutMs} ms`);
                resolve(err(this.stoppedError(this.stopped ?? "timeout")));
            }, timeoutMs);
            this.calls.set(id, (r) => {
                clearTimeout(timer);
                resolve(r);
            });
            // Sent once the side is listening (the timeout above covers the wait).
            void this.ready.then(() => {
                if (side === this.side && this.calls.has(id)) side.endpoint.postMessage({ v: 1, t: "call", id, method, args } satisfies ClientMessage);
            });
        });
    }

    private markStopped(reason: string): void {
        if (this.stopped) return;
        this.stopped = reason;
        const waiting = [...this.calls.values()];
        this.calls.clear();
        for (const answer of waiting) answer(err(this.stoppedError(reason)));
        this.side.endpoint.removeEventListener("message", this.listener);
        this.side.terminate();
    }

    async open(params: OpenParams): Promise<Result<OpenInfo>> {
        const r = await this.call("open", [params]);
        if (r.ok) this.lastOpen = params;
        return r;
    }

    async close(): Promise<Result<void>> {
        const r = await this.call("close", []);
        if (r.ok) this.lastOpen = null;
        return r;
    }

    health = () => this.call("health", []);

    /**
     * After the module stopped in a realm that cannot reload it (or the
     * worker stopped answering): a new worker, opened on the same store.
     * Otherwise the crypto side's own `recreate()`.
     */
    async recreate(): Promise<Result<OpenInfo>> {
        if (!this.stopped) {
            const r = await this.call("recreate", []);
            if (r.ok || r.error.code !== "module-stopped" || !r.error.restartRealm) return r;
            this.markStopped(r.error.message);
        }
        const params = this.lastOpen;
        if (!params) return err({ code: "not-open", message: "nothing was open to recreate" });
        this.side.endpoint.removeEventListener("message", this.listener);
        this.side.terminate();
        this.stopped = null;
        this.side = this.start();
        return this.open(params);
    }

    /** Stops the crypto side for good (`close()` first to release the store cleanly). */
    terminate(): void {
        this.markStopped("terminated");
    }

    receiveSync = (...a: Parameters<CryptoPort["receiveSync"]>) => this.call("receiveSync", a);
    flushRequests = () => this.call("flushRequests", []);
    setRoomEncryption = (...a: Parameters<CryptoPort["setRoomEncryption"]>) => this.call("setRoomEncryption", a);
    roomSupport = (...a: Parameters<CryptoPort["roomSupport"]>) => this.call("roomSupport", a);
    prepareRoom = (...a: Parameters<CryptoPort["prepareRoom"]>) => this.call("prepareRoom", a);
    encryptRoomEvent = (...a: Parameters<CryptoPort["encryptRoomEvent"]>) => this.call("encryptRoomEvent", a);
    decryptRoomEvent = (...a: Parameters<CryptoPort["decryptRoomEvent"]>) => this.call("decryptRoomEvent", a);
    userDevices = (...a: Parameters<CryptoPort["userDevices"]>) => this.call("userDevices", a);
    identityState = (...a: Parameters<CryptoPort["identityState"]>) => this.call("identityState", a);
    acknowledgeIdentityChange = (...a: Parameters<CryptoPort["acknowledgeIdentityChange"]>) => this.call("acknowledgeIdentityChange", a);
    withdrawVerification = (...a: Parameters<CryptoPort["withdrawVerification"]>) => this.call("withdrawVerification", a);
    crossSigningStatus = () => this.call("crossSigningStatus", []);
    bootstrapCrossSigning = () => this.call("bootstrapCrossSigning", []);
    startVerification = (...a: Parameters<CryptoPort["startVerification"]>) => this.call("startVerification", a);
    acceptVerification = (...a: Parameters<CryptoPort["acceptVerification"]>) => this.call("acceptVerification", a);
    startSas = (...a: Parameters<CryptoPort["startSas"]>) => this.call("startSas", a);
    acceptSas = (...a: Parameters<CryptoPort["acceptSas"]>) => this.call("acceptSas", a);
    confirmSas = (...a: Parameters<CryptoPort["confirmSas"]>) => this.call("confirmSas", a);
    rejectSas = (...a: Parameters<CryptoPort["rejectSas"]>) => this.call("rejectSas", a);
    cancelVerification = (...a: Parameters<CryptoPort["cancelVerification"]>) => this.call("cancelVerification", a);
    verification = (...a: Parameters<CryptoPort["verification"]>) => this.call("verification", a);
    verifications = () => this.call("verifications", []);
    prekeyHealth = () => this.call("prekeyHealth", []);
    retireAfterRestore = (...a: Parameters<CryptoPort["retireAfterRestore"]>) => this.call("retireAfterRestore", a);
    takeEvents = () => this.call("takeEvents", []);
}

function isResult(x: unknown): x is Result<unknown> {
    if (!isObject(x)) return false;
    if (x.ok === true) return "value" in x;
    return x.ok === false && isObject(x.error) && typeof x.error.code === "string" && typeof x.error.message === "string";
}

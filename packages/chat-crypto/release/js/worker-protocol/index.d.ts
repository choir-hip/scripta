import { type CryptoPort, type OpenInfo, type OpenParams, type PortMethod, type Result } from "../port.ts";
import type { CryptoTransport, OutgoingRequest, TransportResponse } from "../transport.ts";
export declare const PROTOCOL_VERSION = 7;
type V = typeof PROTOCOL_VERSION;
export type ClientMessage = {
    readonly v: V;
    readonly t: "call";
    readonly id: number;
    readonly method: PortMethod;
    readonly args: readonly unknown[];
} | {
    readonly v: V;
    readonly t: "transport-result";
    readonly id: number;
    readonly response: TransportResponse;
};
export type CryptoSideMessage = {
    readonly v: V;
    readonly t: "ready";
    readonly protocol: V;
} | {
    readonly v: V;
    readonly t: "result";
    readonly id: number;
    readonly result: Result<unknown>;
} | {
    readonly v: V;
    readonly t: "transport";
    readonly id: number;
    readonly request: OutgoingRequest;
} | {
    readonly v: V;
    readonly t: "transport-abort";
    readonly id: number;
};
/** What both sides need of a channel end: a `MessagePort`, a `Worker`, or a worker's global scope. */
export interface Endpoint {
    postMessage(message: unknown): void;
    addEventListener(type: "message", listener: (event: {
        readonly data: unknown;
    }) => void): void;
    removeEventListener(type: "message", listener: (event: {
        readonly data: unknown;
    }) => void): void;
    start?(): void;
}
/** Timers, injectable for tests. */
export interface Clock {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}
type AssertNever<T extends never> = T;
export type PortMethodsCoverThePort = AssertNever<Exclude<keyof CryptoPort, PortMethod>>;
export interface ServeOptions {
    /** How long a "transport" message may wait before the client is asked to abort it. Default 120 s. */
    readonly transportTimeoutMs?: number;
    readonly clock?: Clock;
    /**
     * The opt-out: serve stored stores in a browser worker without
     * `withStoreLocks`. Only for tests and hosts where nothing else can open
     * the store (no other tab, window or worker of the origin): two workers on
     * one store corrupt it.
     */
    readonly storesWithoutLocks?: true;
}
/**
 * Serves a port on an endpoint. `makePort` receives the transport that
 * forwards requests to the client, and returns the port (for example
 * `new WasmCrypto({ binding, transport })`).
 */
export declare function serveCryptoPort(endpoint: Endpoint, makePort: (transport: CryptoTransport) => CryptoPort, options?: ServeOptions): {
    close(): void;
};
/** An `OutgoingRequest`'s shape, checked on the client before its transport sees it. */
export declare function isOutgoingRequest(x: unknown): x is OutgoingRequest;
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
    /**
     * A call with no answer in this much of the crypto side's own time
     * (time with a transport request outstanding does not count) counts as
     * a stopped module. Default 180 s, beyond the binding's own guards.
     */
    readonly callTimeoutMs?: number;
    readonly clock?: Clock;
}
/** `CryptoPort` on the client's side of the channel. */
export declare class CryptoWorkerClient implements CryptoPort {
    private readonly options;
    private readonly clock;
    private side;
    /** Resolves when the current side sent "ready": a worker drops messages that arrive before its module has loaded and listens. */
    private ready;
    private markReady;
    private listener;
    private readonly calls;
    /** The side's transport requests the client is still sending, with their abort controllers. */
    private readonly transports;
    private nextId;
    private lastOpen;
    private lastRefusedUsers;
    private refusedEpoch;
    private refuseTurn;
    private recreateCount;
    private recreateIdle;
    private resolveRecreateIdle;
    private recoveryGate;
    /** Set when this side decided the crypto side is gone (a timeout); cleared by `recreate()`. */
    private stopped;
    /** The version a crypto side announced, when it is not ours. */
    private mismatched;
    /** How many crypto sides were started (for tests and diagnostics). */
    spawned: number;
    constructor(options: CryptoWorkerClientOptions);
    private start;
    private onMessage;
    private stoppedError;
    private get timeoutMs();
    private arm;
    /** A transport request is with the client: network time is not the crypto side's. */
    protected pauseTimers(): void;
    /** No transport request outstanding: every call's clock starts again, in full. */
    private armTimers;
    private call;
    private sendTyped;
    private send;
    private markStopped;
    /** A new crypto side in place of a stopped one (nothing opened). */
    private restart;
    /** Settles once the last lifecycle call made has posted its message to the crypto side. */
    private posted;
    /**
     * `open`, `close`, `destroy` and `recreate` reach the crypto side in
     * the order they were made, so the driver's lifecycle order there is
     * the caller's: each waits until the one before it has posted its call
     * (a destroy after its own health check), not for its answer. The
     * crypto side runs calls as they arrive.
     */
    private ordered;
    open(params: OpenParams): Promise<Result<OpenInfo>>;
    private openNow;
    close(): Promise<Result<null>>;
    /**
     * Deletes the store. A worker whose module stopped still holds the
     * store's databases open, so it is replaced by a fresh one first.
     */
    destroy(storeName: string): Promise<Result<null>>;
    health: () => Promise<Result<import("../port.ts").HealthReport>>;
    /**
     * After the module stopped in a realm that cannot reload it (or the
     * worker stopped answering): a new worker, opened on the same store.
     * Otherwise the crypto side's own `recreate()`.
     */
    recreate(): Promise<Result<OpenInfo>>;
    /** Stops the crypto side for good (`close()` first to release the store cleanly). */
    terminate(): void;
    receiveSync: (...a: Parameters<CryptoPort["receiveSync"]>) => Promise<Result<import("../port.ts").SyncOutput>>;
    flushRequests: () => Promise<Result<import("../port.ts").FlushReport>>;
    setRoomEncryption: (...a: Parameters<CryptoPort["setRoomEncryption"]>) => Promise<Result<import("../port.ts").RoomEncryptionOutcome>>;
    roomSupport: (...a: Parameters<CryptoPort["roomSupport"]>) => Promise<Result<import("../port.ts").RoomSupport>>;
    prepareRoom: (...a: Parameters<CryptoPort["prepareRoom"]>) => Promise<Result<import("../port.ts").PrepareOutcome>>;
    encryptRoomEvent: (...a: Parameters<CryptoPort["encryptRoomEvent"]>) => Promise<Result<import("../port.ts").EncryptedContent>>;
    discardRoomKey: (...a: Parameters<CryptoPort["discardRoomKey"]>) => Promise<Result<null>>;
    setRefusedUsers(userIds: readonly string[]): Promise<Result<null>>;
    decryptRoomEvent: (...a: Parameters<CryptoPort["decryptRoomEvent"]>) => Promise<Result<import("../port.ts").DecryptOutcome>>;
    userDevices: (...a: Parameters<CryptoPort["userDevices"]>) => Promise<Result<readonly import("../port.ts").DeviceInfo[]>>;
    identityState: (...a: Parameters<CryptoPort["identityState"]>) => Promise<Result<import("../port.ts").IdentityState>>;
    acknowledgeIdentityChange: (...a: Parameters<CryptoPort["acknowledgeIdentityChange"]>) => Promise<Result<import("../port.ts").AcknowledgeOutcome>>;
    withdrawVerification: (...a: Parameters<CryptoPort["withdrawVerification"]>) => Promise<Result<null>>;
    crossSigningStatus: () => Promise<Result<import("../port.ts").CrossSigningState>>;
    bootstrapCrossSigning: () => Promise<Result<import("../port.ts").CrossSigningState>>;
    startVerification: (...a: Parameters<CryptoPort["startVerification"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    acceptVerification: (...a: Parameters<CryptoPort["acceptVerification"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    startSas: (...a: Parameters<CryptoPort["startSas"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    acceptSas: (...a: Parameters<CryptoPort["acceptSas"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    confirmSas: (...a: Parameters<CryptoPort["confirmSas"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    rejectSas: (...a: Parameters<CryptoPort["rejectSas"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    cancelVerification: (...a: Parameters<CryptoPort["cancelVerification"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    showQrCode: (...a: Parameters<CryptoPort["showQrCode"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    scanQrCode: (...a: Parameters<CryptoPort["scanQrCode"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    confirmQrScanned: (...a: Parameters<CryptoPort["confirmQrScanned"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    verification: (...a: Parameters<CryptoPort["verification"]>) => Promise<Result<import("../port.ts").VerificationState>>;
    verifications: () => Promise<Result<readonly import("../port.ts").VerificationState[]>>;
    prekeyHealth: () => Promise<Result<import("../port.ts").PrekeyHealthReport>>;
    retireAfterRestore: (...a: Parameters<CryptoPort["retireAfterRestore"]>) => Promise<Result<null>>;
    takeEvents: () => Promise<Result<readonly import("../port.ts").CryptoEvent[]>>;
}
/** A `Result`'s shape: a success carries a value that is not `undefined` (JSON has none), a failure a typed error. */
export declare function isResult(x: unknown): x is Result<unknown>;
export { withStoreLocks, storeWriterLockName, storeAliveLockName, type StoreLocksOptions } from "./store-locks.ts";

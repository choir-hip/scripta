import { type CoreBootstrap, type CoreCrossSigning, type CoreDecrypted, type CoreDevice, type CoreIdentity, type CoreOpenParams, type CorePrekeyHealth, type CoreSyncInput, type CoreToDevice, type CoreVerification, type CryptoCore } from "../core.ts";
import type { RoomEncryptionSettings } from "../port.ts";
import type { OutgoingRequest, RequestKind } from "../transport.ts";
import type { HybridBinding } from "./binding.ts";
export interface WasmCoreOptions {
    /** A call that has not settled by then stops the module (it may be hung on a trap). */
    readonly callTimeoutMs: number;
    /** The same for a sync's processing, which writes the store. */
    readonly syncTimeoutMs: number;
    /**
     * Opening the store: past this, with the module still healthy, the open
     * answers `store-unavailable` (another tab holds the database) and the
     * module keeps running; a machine that opens later is closed.
     */
    readonly openTimeoutMs: number;
    /** Timers (tests inject one); the realm's own by default. */
    readonly clock?: Clock;
}
export interface Clock {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}
export declare const DEFAULT_WASM_OPTIONS: WasmCoreOptions;
/** Stops the realm's module: every pending call rejects now, every later call at once. */
export declare function stopModule(b: HybridBinding, reason: string, by?: {
    readonly owner: object;
    readonly call: string;
} | null): void;
export declare function moduleStopped(b: HybridBinding): string | null;
export declare class WasmCore implements CryptoCore {
    readonly userId: string;
    readonly deviceId: string;
    private readonly b;
    private readonly m;
    private readonly options;
    private constructor();
    static open(b: HybridBinding, params: CoreOpenParams, options?: WasmCoreOptions): Promise<WasmCore>;
    private call;
    /** The call of this machine whose trap or guard stopped the module, or null (another machine's, a panic found later, or none). */
    stoppedIn(): string | null;
    healthy(): boolean;
    stopReason(): string | null;
    private user;
    identityKeys(): Promise<{
        ed25519: string;
        curve25519: string;
    }>;
    close(): Promise<void>;
    private kindOf;
    private request;
    private requests;
    private required;
    outgoingRequests(): Promise<readonly OutgoingRequest[]>;
    markRequestAsSent(id: string, kind: RequestKind, responseBody: string): Promise<void>;
    updateTrackedUsers(users: readonly string[]): Promise<void>;
    queryKeysForUsers(users: readonly string[]): Promise<OutgoingRequest>;
    getMissingSessions(users: readonly string[]): Promise<OutgoingRequest | null>;
    receiveSyncChanges(input: CoreSyncInput): Promise<readonly CoreToDevice[]>;
    setRoomEncryption(roomId: string, settings: RoomEncryptionSettings): Promise<void>;
    getRoomEncryption(roomId: string): Promise<RoomEncryptionSettings | null>;
    shareRoomKey(roomId: string, users: readonly string[], settings: RoomEncryptionSettings): Promise<readonly OutgoingRequest[]>;
    encryptRoomEvent(roomId: string, type: string, content: string): Promise<string>;
    discardRoomKey(roomId: string): Promise<void>;
    decryptRoomEvent(roomId: string, event: string): Promise<CoreDecrypted>;
    identity(userId: string): Promise<CoreIdentity | null>;
    pinIdentity(userId: string): Promise<void>;
    withdrawVerification(userId: string): Promise<void>;
    devices(userId: string): Promise<readonly CoreDevice[]>;
    crossSigningStatus(): Promise<CoreCrossSigning>;
    bootstrapCrossSigning(): Promise<CoreBootstrap>;
    requestMissingSecrets(): Promise<boolean>;
    /** The methods offered and accepted: emoji comparison, and QR codes both ways. */
    private methods;
    private lookup;
    requestVerification(userId: string, deviceId: string): Promise<{
        readonly flowId: string;
        readonly request: OutgoingRequest;
    }>;
    verification(userId: string, flowId: string): Promise<CoreVerification | null>;
    acceptVerification(userId: string, flowId: string): Promise<OutgoingRequest | null>;
    startSas(userId: string, flowId: string): Promise<OutgoingRequest | null>;
    acceptSas(userId: string, flowId: string): Promise<OutgoingRequest | null>;
    confirmSas(userId: string, flowId: string): Promise<readonly OutgoingRequest[]>;
    cancelVerification(userId: string, flowId: string, code: string | null): Promise<OutgoingRequest | null>;
    showQrCode(userId: string, flowId: string): Promise<boolean>;
    scanQrCode(userId: string, flowId: string, data: Uint8Array): Promise<OutgoingRequest | null>;
    confirmQrScanned(userId: string, flowId: string): Promise<readonly OutgoingRequest[]>;
    prekeyHealth(): Promise<CorePrekeyHealth>;
    retireAfterRestore(force: boolean): Promise<void>;
}

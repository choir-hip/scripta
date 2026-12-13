// The machine the driver runs on: the crypto module's operations, one for
// one, as plain data. `WasmCore` (wasm/) implements it over the WebAssembly
// binding and is the only code that touches the binding; a native plugin
// can implement it over the FFI binding and reuse the driver (README, "How
// S5, S6, S7 and S8 use it"). It keeps no caller rule: the driver (driver.ts) does.
//
// A core reports failure by throwing a `CoreError` with a `CoreErrorCode`;
// anything else it throws is treated as `failed`. A core's messages are for
// logs inside the driver only: the driver never hands them to the client,
// since a binding's text could quote what it was given.

import type { RoomEncryptionSettings, SenderTrust, Shield, VerificationPhase, VerificationEmoji } from "./port.ts";
import type { OutgoingRequest, RequestKind } from "./transport.ts";

export type CoreErrorCode =
    /** Fatal: the module stopped, trapped or hung. Every later call fails the same way. */
    | "module-stopped"
    | "invalid-argument"
    | "room-key-not-shared"
    | "not-hybrid"
    | "sender-mismatch"
    /** The room key or message index is missing (`withheldCode` may say why). */
    | "missing-key"
    | "decryption-failed"
    | "cross-signing-not-set-up"
    | "own-device-not-verified"
    | "identity-changed"
    | "retirement-not-needed"
    | "keys-waiting-for-upload"
    /** A room's settings were already written and differ. */
    | "settings-written"
    | "unknown-verification"
    /** The store could not be opened in time (blocked by another connection, or hung); the module is fine. */
    | "store-unavailable"
    | "store-incomplete"
    | "wrong-passphrase"
    | "failed";

export class CoreError extends Error {
    readonly code: CoreErrorCode;
    readonly withheldCode: string | null;
    constructor(code: CoreErrorCode, message: string, withheldCode: string | null = null) {
        super(message);
        this.name = "CoreError";
        this.code = code;
        this.withheldCode = withheldCode;
    }
}

export interface CoreOpenParams {
    readonly userId: string;
    readonly deviceId: string;
    readonly storeName: string | null;
    readonly passphrase: string | null;
}

export interface CoreSyncInput {
    readonly toDevice: readonly unknown[];
    readonly changed: readonly string[];
    readonly left: readonly string[];
    /**
     * The one-time key counts. An algorithm missing here counts as zero (the
     * crate's reading: an empty object makes it generate a full supply), so
     * the driver passes the last counts it knows when a sync carries none.
     */
    readonly counts: Readonly<Record<string, number>>;
    readonly unusedFallback: readonly string[] | null;
}

/** A to-device event after the machine processed it. */
export type CoreToDevice =
    | { readonly kind: "decrypted"; readonly event: Readonly<Record<string, unknown>>; readonly sender: string; readonly senderDevice: string | null }
    | { readonly kind: "plaintext"; readonly event: Readonly<Record<string, unknown>> }
    | { readonly kind: "undecryptable"; readonly event: Readonly<Record<string, unknown>> }
    | { readonly kind: "invalid"; readonly event: Readonly<Record<string, unknown>> };

export interface CoreDecrypted {
    readonly event: Readonly<Record<string, unknown>>;
    readonly sender: string;
    readonly senderDevice: string | null;
    readonly algorithm: string;
    readonly trust: SenderTrust;
    readonly shieldStrict: Shield;
    readonly shieldLax: Shield;
    readonly sessionId: string;
    readonly messageIndex: number;
}

export interface CoreIdentity {
    readonly own: boolean;
    readonly masterKey: string;
    readonly verified: boolean;
    /** Another user's identity changed since pinned, not acknowledged. */
    readonly needsApproval: boolean;
    /** Verified before, changed since. */
    readonly verificationViolation: boolean;
}

export interface CoreDevice {
    readonly deviceId: string;
    readonly displayName: string | null;
    readonly signedByOwner: boolean;
    readonly verified: boolean;
    readonly blacklisted: boolean;
}

export interface CoreCrossSigning {
    readonly hasMaster: boolean;
    readonly hasSelfSigning: boolean;
    readonly hasUserSigning: boolean;
}

export interface CoreBootstrap {
    /** The device keys' upload, when they were not uploaded yet: send it first. */
    readonly keysUpload: OutgoingRequest | null;
    readonly signingKeys: OutgoingRequest;
    readonly signatures: OutgoingRequest;
}

export interface CoreVerification {
    readonly flowId: string;
    readonly otherUserId: string;
    readonly otherDeviceId: string | null;
    readonly weStarted: boolean;
    readonly phase: VerificationPhase;
    readonly emoji: readonly VerificationEmoji[] | null;
    /** The QR code we show (unpadded base64url of its bytes), in the "qr-shown" phase. */
    readonly qrCode: string | null;
    readonly cancelReason: string | null;
}

export interface CorePrekeyHealth {
    readonly needsRetirement: boolean;
    readonly waitingForUpload: boolean;
    readonly waitingReports: number;
    readonly rotationHeldBack: string | null;
    readonly lastError: string | null;
}

export interface CryptoCore {
    readonly userId: string;
    readonly deviceId: string;
    identityKeys(): Promise<{ readonly ed25519: string; readonly curve25519: string }>;
    /** False once the module stopped (or was found stopped). */
    healthy(): boolean;
    /** Why it stopped, or null. */
    stopReason(): string | null;
    /**
     * The method of this core whose own call stopped the module (a trap in
     * it, or its guard), or null: not stopped, stopped by another machine's
     * call or a panic found later, or not known. Optional: a core without
     * it gives the driver no attribution, and the driver then never counts
     * a stop against the events in flight as a trap (README, "Large syncs").
     */
    stoppedIn?(): string | null;
    close(): Promise<void>;

    receiveSyncChanges(input: CoreSyncInput): Promise<readonly CoreToDevice[]>;
    outgoingRequests(): Promise<readonly OutgoingRequest[]>;
    markRequestAsSent(id: string, kind: RequestKind, responseBody: string): Promise<void>;
    updateTrackedUsers(users: readonly string[]): Promise<void>;
    /** A key query for these users now, whether or not they are marked outdated. */
    queryKeysForUsers(users: readonly string[]): Promise<OutgoingRequest>;
    getMissingSessions(users: readonly string[]): Promise<OutgoingRequest | null>;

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
    /**
     * Our identity's uploads: keys this device already holds are reused (so
     * a bootstrap whose upload failed sends the same keys again); new ones
     * are made only when none are held.
     */
    bootstrapCrossSigning(): Promise<CoreBootstrap>;
    requestMissingSecrets(): Promise<boolean>;

    requestVerification(userId: string, deviceId: string): Promise<{ readonly flowId: string; readonly request: OutgoingRequest }>;
    verification(userId: string, flowId: string): Promise<CoreVerification | null>;
    acceptVerification(userId: string, flowId: string): Promise<OutgoingRequest | null>;
    startSas(userId: string, flowId: string): Promise<OutgoingRequest | null>;
    acceptSas(userId: string, flowId: string): Promise<OutgoingRequest | null>;
    confirmSas(userId: string, flowId: string): Promise<readonly OutgoingRequest[]>;
    cancelVerification(userId: string, flowId: string, code: string | null): Promise<OutgoingRequest | null>;
    /** Shows a QR code for a ready flow (nothing is sent). False: the flow cannot use QR (the other side cannot scan, or no identity). */
    showQrCode(userId: string, flowId: string): Promise<boolean>;
    /** Scans the other side's code (its bytes) and answers the request that says so. */
    scanQrCode(userId: string, flowId: string, data: Uint8Array): Promise<OutgoingRequest | null>;
    /** The other side scanned our code: confirms it. */
    confirmQrScanned(userId: string, flowId: string): Promise<readonly OutgoingRequest[]>;

    prekeyHealth(): Promise<CorePrekeyHealth>;
    retireAfterRestore(force: boolean): Promise<void>;
}

/** Opens a core on a store. A second call (a re-creation) must give an instance that shares nothing in memory with the first. */
export type CoreFactory = (params: CoreOpenParams) => Promise<CryptoCore>;

/** Deletes a crypto store by name (no machine of this realm has it open). Idempotent. */
export type CoreStoreDestroyer = (storeName: string) => Promise<void>;

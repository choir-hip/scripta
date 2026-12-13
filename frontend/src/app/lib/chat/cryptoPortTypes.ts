// The crypto port's types this library uses, as the chat-crypto package
// declares them in packages/chat-crypto/src/port.ts.
//
// Copied, not imported, for the reasons matrix/cryptoTransportTypes.ts gives:
// production code here may reach outside frontend/ only through an alias the
// image copies, the package's README forbids importing its src/, and its
// dist/ is not delivered to the web app yet (package F2).
// cryptoPortTypes.test.ts fails to type-check when these drift from the
// package's declarations. Comments are shortened; port.ts is the reference.

import type { RequestKind } from "./matrix/cryptoTransportTypes";

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: CryptoError };

export type OwnIdentityNotReadyReason = "cross-signing-not-set-up" | "device-not-verified" | "identity-not-accepted";

export type HeldIdentity = "none" | "unaccepted" | "accepted";

export type CryptoError =
    | { readonly code: "module-stopped"; readonly message: string; readonly restartRealm: boolean }
    | { readonly code: "not-open"; readonly message: string }
    | { readonly code: "already-open"; readonly message: string }
    | { readonly code: "store-in-use"; readonly message: string }
    | { readonly code: "invalid-argument"; readonly message: string; readonly argument: string }
    | { readonly code: "sync-in-flight"; readonly message: string }
    | { readonly code: "sync-out-of-order"; readonly message: string; readonly expectedSince: string | null }
    | { readonly code: "sync-failed"; readonly message: string }
    | { readonly code: "sync-unprocessable"; readonly message: string }
    | { readonly code: "transport-failed"; readonly message: string; readonly retryable: boolean; readonly request: RequestKind | null }
    | { readonly code: "room-not-encrypted"; readonly message: string }
    | { readonly code: "room-unsupported"; readonly message: string; readonly algorithm: string | null }
    | { readonly code: "identity-needs-acknowledgement"; readonly message: string; readonly users: readonly string[] }
    | { readonly code: "own-identity-not-ready"; readonly message: string; readonly reason: OwnIdentityNotReadyReason }
    | { readonly code: "room-key-not-shared"; readonly message: string }
    | { readonly code: "claims-did-not-settle"; readonly message: string }
    | { readonly code: "retirement-not-needed"; readonly message: string }
    | { readonly code: "keys-waiting-for-upload"; readonly message: string }
    | { readonly code: "unknown-verification"; readonly message: string }
    | { readonly code: "verification-step-refused"; readonly message: string; readonly phase: VerificationPhase }
    | { readonly code: "identity-exists"; readonly message: string }
    | { readonly code: "unknown-identity"; readonly message: string }
    | { readonly code: "recipient-refused"; readonly message: string }
    | { readonly code: "storage-failed"; readonly message: string }
    | { readonly code: "store-deleted"; readonly message: string }
    | { readonly code: "store-unavailable"; readonly message: string }
    | { readonly code: "store-incomplete"; readonly message: string }
    | { readonly code: "wrong-passphrase"; readonly message: string }
    | { readonly code: "read-only"; readonly message: string }
    | { readonly code: "protocol-mismatch"; readonly message: string; readonly expected: number; readonly received: number | null }
    | { readonly code: "internal"; readonly message: string };

export type CryptoErrorCode = CryptoError["code"];

// ---------------------------------------------------------------- sync

export interface SyncInput {
    readonly since: string | null;
    readonly nextBatch: string;
    readonly toDevice: readonly ToDeviceEventJson[];
    readonly deviceLists: { readonly changed: readonly string[]; readonly left: readonly string[] };
    readonly oneTimeKeyCounts: Readonly<Record<string, number>> | null;
    readonly unusedFallbackKeyTypes: readonly string[] | null;
}

export interface ToDeviceEventJson {
    readonly sender: string;
    readonly type: string;
    readonly content: Readonly<Record<string, unknown>>;
    readonly [key: string]: unknown;
}

export interface SyncOutput {
    readonly nextBatch: string;
    readonly toDevice: readonly ClientToDeviceEvent[];
    readonly roomKeys: readonly RoomKeyArrival[];
    readonly undecryptableToDevice: number;
    readonly possiblyProcessedToDevice: number;
    readonly droppedToDevice: {
        readonly tooLarge: number;
        readonly malformed: number;
        readonly refused: number;
        readonly trapped: number;
        readonly details: readonly DropDetail[];
    };
    readonly requests: FlushReport;
    readonly fromStore: boolean;
    readonly followUpError: CryptoError | null;
}

export interface ClientToDeviceEvent {
    readonly id: string;
    readonly sender: string;
    readonly senderDevice: string | null;
    readonly type: string;
    readonly content: Readonly<Record<string, unknown>>;
    readonly encrypted: boolean;
}

export interface RoomKeyArrival {
    readonly roomId: string;
    readonly sessionId: string;
    readonly sender: string;
}

export interface FlushReport {
    readonly sent: number;
    readonly failed: number;
    readonly failedKinds: readonly string[];
    readonly refusedRoomEvents: number;
}

export type DropReason = "too-large" | "malformed" | "lone-surrogate" | "refused" | "trapped";

export interface DropDetail {
    readonly sender: string | null;
    readonly type: string | null;
    readonly reason: DropReason;
}

// ---------------------------------------------------------------- rooms

export interface RoomEncryptionContent {
    readonly algorithm: string;
    readonly rotation_period_ms?: number;
    readonly rotation_period_msgs?: number;
    readonly [key: string]: unknown;
}

export type RoomEncryptionOutcome =
    | { readonly status: "stored" }
    | { readonly status: "unchanged" }
    | { readonly status: "kept-stored"; readonly stored: RoomEncryptionSettings }
    | { readonly status: "unsupported"; readonly algorithm: string };

export interface RoomEncryptionSettings {
    readonly algorithm: string;
    readonly rotationPeriodMs: number | null;
    readonly rotationPeriodMessages: number | null;
}

export interface PrepareOutcome {
    readonly claimRounds: number;
    readonly sharedWith: number;
}

export interface EncryptInput {
    readonly roomId: string;
    readonly members: readonly string[];
    readonly type: string;
    readonly content: Readonly<Record<string, unknown>>;
}

export interface EncryptedContent {
    readonly type: "m.room.encrypted";
    readonly content: Readonly<Record<string, unknown>>;
}

export interface DecryptInput {
    readonly roomId: string;
    readonly event: Readonly<Record<string, unknown>>;
}

export type SenderTrust = "verified" | "unverified" | "identity-changed" | "unsigned-device" | "unknown-device" | "insecure-source";

export interface Shield {
    readonly color: "red" | "grey" | "none";
    readonly code: string | null;
    readonly message: string | null;
}

export type DecryptOutcome =
    | {
          readonly kind: "decrypted";
          readonly eventId: string;
          readonly sender: string;
          readonly senderDevice: string | null;
          readonly type: string;
          readonly content: Readonly<Record<string, unknown>>;
          readonly trust: SenderTrust;
          readonly shieldStrict: Shield;
          readonly shieldLax: Shield;
          readonly sessionId: string;
          readonly messageIndex: number;
          readonly replayCheck: ReplayCheck;
      }
    | {
          readonly kind: "replay";
          readonly eventId: string;
          readonly sessionId: string;
          readonly messageIndex: number;
          readonly firstSeenOriginServerTs: number | null;
          readonly earlierThanFirstSeen: boolean;
          readonly earlierCopy: { readonly type: string; readonly content: Readonly<Record<string, unknown>>; readonly trust: SenderTrust } | null;
      }
    | {
          readonly kind: "undecryptable";
          readonly eventId: string;
          readonly reason: UndecryptableReason;
          readonly withheldCode: string | null;
      };

export type ReplayCheck = "recorded" | "same" | "unverifiable" | "not-recorded";

export type UndecryptableReason = "missing-key" | "not-hybrid" | "sender-mismatch" | "failed";

// ---------------------------------------------------------------- events (passed on to the UI layer as they are)

export type IdentityState =
    | { readonly kind: "unknown"; readonly userId: string }
    | { readonly kind: "pinned"; readonly userId: string; readonly masterKey: string }
    | { readonly kind: "verified"; readonly userId: string; readonly masterKey: string }
    | {
          readonly kind: "changed";
          readonly userId: string;
          readonly masterKey: string;
          readonly previousMasterKey: string | null;
          readonly was: "pinned" | "verified";
      }
    | { readonly kind: "own"; readonly userId: string; readonly masterKey: string; readonly verified: boolean };

export interface CrossSigningState {
    readonly status: "needs-bootstrap" | "verify-this-device" | "waiting-for-secrets" | "ready";
    readonly heldIdentity: HeldIdentity;
    readonly hasMaster: boolean;
    readonly hasSelfSigning: boolean;
    readonly hasUserSigning: boolean;
    readonly ownIdentityVerified: boolean;
    readonly thisDeviceSigned: boolean;
    readonly thisDeviceTrusted: boolean;
}

export type VerificationPhase =
    | "requested"
    | "incoming"
    | "ready"
    | "sas-incoming"
    | "sas-started"
    | "emoji"
    | "confirmed"
    | "qr-shown"
    | "qr-scanned-by-other"
    | "qr-reciprocated"
    | "done"
    | "cancelled";

export interface VerificationEmoji {
    readonly symbol: string;
    readonly description: string;
}

export interface VerificationState {
    readonly flowId: string;
    readonly otherUserId: string;
    readonly otherDeviceId: string | null;
    readonly ownDevice: boolean;
    readonly weStarted: boolean;
    readonly phase: VerificationPhase;
    readonly emoji: readonly VerificationEmoji[] | null;
    readonly qrCode: string | null;
    readonly cancelReason: string | null;
}

export interface PrekeyHealthReport {
    readonly needsRetirement: boolean;
    readonly waitingForUpload: boolean;
    readonly waitingReports: number;
    readonly rotationHeldBack: string | null;
    readonly lastError: string | null;
    readonly problems: readonly PrekeyProblem[];
}

export type PrekeyProblem = "needs-retirement" | "upload-stuck" | "rotation-held-back" | "upkeep-error";

export interface DeviceInfo {
    readonly userId: string;
    readonly deviceId: string;
    readonly displayName: string | null;
    readonly signedByOwner: boolean;
    readonly verified: boolean;
    readonly blacklisted: boolean;
    readonly isThisDevice: boolean;
}

export interface AcknowledgeOutcome {
    readonly action: "pinned" | "withdrawn" | "nothing";
    readonly syncWithinMs: number;
}

export type CryptoEvent =
    | { readonly type: "verification"; readonly state: VerificationState }
    | { readonly type: "identity-changed"; readonly userId: string; readonly state: IdentityState }
    | { readonly type: "prekey-health"; readonly health: PrekeyHealthReport }
    | { readonly type: "prekeys-retired"; readonly reason: "health" | "restore" }
    | { readonly type: "replay-detected"; readonly roomId: string; readonly eventId: string; readonly sessionId: string; readonly messageIndex: number }
    | { readonly type: "module-stopped"; readonly reason: string; readonly restartRealm: boolean }
    | { readonly type: "own-cross-signing"; readonly state: CrossSigningState }
    | { readonly type: "events-dropped"; readonly count: number };

// ---------------------------------------------------------------- the part of the port this library calls

/**
 * The methods of `CryptoPort` the sync loop, the decrypt pipeline and the
 * send path call: exactly `Pick<CryptoPort, …>` of the package's port (the
 * drift test checks it). Any `CryptoPort` (the worker client, `WasmCrypto`,
 * a native bridge) is one.
 */
export interface ChatCryptoPort {
    receiveSync(sync: SyncInput): Promise<Result<SyncOutput>>;
    setRoomEncryption(roomId: string, content: RoomEncryptionContent): Promise<Result<RoomEncryptionOutcome>>;
    prepareRoom(roomId: string, members: readonly string[]): Promise<Result<PrepareOutcome>>;
    encryptRoomEvent(input: EncryptInput): Promise<Result<EncryptedContent>>;
    decryptRoomEvent(input: DecryptInput): Promise<Result<DecryptOutcome>>;
    takeEvents(): Promise<Result<readonly CryptoEvent[]>>;
}

/** The method names in `ChatCryptoPort`. */
export const CHAT_PORT_METHODS = ["receiveSync", "setRoomEncryption", "prepareRoom", "encryptRoomEvent", "decryptRoomEvent", "takeEvents"] as const;

/**
 * The methods of `CryptoPort` the trust, verification, and identity UI calls (C6):
 * exactly `Pick<CryptoPort, …>` of the package's port.
 */
export interface TrustCryptoPort {
    userDevices(userId: string): Promise<Result<readonly DeviceInfo[]>>;
    identityState(userId: string): Promise<Result<IdentityState>>;
    acknowledgeIdentityChange(userId: string): Promise<Result<AcknowledgeOutcome>>;
    withdrawVerification(userId: string): Promise<Result<null>>;
    crossSigningStatus(): Promise<Result<CrossSigningState>>;
    startVerification(userId: string, deviceId: string | null): Promise<Result<VerificationState>>;
    acceptVerification(flowId: string): Promise<Result<VerificationState>>;
    startSas(flowId: string): Promise<Result<VerificationState>>;
    acceptSas(flowId: string): Promise<Result<VerificationState>>;
    confirmSas(flowId: string): Promise<Result<VerificationState>>;
    rejectSas(flowId: string): Promise<Result<VerificationState>>;
    cancelVerification(flowId: string): Promise<Result<VerificationState>>;
    verification(flowId: string): Promise<Result<VerificationState>>;
    verifications(): Promise<Result<readonly VerificationState[]>>;
    prekeyHealth(): Promise<Result<PrekeyHealthReport>>;
}

/** The method names in `TrustCryptoPort`. */
export const TRUST_PORT_METHODS = [
    "userDevices",
    "identityState",
    "acknowledgeIdentityChange",
    "withdrawVerification",
    "crossSigningStatus",
    "startVerification",
    "acceptVerification",
    "startSas",
    "acceptSas",
    "confirmSas",
    "rejectSas",
    "cancelVerification",
    "verification",
    "verifications",
    "prekeyHealth",
] as const;

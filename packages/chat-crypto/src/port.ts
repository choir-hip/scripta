// The crypto interface the chat client codes against. Everything that
// crosses it is plain data (strings, numbers, booleans, plain objects and
// arrays), so the same interface can be carried over a message channel: to a
// dedicated worker that runs the WebAssembly binding (worker-protocol/), or
// to a native plugin on mobile. Every method is async and resolves to a
// `Result`: a typed value or a typed error, never a thrown string.
//
// The JSON rule, so that a bridge which carries JSON (a native plugin)
// carries the port unchanged: no value is ever `undefined`. A method with
// nothing to return answers `{ ok: true, value: null }`; an output field
// with no value is `null`, never missing; an optional input field may be
// left out or set to null, with the same meaning. Binary data (a QR code)
// crosses as unpadded base64url text, never as a `Uint8Array`.
//
// What is deliberately not here, and why, is listed in README.md ("What the
// port does not offer"): key backup, key export and import, history sharing,
// dehydrated devices, QR login, forwarded room keys, libolm migration and
// attachment encryption.

import type { RequestKind } from "./transport.ts";

/** A typed success or a typed failure. Methods of the port never reject. */
export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: CryptoError };

/** Why an operation failed. `code` is the discriminant; every variant carries a `message` for logs, never for people. */
export type CryptoError =
    /** The crypto module stopped (a trap, a hang past the call timeout, or a stop reported by the binding). Nothing works until `recreate()`. `restartRealm`: the module can only come back in a new worker or page. */
    | { readonly code: "module-stopped"; readonly message: string; readonly restartRealm: boolean }
    | { readonly code: "not-open"; readonly message: string }
    | { readonly code: "already-open"; readonly message: string }
    /** Another machine in this realm already has this store open (one machine per store). */
    | { readonly code: "store-in-use"; readonly message: string }
    /** An argument failed validation before it reached the crypto module. */
    | { readonly code: "invalid-argument"; readonly message: string; readonly argument: string }
    /** A sync is being processed; feed the next one after it resolves. */
    | { readonly code: "sync-in-flight"; readonly message: string }
    /**
     * Not the sync expected next: the last one failed and must be fed again,
     * or this one's `since` is not the position last released (an older
     * sync, or one skipped). `expectedSince` is what is expected. The way
     * out, whatever the state: an initial sync (`since: null`), which is
     * always accepted (README, "Starting over").
     */
    | { readonly code: "sync-out-of-order"; readonly message: string; readonly expectedSince: string | null }
    /**
     * This sync's crypto processing failed: keep the old sync position and
     * feed the same sync again (it resumes where it stopped), or start over
     * with an initial sync. A sync the driver's storage refused answers
     * `storage-failed` instead.
     */
    | { readonly code: "sync-failed"; readonly message: string }
    /**
     * This sync failed again even fed event by event (after three failed
     * attempts): feeding it again will not help. Keep the old position and
     * start over with an initial sync (`since: null`), as after
     * `M_UNKNOWN_POS` (README, "Starting over"). What the abandoned sync had
     * already collected is handed out with the initial sync's result, except
     * when this answer came from the bound on what a sync not released may
     * hold: those results were cleared, and their content may be lost
     * uncounted (retry decrypting the timeline's pending events).
     */
    | { readonly code: "sync-unprocessable"; readonly message: string }
    /**
     * The client's transport could not deliver a request the operation
     * needed. `request` is that request's kind (null when not one request):
     * for `resetCrossSigning`, `"signing-keys-upload"` means the identity
     * upload and its interactive auth failed (the transport knows the step
     * and keeps the reason: README, "Identity reset"); any other kind is the
     * network, and retrying costs no reset.
     */
    | { readonly code: "transport-failed"; readonly message: string; readonly retryable: boolean; readonly request: RequestKind | null }
    /** The room has no stored encryption settings yet: feed its `m.room.encryption` state with `setRoomEncryption`. */
    | { readonly code: "room-not-encrypted"; readonly message: string }
    /** The room's encryption names another algorithm: this build does not send into it. */
    | { readonly code: "room-unsupported"; readonly message: string; readonly algorithm: string | null }
    /** Sending is paused: these users' identities changed and the change is not acknowledged. */
    | { readonly code: "identity-needs-acknowledgement"; readonly message: string; readonly users: readonly string[] }
    /** Our own cross-signing is not ready to send: set it up (first login) or verify this device. */
    | { readonly code: "own-identity-not-ready"; readonly message: string; readonly reason: "cross-signing-not-set-up" | "device-not-verified" }
    /** The room key could not be shared and used even after preparing again. */
    | { readonly code: "room-key-not-shared"; readonly message: string }
    /** Key claims for new devices did not settle within the bound. */
    | { readonly code: "claims-did-not-settle"; readonly message: string }
    /** Retirement refused: health does not ask for it and no restore was named. */
    | { readonly code: "retirement-not-needed"; readonly message: string }
    /** Retirement refused while keys wait for upload, and the upload could not be sent. */
    | { readonly code: "keys-waiting-for-upload"; readonly message: string }
    /** No verification flow with this id. */
    | { readonly code: "unknown-verification"; readonly message: string }
    /** The verification is not in a phase where this step applies. */
    | { readonly code: "verification-step-refused"; readonly message: string; readonly phase: VerificationPhase }
    /** Bootstrap refused: an identity exists on the server and this device holds none of its keys; verify this device from another one. */
    | { readonly code: "identity-exists"; readonly message: string }
    /**
     * A reset of our identity did not finish (its upload failed, or the
     * process stopped). While it is pending, the port is in quarantine:
     * every method `PENDING_RESET_POLICY` does not allow answers this
     * (anything that signs, trusts, sends room keys or uploads on behalf of
     * an identity the server does not hold yet). Finish it with
     * `resetCrossSigning(RESET_CONFIRMATION)`, which sends the same keys
     * again, or abandon it (README, "Identity reset"). `abandonIdentityReset`
     * answers it too when the machine did not let go of the reset's
     * identity: the reset stays pending; try again.
     */
    | { readonly code: "identity-reset-pending"; readonly message: string }
    /**
     * `abandonIdentityReset` refused: the server has accepted the reset's
     * identity (stage "signatures", or found on the server), so abandoning
     * would leave this device on an identity it then cannot finish, and a
     * new reset would cost one of the day's three. Finish it instead with
     * `resetCrossSigning(RESET_CONFIRMATION)`: only this device's
     * signatures are left, at no cost.
     */
    | { readonly code: "identity-reset-accepted"; readonly message: string }
    /**
     * A pending reset was dropped, nothing sent: the identity on the server
     * changed since it began (another device reset it), or this device no
     * longer holds the keys of the identity it would send. Read
     * `crossSigningStatus` and go on from there (README, "Identity reset").
     */
    | { readonly code: "identity-reset-stale"; readonly message: string; readonly reason: "identity-changed" | "keys-lost" }
    /** No identity is known for this user yet. */
    | { readonly code: "unknown-identity"; readonly message: string }
    /** The driver's own storage refused a read or write: nothing was handed out; try again. */
    | { readonly code: "storage-failed"; readonly message: string }
    /**
     * The open store was deleted under this instance: another tab's
     * `destroy()`, or the browser clearing the site's data. Permanent:
     * every call answers this (no retry helps) until `close()` (or
     * `destroy()` of that store), after which a new store may be opened,
     * as a new device (README, "Two tabs and `destroy()`").
     */
    | { readonly code: "store-deleted"; readonly message: string }
    /**
     * The store is not available now, its data intact: an open that did not
     * finish in time, or a connection closed under the instance (another
     * tab upgraded the database, or the browser closed it, as WebKit does
     * when an app is backgrounded). `recreate()`, or `close()` and `open()`,
     * reopens it.
     */
    | { readonly code: "store-unavailable"; readonly message: string }
    /**
     * `open` found a crypto store whose driver storage is missing (a
     * `destroy()` that deleted the driver's database and then failed): its
     * replay records, sync position and accepted identities are gone, so
     * it is not opened. Call `destroy()` again to finish, then open a new
     * store (README, "Two tabs and `destroy()`").
     */
    | { readonly code: "store-incomplete"; readonly message: string }
    /**
     * The store's driver storage exists, sealed under another passphrase:
     * this is not the store's passphrase. Nothing was opened or written.
     * Open it with the right one; never destroy it for this.
     */
    | { readonly code: "wrong-passphrase"; readonly message: string }
    /** Opened in decrypt-only mode: this call would send or write, so it is refused. */
    | { readonly code: "read-only"; readonly message: string }
    /** The two sides of the worker protocol speak different versions. */
    | { readonly code: "protocol-mismatch"; readonly message: string; readonly expected: number; readonly received: number | null }
    /**
     * Anything else. The message is a fixed description with the failing
     * call's name, never the crypto module's own text (which could quote
     * plaintext); for logs only.
     */
    | { readonly code: "internal"; readonly message: string };

export type CryptoErrorCode = CryptoError["code"];

// ---------------------------------------------------------------- lifecycle

export interface OpenParams {
    /** `@local:server`. */
    readonly userId: string;
    readonly deviceId: string;
    /**
     * The persistent store's name (IndexedDB in a browser), or `null` for a
     * store in memory that is lost with the instance (tests only).
     */
    readonly storeName: string | null;
    /**
     * The key the store (and the driver's own records) are encrypted with at
     * rest; required with a `storeName`. A random per-device secret the
     * client keeps on this device only (README, "The caller's duties").
     */
    readonly passphrase: string | null;
    /**
     * "full" (the default; left out or null means it) or "decrypt-only": a
     * second process on the same store (a notification extension) that
     * sends nothing, writes nothing to the driver's storage, and only
     * decrypts with the keys it has. Opening it rewrites one marker in the
     * crypto store (README, "Two processes on one store"): open it only
     * while holding the store's lease.
     */
    readonly mode?: OpenMode | null;
}

export type OpenMode = "full" | "decrypt-only";

export interface OpenInfo {
    readonly userId: string;
    readonly deviceId: string;
    /** This device's public identity keys, unpadded base64. */
    readonly identityKeys: { readonly ed25519: string; readonly curve25519: string };
    readonly mode: OpenMode;
}

export interface HealthReport {
    readonly open: boolean;
    /** True once the module stopped; then only `recreate()` helps. */
    readonly moduleStopped: boolean;
    readonly restartRealm: boolean;
    /** Why it stopped, for logs. */
    readonly stopReason: string | null;
    readonly prekeys: PrekeyHealthReport | null;
    readonly mode: OpenMode | null;
    /**
     * Whether this device is trusted by its own identity (signed by it, and
     * the identity verified here). False: it cannot send, and nobody shares
     * room keys with it, so reading yields `missing-key`. Null when unknown
     * (not open, or stopped).
     */
    readonly thisDeviceTrusted: boolean | null;
}

// ---------------------------------------------------------------- sync

/** The crypto half of one `/sync` response. */
export interface SyncInput {
    /** The position this sync was requested from (`since`), or null for the first. */
    readonly since: string | null;
    /** The response's `next_batch`: released back to the caller only once this sync's crypto processing succeeded. */
    readonly nextBatch: string;
    /** `to_device.events`, as received. */
    readonly toDevice: readonly ToDeviceEventJson[];
    readonly deviceLists: { readonly changed: readonly string[]; readonly left: readonly string[] };
    /** `device_one_time_keys_count`, or null when the response has none. */
    readonly oneTimeKeyCounts: Readonly<Record<string, number>> | null;
    /** `device_unused_fallback_key_types`, or null when the response has none. */
    readonly unusedFallbackKeyTypes: readonly string[] | null;
}

/** A to-device event as the homeserver delivers it. */
export interface ToDeviceEventJson {
    readonly sender: string;
    readonly type: string;
    readonly content: Readonly<Record<string, unknown>>;
    readonly [key: string]: unknown;
}

export interface SyncOutput {
    /** The sync position to persist now: this sync's crypto processing is stored. */
    readonly nextBatch: string;
    /** To-device events for the client (not the crypto protocol's own), each once. */
    readonly toDevice: readonly ClientToDeviceEvent[];
    /** Room keys that arrived in this sync: retry undecryptable events of these sessions. */
    readonly roomKeys: readonly RoomKeyArrival[];
    /** To-device events that could not be decrypted (held or refused), counted. */
    readonly undecryptableToDevice: number;
    /**
     * To-device events fed again after the module stopped while they were
     * being processed, that came back undecryptable: their first processing
     * may have been stored by the machine without being reported (an Olm
     * message decrypts once). What they carried is lost to the client: a
     * room key still reached the machine (so retry decrypting the timeline's
     * pending events), but its arrival notice, an encrypted app event or a
     * verification step did not (a verification may need restarting).
     * Distinct from `undecryptableToDevice` (README, "Large syncs").
     */
    readonly possiblyProcessedToDevice: number;
    /**
     * To-device events not kept, counted (README, "Large syncs"): larger
     * than 1 MiB as JSON, not an event (no sender, type or content) or not
     * well-formed Unicode (`malformed`), refused by the machine on their own
     * after the sync was refused three times (`refused`), or alone in flight
     * at two stops of the module (`trapped`). A sync never stops on its
     * events. `details` names up to 32 of them (sender and type when they had
     * them, and the reason), for the log.
     */
    readonly droppedToDevice: {
        readonly tooLarge: number;
        readonly malformed: number;
        readonly refused: number;
        readonly trapped: number;
        readonly details: readonly DropDetail[];
    };
    /** What happened to the requests sent after the sync. */
    readonly requests: FlushReport;
    /**
     * True when this sync was processed before and its result is handed out
     * again from the driver's storage (the earlier answer never reached the
     * caller, for example because the worker was stopped): the same events.
     */
    readonly fromStore: boolean;
    /**
     * The sync's crypto processing is stored, so `nextBatch` is released;
     * the work after it (requests, claims, verification, health) failed with
     * this, or null. A `module-stopped` here means: persist `nextBatch`, then
     * `recreate()`.
     */
    readonly followUpError: CryptoError | null;
}

export interface ClientToDeviceEvent {
    /**
     * A stable id. A decrypted event the crypto crate releases a second time
     * (after a restart) has the same id and is delivered once; see the
     * README for the limit (identical content from one device).
     */
    readonly id: string;
    readonly sender: string;
    /** The sending device, when the event was encrypted (and so its device is known). */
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
    /** The kinds of the requests that failed (for example "keys-query"). */
    readonly failedKinds: readonly string[];
}

// ---------------------------------------------------------------- rooms

/** The content of a room's `m.room.encryption` state event. */
export interface RoomEncryptionContent {
    readonly algorithm: string;
    readonly rotation_period_ms?: number;
    readonly rotation_period_msgs?: number;
    readonly [key: string]: unknown;
}

export type RoomEncryptionOutcome =
    /** Stored for the first time. */
    | { readonly status: "stored" }
    /** The same settings as stored: nothing to do. */
    | { readonly status: "unchanged" }
    /** The options changed; settings are written once, so the stored ones stay in force. Report it. */
    | { readonly status: "kept-stored"; readonly stored: RoomEncryptionSettings }
    /** The room names another algorithm (now or before): unsupported from now on; nothing is stored or sent. */
    | { readonly status: "unsupported"; readonly algorithm: string };

export interface RoomEncryptionSettings {
    readonly algorithm: string;
    readonly rotationPeriodMs: number | null;
    readonly rotationPeriodMessages: number | null;
}

export type RoomSupport =
    | { readonly status: "hybrid"; readonly settings: RoomEncryptionSettings }
    | { readonly status: "not-encrypted" }
    | { readonly status: "unsupported"; readonly algorithm: string | null };

export interface PrepareOutcome {
    /** Rounds of key claims it took (each claim answered before the next). */
    readonly claimRounds: number;
    /** To-device requests the room key share sent. */
    readonly sharedWith: number;
}

export interface EncryptInput {
    readonly roomId: string;
    /** Every member the event is for (joined, and invited where history visibility allows). */
    readonly members: readonly string[];
    readonly type: string;
    readonly content: Readonly<Record<string, unknown>>;
}

/** The `m.room.encrypted` content to send. */
export interface EncryptedContent {
    readonly type: "m.room.encrypted";
    readonly content: Readonly<Record<string, unknown>>;
}

export interface DecryptInput {
    readonly roomId: string;
    /** The `m.room.encrypted` event as received (with `event_id` and `sender`). */
    readonly event: Readonly<Record<string, unknown>>;
}

/**
 * What is known of a decrypted event's sender. Read before rendering, every
 * time; there is no default. Fixed when the room key was first used: it does
 * not update for events already decrypted.
 */
export type SenderTrust =
    /** The room key came from a device signed by its owner's identity, which is verified. */
    | "verified"
    /** The device is signed by its owner's identity, which is pinned (seen) but not verified. */
    | "unverified"
    /** The owner's identity was verified before and has changed since. */
    | "identity-changed"
    /** The owner's identity does not sign the device. */
    | "unsigned-device"
    /** The device that sent the room key is not known. */
    | "unknown-device"
    /** The room key came from a source that cannot vouch for it. */
    | "insecure-source";

/**
 * Upstream's shield. Clients use `color` and `code` only: `message` is
 * upstream's English, for logs. A colour the binding adds later reads as red.
 */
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
          /** The plaintext event's type and content. */
          readonly type: string;
          readonly content: Readonly<Record<string, unknown>>;
          readonly trust: SenderTrust;
          readonly shieldStrict: Shield;
          readonly shieldLax: Shield;
          readonly sessionId: string;
          readonly messageIndex: number;
          /**
           * The replay check: "recorded" (first seen, now recorded), "same"
           * (this event seen before), "unverifiable" (past the per-session
           * bound: show it, with a caution), "not-recorded" (a decrypt-only
           * process saw it first; the main process records it).
           */
          readonly replayCheck: ReplayCheck;
      }
    /**
     * Another event already carried this (session, message index). The
     * client finds that copy by `sessionId` and `messageIndex` (it was given
     * them when it decrypted it) and shows, of the copies, only the one with
     * the earliest origin_server_ts: when `earlierThanFirstSeen`, that is
     * this one, and `earlierCopy` holds its plaintext.
     */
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
          /** A withheld code the sender's device gave, if any (for the text shown). */
          readonly withheldCode: string | null;
      };

export type ReplayCheck = "recorded" | "same" | "unverifiable" | "not-recorded";

export type UndecryptableReason =
    /** The room key (or this message index of it) is not here; retry when it arrives. */
    | "missing-key"
    /** Not encrypted under the hybrid room algorithm, or its key did not come over a hybrid session. */
    | "not-hybrid"
    /** The claimed sender does not own the device that sent the room key, even after fetching the sender's devices. */
    | "sender-mismatch"
    /** Anything else the module refused. */
    | "failed";

// ---------------------------------------------------------------- identity and devices

export interface DeviceInfo {
    readonly userId: string;
    readonly deviceId: string;
    readonly displayName: string | null;
    /** Signed by its owner's cross-signing identity: the trust rule's requirement. */
    readonly signedByOwner: boolean;
    /** Verified: signed by an identity we verified (or our own verified identity). */
    readonly verified: boolean;
    readonly blacklisted: boolean;
    readonly isThisDevice: boolean;
}

export type IdentityState =
    /** No identity is known for this user (none on the server, or not fetched yet). */
    | { readonly kind: "unknown"; readonly userId: string }
    /** Seen and pinned at first sight, not verified. */
    | { readonly kind: "pinned"; readonly userId: string; readonly masterKey: string }
    | { readonly kind: "verified"; readonly userId: string; readonly masterKey: string }
    /**
     * Changed since it was pinned (`was: "pinned"`) or verified (`was:
     * "verified"`): nothing is sent to or taken from this user until
     * `acknowledgeIdentityChange`.
     */
    | {
          readonly kind: "changed";
          readonly userId: string;
          /** The new master key (unpadded base64), to show beside the old one. */
          readonly masterKey: string;
          /** The master key last accepted here (pinned or verified), or null if this device never saw it. */
          readonly previousMasterKey: string | null;
          readonly was: "pinned" | "verified";
      }
    /**
     * Our own identity: verified here (we hold its keys, or verified it from
     * another device) or not. While a reset is pending (`resetPending`), the
     * machine holds the reset's identity as ours, which the server has not
     * accepted yet: it reads `verified: false` until the reset finishes.
     */
    | { readonly kind: "own"; readonly userId: string; readonly masterKey: string; readonly verified: boolean };

export interface AcknowledgeOutcome {
    /** "pinned": the new identity is pinned; "withdrawn": the earlier verification was withdrawn; "nothing": no change was pending. */
    readonly action: "pinned" | "withdrawn" | "nothing";
    /**
     * What the change held back is taken at the next syncs' starts, for 60
     * seconds from its arrival: sync within this many milliseconds.
     */
    readonly syncWithinMs: number;
}

/** Why a to-device event was dropped. */
export type DropReason = "too-large" | "malformed" | "lone-surrogate" | "refused" | "trapped";

/** One dropped to-device event: its sender and type when they were well-formed strings, and why. */
export interface DropDetail {
    readonly sender: string | null;
    readonly type: string | null;
    readonly reason: DropReason;
}

/** Dropped events named per sync (the counts are always complete). */
export const MAX_DROP_DETAILS = 32;

/** What `resetCrossSigning` must be given: the person confirmed replacing the identity. */
export const RESET_CONFIRMATION = "reset-identity";

/** What `abandonIdentityReset` must be given: the person chose not to finish a pending reset. */
export const ABANDON_RESET_CONFIRMATION = "abandon-reset";

export interface CrossSigningState {
    /**
     * - "needs-bootstrap": no identity on the server; call `bootstrapCrossSigning` (first login). After a
     *   first identity whose upload failed (or a first identity's reset abandoned), it reads so with
     *   `hasMaster: true` and `ownIdentityVerified: true`: the keys are held, and the bootstrap uploads them;
     * - "verify-this-device": an identity exists that this device holds no keys of; verify it from another device.
     *   While a reset is pending it reads so too (the reset's identity is not the server's yet): a UI checks
     *   `resetPending` first, and offers to finish or abandon the reset, never a verification;
     * - "waiting-for-secrets": verified from another device, waiting for the identity's keys to arrive;
     * - "ready": this device holds the keys, the identity is verified and this device is signed.
     */
    readonly status: "needs-bootstrap" | "verify-this-device" | "waiting-for-secrets" | "ready";
    /**
     * A reset of the identity started here that did not finish, beside the
     * status (which it never hides): "signing-keys" (the new identity was
     * not accepted yet: finishing runs the interactive auth again, and costs
     * one of the backend's resets) or "signatures" (accepted; only this
     * device's signatures are left). Finish it with
     * `resetCrossSigning(RESET_CONFIRMATION)`, or drop it with
     * `abandonIdentityReset(ABANDON_RESET_CONFIRMATION)`. Null: none.
     */
    readonly resetPending: "signing-keys" | "signatures" | null;
    readonly hasMaster: boolean;
    readonly hasSelfSigning: boolean;
    readonly hasUserSigning: boolean;
    /** False while a reset is pending: its identity is not the server's yet. */
    readonly ownIdentityVerified: boolean;
    readonly thisDeviceSigned: boolean;
    /**
     * Signed by our identity, and that identity verified here. False: this
     * device cannot send (`own-identity-not-ready`), and no other device
     * shares room keys with it, so reading yields `missing-key`.
     */
    readonly thisDeviceTrusted: boolean;
}

// ---------------------------------------------------------------- verification

export type VerificationPhase =
    /** We asked; the other side has not answered. */
    | "requested"
    /** The other side asked us: accept or cancel. */
    | "incoming"
    /** Both sides are ready: either may start the emoji comparison. */
    | "ready"
    /** The other side started the comparison: accept it. */
    | "sas-incoming"
    /** The comparison is starting (keys being exchanged). */
    | "sas-started"
    /** Compare the seven emoji with the other device, then confirm or reject. */
    | "emoji"
    /** We confirmed; waiting for the other side. */
    | "confirmed"
    /** We show a QR code (`qrCode`) for the other device to scan. */
    | "qr-shown"
    /** The other device says it scanned our code: confirm it (`confirmQrScanned`) if it did. */
    | "qr-scanned-by-other"
    /** We scanned the other device's code; waiting for it to confirm. */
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
    /** The seven emoji, in the "emoji" and "confirmed" phases. */
    readonly emoji: readonly VerificationEmoji[] | null;
    /** The QR code to show (its bytes, unpadded base64url), in the "qr-shown" phase. */
    readonly qrCode: string | null;
    readonly cancelReason: string | null;
}

// ---------------------------------------------------------------- prekeys

export interface PrekeyHealthReport {
    readonly needsRetirement: boolean;
    readonly waitingForUpload: boolean;
    readonly waitingReports: number;
    readonly rotationHeldBack: string | null;
    readonly lastError: string | null;
    /** What to surface, derived from the above. */
    readonly problems: readonly PrekeyProblem[];
}

export type PrekeyProblem = "needs-retirement" | "upload-stuck" | "rotation-held-back" | "upkeep-error";

// ---------------------------------------------------------------- events

/** Events the client takes with `takeEvents()`: plain data, in order. */
export type CryptoEvent =
    | { readonly type: "verification"; readonly state: VerificationState }
    | { readonly type: "identity-changed"; readonly userId: string; readonly state: IdentityState }
    | { readonly type: "prekey-health"; readonly health: PrekeyHealthReport }
    | { readonly type: "prekeys-retired"; readonly reason: "health" | "restore" }
    | { readonly type: "replay-detected"; readonly roomId: string; readonly eventId: string; readonly sessionId: string; readonly messageIndex: number }
    | { readonly type: "module-stopped"; readonly reason: string; readonly restartRealm: boolean }
    | { readonly type: "own-cross-signing"; readonly state: CrossSigningState }
    /** The queue was full: this many older events were dropped. */
    | { readonly type: "events-dropped"; readonly count: number };

// ---------------------------------------------------------------- the port

export interface CryptoPort {
    /** Opens the machine on its store (one machine per store) and the driver's own storage beside it. */
    open(params: OpenParams): Promise<Result<OpenInfo>>;
    close(): Promise<Result<null>>;
    /**
     * Closes the store if it is open, and deletes it: the crypto store's
     * databases and the driver's own. For sign-out and for "this browser's
     * data was lost". Idempotent; works when the module stopped (it never
     * calls into a stopped module).
     */
    destroy(storeName: string): Promise<Result<null>>;
    health(): Promise<Result<HealthReport>>;
    /**
     * Drops the machine and opens it again from the store with the same
     * parameters. After the module stopped, a realm that cannot load a new
     * module instance answers `module-stopped` with `restartRealm: true`;
     * the worker protocol's client then starts a new worker.
     */
    recreate(): Promise<Result<OpenInfo>>;

    /** The crypto half of one sync. Single flight; see `SyncInput`, `SyncOutput` and the errors. */
    receiveSync(sync: SyncInput): Promise<Result<SyncOutput>>;
    /** Sends the requests the machine has waiting (one key upload at a time). */
    flushRequests(): Promise<Result<FlushReport>>;

    /** Feeds a room's `m.room.encryption` state. Settings are written once. */
    setRoomEncryption(roomId: string, content: RoomEncryptionContent): Promise<Result<RoomEncryptionOutcome>>;
    roomSupport(roomId: string): Promise<Result<RoomSupport>>;
    /** Tracks the members, waits for their key queries, claims keys until nothing is missing, and shares the room key. */
    prepareRoom(roomId: string, members: readonly string[]): Promise<Result<PrepareOutcome>>;
    /** Prepares the room, then encrypts (the checked call only). */
    encryptRoomEvent(input: EncryptInput): Promise<Result<EncryptedContent>>;
    /** Decrypts (the checked call only), with explicit trust and the replay verdict. */
    decryptRoomEvent(input: DecryptInput): Promise<Result<DecryptOutcome>>;

    userDevices(userId: string): Promise<Result<readonly DeviceInfo[]>>;
    identityState(userId: string): Promise<Result<IdentityState>>;
    /** Accepts a changed identity: pins it, or withdraws the earlier verification. */
    acknowledgeIdentityChange(userId: string): Promise<Result<AcknowledgeOutcome>>;
    withdrawVerification(userId: string): Promise<Result<null>>;
    crossSigningStatus(): Promise<Result<CrossSigningState>>;
    /** First login: uploads the device keys, then the new identity, then this device's signature. */
    bootstrapCrossSigning(): Promise<Result<CrossSigningState>>;
    /**
     * Replaces our identity with a new one made here (every device lost).
     * Every contact sees the identity change, and the backend allows few
     * resets a day, so the caller must pass `RESET_CONFIRMATION` (the
     * literal "reset-identity") once the person confirmed; anything else is
     * `invalid-argument`. Its signing-keys upload carries
     * `interactiveAuth: "identity-reset"`: the transport runs the
     * homeserver's interactive auth for it (README, "Identity reset") and
     * answers once the upload is accepted. The uploads are kept until they
     * are: if one fails, `resetPending` says which is left, and calling this
     * again sends the same keys rather than new ones, after checking that
     * the server's identity is still the one the reset set out to replace
     * and that this device still holds the new keys (else
     * `identity-reset-stale`, and the pending reset is dropped).
     */
    resetCrossSigning(confirmation: typeof RESET_CONFIRMATION): Promise<Result<CrossSigningState>>;

    /**
     * Drops a pending reset without sending any of it (the person chose
     * another way, such as verifying this device from another one).
     * Refused with `identity-reset-accepted` at stage "signatures", or when
     * the server already holds the reset's identity: finish it instead
     * (`resetCrossSigning`, at no cost). Otherwise it reads our own keys
     * from the server and gives them to the machine, so the machine lets go
     * of the reset's identity and returns to the server's; the record is
     * cleared only once the machine no longer holds the reset's master key
     * (else `identity-reset-pending`, the reset kept: try again or finish).
     * The status then reads as for any device the identity has not
     * verified (`verify-this-device`, `hasMaster: false`), and a
     * verification from another device works. With no identity on the
     * server (a first identity), the record is cleared and the keys kept:
     * `needs-bootstrap` with `hasMaster: true`. The read can fail
     * (`transport-failed`, or an answer that is not a JSON object); the
     * reset then stays pending, and calling this again retries. Takes
     * `ABANDON_RESET_CONFIRMATION` (the literal "abandon-reset"); anything
     * else is `invalid-argument`. With no reset pending it changes nothing.
     */
    abandonIdentityReset(confirmation: typeof ABANDON_RESET_CONFIRMATION): Promise<Result<CrossSigningState>>;

    /**
     * Starts an emoji verification with one device: another of ours, or
     * another user's. With our own user id and `deviceId` null, asks all our
     * other devices (a new device asking to be verified).
     */
    startVerification(userId: string, deviceId: string | null): Promise<Result<VerificationState>>;
    acceptVerification(flowId: string): Promise<Result<VerificationState>>;
    startSas(flowId: string): Promise<Result<VerificationState>>;
    acceptSas(flowId: string): Promise<Result<VerificationState>>;
    /** The emoji match. */
    confirmSas(flowId: string): Promise<Result<VerificationState>>;
    /** The emoji do not match: cancels with the mismatch code. */
    rejectSas(flowId: string): Promise<Result<VerificationState>>;
    cancelVerification(flowId: string): Promise<Result<VerificationState>>;
    /** Shows a QR code for a ready flow ("qr-shown", with `qrCode`). */
    showQrCode(flowId: string): Promise<Result<VerificationState>>;
    /** Scans the other device's QR code (its bytes, unpadded base64url) and tells it so ("qr-reciprocated"). */
    scanQrCode(flowId: string, data: string): Promise<Result<VerificationState>>;
    /** The other device scanned our code: confirm, if the person saw it do so. */
    confirmQrScanned(flowId: string): Promise<Result<VerificationState>>;
    verification(flowId: string): Promise<Result<VerificationState>>;
    verifications(): Promise<Result<readonly VerificationState[]>>;

    prekeyHealth(): Promise<Result<PrekeyHealthReport>>;
    /**
     * Retires the fallback keys. Refused unless health reports
     * `needsRetirement` or `afterKnownRestore` says this device was restored
     * from a copy of its store: it is destructive.
     */
    retireAfterRestore(options: { readonly afterKnownRestore: boolean }): Promise<Result<null>>;

    /** Takes (and clears) the queued events. */
    takeEvents(): Promise<Result<readonly CryptoEvent[]>>;
}

/** The names of the port's methods, for the worker protocol. */
export const PORT_METHODS = [
    "open",
    "close",
    "destroy",
    "health",
    "recreate",
    "receiveSync",
    "flushRequests",
    "setRoomEncryption",
    "roomSupport",
    "prepareRoom",
    "encryptRoomEvent",
    "decryptRoomEvent",
    "userDevices",
    "identityState",
    "acknowledgeIdentityChange",
    "withdrawVerification",
    "crossSigningStatus",
    "bootstrapCrossSigning",
    "resetCrossSigning",
    "abandonIdentityReset",
    "startVerification",
    "acceptVerification",
    "startSas",
    "acceptSas",
    "confirmSas",
    "rejectSas",
    "cancelVerification",
    "showQrCode",
    "scanQrCode",
    "confirmQrScanned",
    "verification",
    "verifications",
    "prekeyHealth",
    "retireAfterRestore",
    "takeEvents",
] as const satisfies readonly (keyof CryptoPort)[];

export type PortMethod = (typeof PORT_METHODS)[number];

/**
 * The quarantine while a reset is pending (`resetPending` set): what each
 * port method may do then. One row per method; the driver refuses every
 * method whose row is not "allowed" (and any method with no row) with
 * `identity-reset-pending`. While a reset is pending, the machine holds an
 * identity the server has not accepted: nothing may sign, trust, send room
 * keys or upload on its behalf, and nothing may make it a second time.
 */
export const PENDING_RESET_POLICY = {
    // Lifecycle: the store must stay usable and removable.
    open: "allowed",
    close: "allowed",
    destroy: "allowed",
    health: "allowed",
    recreate: "allowed",
    // Receiving goes on (held messages, room keys, the device lists); the request loop withholds signature uploads.
    receiveSync: "allowed",
    flushRequests: "allowed",
    // Local room settings: no signature, no upload.
    setRoomEncryption: "allowed",
    roomSupport: "allowed",
    // Sending is refused: a room key shared now goes out from a device whose own identity the server does not
    // hold (without a reset the same device answers own-identity-not-ready).
    prepareRoom: "refused",
    encryptRoomEvent: "refused",
    decryptRoomEvent: "allowed",
    userDevices: "allowed",
    identityState: "allowed",
    // Trust decisions about others are made by the identity: refused.
    acknowledgeIdentityChange: "refused",
    withdrawVerification: "refused",
    crossSigningStatus: "allowed",
    bootstrapCrossSigning: "refused",
    // Finishing the reset (and a second reset is the same call: it resumes this one, never makes another).
    resetCrossSigning: "allowed",
    abandonIdentityReset: "allowed",
    // A verification signs the other side with the unaccepted identity: refused, every step.
    startVerification: "refused",
    acceptVerification: "refused",
    startSas: "refused",
    acceptSas: "refused",
    confirmSas: "refused",
    showQrCode: "refused",
    scanQrCode: "refused",
    confirmQrScanned: "refused",
    // Ending one signs nothing.
    rejectSas: "allowed",
    cancelVerification: "allowed",
    verification: "allowed",
    verifications: "allowed",
    prekeyHealth: "allowed",
    // Uploads keys of this device: it waits for the identity to be settled.
    retireAfterRestore: "refused",
    takeEvents: "allowed",
} as const satisfies Record<PortMethod, "allowed" | "refused">;

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T = never>(error: CryptoError): Result<T> => ({ ok: false, error });

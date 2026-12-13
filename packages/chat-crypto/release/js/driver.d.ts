import { type CoreFactory, type CoreStoreDestroyer, type CoreToDevice, type CryptoCore } from "./core.ts";
import { type AcknowledgeOutcome, type ClientToDeviceEvent, type CrossSigningState, type CryptoError, type CryptoEvent, type CryptoPort, type DecryptInput, type DecryptOutcome, type DeviceInfo, type DropDetail, type EncryptedContent, type EncryptInput, type FlushReport, type HealthReport, type IdentityState, type OpenInfo, type OpenMode, type OpenParams, type PrekeyHealthReport, type PrepareOutcome, type Result, type RoomEncryptionContent, type RoomEncryptionOutcome, type RoomEncryptionSettings, type RoomKeyArrival, type RoomSupport, type SyncInput, type SyncOutput, type ToDeviceEventJson, type VerificationState } from "./port.ts";
import { ReplayGuard, type ReplayVerdict } from "./replay.ts";
import { type DriverStorage, type DriverStorageFactory } from "./storage.ts";
import type { CryptoTransport, OutgoingRequest, TransportResponse } from "./transport.ts";
/** The hybrid room algorithm's name, as `m.room.encryption` carries it. */
export declare const HYBRID_ROOM_ALGORITHM = "x.megolm.v1.aes-sha2.olm-mlkem768";
/** How long a message held for its sender's trust waits (the hybrid build's hold). */
export declare const HOLD_MS = 60000;
export interface DriverLimits {
    /** Rounds of `getMissingSessions` before giving up (each claim answered first). */
    readonly claimRounds: number;
    /** Passes of the drain (each pass sends what `outgoingRequests` hands out). */
    readonly flushPasses: number;
    /** `waitingReports` from which an upload counts as stuck. */
    readonly uploadStuckReports: number;
    /** Queued events kept for `takeEvents`. */
    readonly eventQueue: number;
    /** Failed requests kept for a retry. */
    readonly retryQueue: number;
    /** To-device events given to the machine in one call (README, "Large syncs"). */
    readonly sliceEvents: number;
    /** JSON size of the to-device events given to the machine in one call. */
    readonly sliceBytes: number;
    /** A to-device event larger than this as JSON is dropped (and counted). */
    readonly maxEventBytes: number;
    /** The machine's refusals of a sync (from one `since`) after which the refused step's events are fed one at a time. */
    readonly isolateAfterFailures: number;
    /**
     * Stops attributed to the sync call an event was in flight in (a trap
     * in it, or its guard) after which it is fed alone (from a slice of any
     * size), or dropped as `trapped` (alone): two and two, four in all.
     */
    readonly trapsPerEvent: number;
    /**
     * Stops of any cause with an event in flight (the page's timeout, a
     * reload, another call's trap) after which it is fed alone, or dropped
     * as `trapped` (alone): a hang the module's guard cannot see still ends.
     */
    readonly stopsPerEvent: number;
    /** Events, and JSON bytes, held from fed steps of a sync not released yet; past either, `sync-unprocessable`. */
    readonly maxHeldEvents: number;
    readonly maxHeldBytes: number;
}
export declare const DEFAULT_LIMITS: DriverLimits;
export interface DriverOptions {
    /** Opens the machine. A second call (recreate) must give an instance sharing nothing in memory with the first. */
    readonly core: CoreFactory;
    /** Deletes a crypto store (for `destroy()`); none for a core whose stores live only in memory. */
    readonly destroyCoreStore?: CoreStoreDestroyer;
    /**
     * Whether a crypto store of that name exists, read before it is opened
     * (null: cannot tell). A full open of an existing crypto store whose
     * driver storage was never written (a destroy that did not finish) is
     * refused with `store-incomplete`.
     */
    readonly coreStoreExists?: (storeName: string) => Promise<boolean | null>;
    readonly transport: CryptoTransport;
    readonly storage: DriverStorageFactory;
    /**
     * Whether `core` can still give a working instance in this realm after
     * the module stopped. The WebAssembly module cannot be unloaded from its
     * realm, so for it this is false and recreation is a new worker.
     */
    readonly recreateAfterStop: boolean;
    readonly limits?: Partial<DriverLimits>;
    readonly now?: () => number;
    /** The room algorithm this core speaks (default: the hybrid one); every other is unsupported. */
    readonly roomAlgorithm?: string;
    /** Optional predicate refusing listed users from `prepareRoom` and `encryptRoomEvent`. */
    readonly refuseUsers?: (userId: string) => boolean;
}
interface OwnIdentityRecord {
    readonly master: string;
    readonly accepted: boolean;
}
interface StoredPosition {
    /** The `since` the next sync must carry: the last `nextBatch` released. */
    readonly expected: string;
}
/** A sync, named by its position and its contents (a digest), so that a re-feed is matched only when it is the same sync. */
interface SyncId {
    readonly since: string | null;
    readonly nextBatch: string;
    readonly digest: string;
}
interface StoredSync extends SyncId {
    readonly output: SyncOutput;
}
/** What a feed of the machine handed back, for the client. */
interface SyncPart {
    readonly candidates: ClientToDeviceEvent[];
    readonly roomKeys: RoomKeyArrival[];
    undecryptable: number;
    /** Undecryptable on a feed after a stop: their first processing may have happened unreported. */
    possiblyProcessed: number;
    refused: number;
    trapped: number;
    readonly details: DropDetail[];
    readonly verificationRequests: Readonly<Record<string, unknown>>[];
    readonly flows: [string, string][];
}
/** One stored step of a feed: the events it settled, by key, and what they handed back. */
interface SyncChunk {
    readonly fed: readonly string[];
    readonly part: SyncPart;
    /**
     * Events in flight at a stop that a re-fetch left out: counted as
     * possibly processed, and not fed. One that comes back later is fed
     * again (`returned`), and its count taken back.
     */
    readonly omitted?: readonly string[];
    readonly returned?: readonly string[];
}
/**
 * The events fed to the machine and not yet released with a sync, in
 * chunks (`chunkKey(i)`), and how the feed stands. Not tied to one
 * response: a re-fetch for the same `since` (another `nextBatch`, more
 * events) or a start over skips every event fed, and hands out what each
 * gave once (README, "Large syncs"). Written before every step, so kept
 * small: what changes rarely is in `SyncIsolation`.
 */
interface SyncProgress {
    /** The `since` the refusals are counted for. */
    readonly since: string | null;
    /** The machine's refusals for that `since` (stops and storage failures do not count). */
    readonly attempts: number;
    /** Chunks stored. */
    readonly chunks: number;
    /** Events the chunks settle, and the chunks' JSON size: bounded (`maxHeldEvents`, `maxHeldBytes`). */
    readonly heldEvents: number;
    readonly heldBytes: number;
    /** The keys being fed, written before the machine sees them: found after a stop, their outcome is unknown. */
    readonly inFlight: readonly string[] | null;
    /** Written after the stop: the core said this machine's sync call stopped the module (a trap, or its guard). */
    readonly inFlightTrap: boolean;
}
/** Which events are fed alone, and the stops counted against each; written only when it changes. */
interface SyncIsolation {
    /** Event keys fed one at a time. */
    readonly isolate: readonly string[];
    /** Event key → stops of the module while it was in flight, whatever their cause. */
    readonly stops: Readonly<Record<string, number>>;
    /** Event key → stops attributed to the sync call it was in flight in (`CryptoCore.stoppedIn`). */
    readonly traps: Readonly<Record<string, number>>;
}
/** The progress with its chunks, as held in memory (`stored` of them written). */
interface FeedState {
    readonly progress: SyncProgress;
    readonly isolation: SyncIsolation;
    readonly chunks: readonly SyncChunk[];
    readonly stored: number;
}
/** To-device events dropped before the machine. */
export interface Dropped {
    readonly tooLarge: number;
    readonly malformed: number;
    readonly details: readonly DropDetail[];
}
type Dead = {
    readonly reason: string;
    readonly restartRealm: boolean;
};
/** An open whose machine is in place, handed from its part in the lifecycle turn to its first operation. */
type Opening = {
    readonly core: CryptoCore;
    readonly token: number;
    readonly checked: OpenParams;
    readonly mode: OpenMode;
};
export declare class CryptoDriver implements CryptoPort {
    protected readonly options: DriverOptions;
    protected readonly limits: DriverLimits;
    protected readonly now: () => number;
    protected readonly roomAlgorithm: string;
    protected core: CryptoCore | null;
    /** The raw core of the current open (its calls are not bound to the open): only for close(). */
    private rawCore;
    /**
     * The current open: a number every open and every drop of an instance
     * advances. An operation captures it when it starts; its core, storage
     * and transport answers are bound to it, so once it has ended the
     * operation stops at its next wait and writes nothing.
     */
    protected session: number;
    protected params: OpenParams | null;
    protected storage: DriverStorage | null;
    protected replay: ReplayGuard | null;
    protected mode: OpenMode | null;
    protected dead: Dead | null;
    /** The open store's name, once it was deleted under this instance (latched until close()). */
    protected deletedStore: string | null;
    /** A processed sync whose result could not be stored: the same sync, fed again, gets it. */
    protected unsaved: {
        readonly sync: StoredSync;
        readonly entries: ReadonlyArray<readonly [string, unknown]>;
    } | null;
    /** The slices of a sync processed so far (ahead of storage when a progress write failed). */
    protected partial: FeedState | null;
    protected syncing: boolean;
    /** The `since` of a sync that failed: it must be fed again before any other. */
    protected failedSince: {
        readonly since: string | null;
    } | null;
    /** The latest one-time key counts (from a sync or a key upload's answer), for re-feeding an event. */
    protected lastCounts: Record<string, number> | null;
    protected uploadInFlight: boolean;
    /** Settles when the key upload in flight has its answer. */
    private uploadSettled;
    /** Shares and encryptions run one at a time per room. */
    private readonly roomQueues;
    protected readonly inFlight: Set<string>;
    protected readonly retryQueue: Map<string, OutgoingRequest>;
    private flushRun;
    private flushQueued;
    /** Users whose keys were queried since the identities were last checked. */
    protected readonly queried: Set<string>;
    protected readonly flows: Map<string, string>;
    private readonly flowSnapshots;
    private readonly identitySnapshots;
    private healthSnapshot;
    private crossSigningSnapshot;
    private events;
    private dropped;
    private openRefusePattern;
    private openRefusedUsers;
    private dynamicRefusedUsers;
    constructor(options: DriverOptions);
    /** Signature uploads the request loop did not send while the identity was not accepted (a count, for tests and logs). */
    discardedSignatures: number;
    /** The ids of the room events the machine handed out this open that were never sent: see refusedRequest. */
    protected refusedRoomRequests: Set<string>;
    /**
     * A request the driver never hands to the transport, and why. Room
     * events: the machine makes one only for a verification in a room, and
     * as given it is plaintext (`m.room.message` with
     * `msgtype: m.key.verification.request`, then `m.key.verification.*`),
     * which must never go into an encrypted room. This port verifies over
     * to-device only: `startVerification` asks the machine for to-device
     * requests, and nothing gives the machine a room's verification event
     * (`receiveVerificationEvent` is outside the binding surface), so the
     * machine has no in-room flow and makes none; this refusal holds should
     * one appear.
     */
    protected refusedRequest(r: OutgoingRequest): string | null;
    /** Whether the machine holds identity keys, and whether the server holds them (kept beside the stored record). */
    protected heldIdentity: CrossSigningState["heldIdentity"];
    /** Every read-then-write of the identity record (the check, the bootstrap) runs alone, in call order. */
    private identityTurn;
    protected inIdentityTurn<T>(fn: () => Promise<T>): Promise<T>;
    /** The open a bound core belongs to (every core an operation holds is one `sessionCore` made). */
    protected tokenOf(core: CryptoCore): number;
    /** Throws `SessionEnded` when the open `token` names is no longer the current one. */
    protected current(token: number): void;
    /** Runs `fn` once `before` settles, if the open it was queued in is still the current one. */
    protected afterQueue<T>(before: Promise<unknown>, fn: () => Promise<T>): Promise<T>;
    /** A wait on something not bound to the open (a digest): the open must still be current when it settles. */
    protected bound<T>(p: Promise<T>): Promise<T>;
    /** One transport send for the open `token` names: not sent once it has ended, and its answer bound to it. */
    protected transportSend(r: OutgoingRequest, token: number): Promise<TransportResponse>;
    /** While the identity is not accepted, a method its policy row does not allow is refused. */
    protected gated(method: string): CryptoError | null;
    /** Writes our own identity's record (or clears it), and keeps what it says in memory for the gate. */
    protected keepOwnIdentity(record: OwnIdentityRecord | null): Promise<void>;
    /** Runs an operation: refused once dead or before open; any failure becomes a typed error. */
    protected run<T>(needsOpen: boolean, fn: (core: CryptoCore) => Promise<Result<T>>): Promise<Result<T>>;
    /**
     * Whether the open store was deleted under this instance (another tab's
     * `destroy()`, the site's data cleared). Latched: once seen, every call
     * answers `store-deleted` until `close()`; the machine is let go at
     * once (its databases are gone, and its connections would hold up the
     * deleting tab).
     */
    protected storeDeleted(seen?: boolean): boolean;
    protected deletedError(): CryptoError;
    protected stoppedError(): CryptoError;
    /**
     * Maps anything thrown to a typed error; a stopped module makes this
     * instance dead. No message from the crypto module reaches the client:
     * an unexpected failure is named by its kind only.
     */
    protected failure(e: unknown): CryptoError;
    /** Decrypt-only refuses anything that sends or writes. */
    protected writable(): void;
    private get store();
    protected markDead(reason: string): void;
    protected emit(event: CryptoEvent): void;
    /**
     * `open`, `close`, `destroy` and `recreate` run one at a time per
     * instance, in call order (the worker server runs calls as they come):
     * each waits for the one before it to finish its part in this turn. An
     * open's part is everything up to its machine being in place; its first
     * drain and identity check run after, as the open's first operation,
     * which a later `close()` ends rather than waits for.
     */
    private lifecycleTurn;
    protected inLifecycle<T>(fn: () => Promise<T>): Promise<T>;
    open(params: OpenParams): Promise<Result<OpenInfo>>;
    /** Whether the open `token` names is still the current one (everything of that open is bound to this). */
    protected openAlive(token: number): boolean;
    /** What an open makes before its machine is in place (in the lifecycle turn). */
    protected openLocal(params: OpenParams): Promise<Result<Opening>>;
    /** The open's first operation, outside the lifecycle turn: its first drain and identity check. */
    protected openRest(o: Opening): Promise<Result<OpenInfo>>;
    /** Whether the crypto store exists while the driver's storage has never been written for it. */
    protected storeIncomplete(storeName: string): Promise<boolean>;
    /** Forgets the instance (and its in-memory state); never calls the module once it is dead. */
    protected dropInstance(): Promise<void>;
    /**
     * Every field that belongs to one open, back to its value before any
     * open: the one place they are reset, so nothing of an open reaches the
     * next one (another user's included). Events not taken are dropped. A
     * test walks the instance's own fields and fails on one neither reset
     * here nor named as the instance's own.
     */
    protected resetOpenState(): void;
    close(): Promise<Result<null>>;
    destroy(storeName: string): Promise<Result<null>>;
    protected destroyNow(storeName: string): Promise<Result<null>>;
    /**
     * The driver's database first: it holds the marker that the main
     * process opened the store, so a destroy that fails before the crypto
     * store is deleted leaves a store a decrypt-only open refuses, never
     * one on which it would build a new account. (The marker is sealed
     * under the passphrase, which `destroy` is not given, so the whole
     * database goes first.) A failed destroy must be repeated before the
     * store is used again.
     */
    protected destroyStores(name: string): Promise<void>;
    health(): Promise<Result<HealthReport>>;
    recreate(): Promise<Result<OpenInfo>>;
    /**
     * Syncs in order: a failed sync is fed again before any other, and with
     * a position stored, each sync's `since` is the last `nextBatch`
     * released (an older or skipped sync is refused). An initial sync
     * (`since` null) is always accepted, even after a failure: a client
     * starting over (after `M_UNKNOWN_POS`, or to leave a sync that keeps
     * failing). Returns the refusal, or null.
     */
    protected syncGate(sync: SyncInput, position: StoredPosition | null): CryptoError | null;
    /** The sync's contents, digested: two syncs at the same position with different events are different syncs. */
    protected syncDigest(input: SyncInput, dropped: Dropped): Promise<string>;
    /** One sync at a time. */
    protected syncSingleFlight(): CryptoError | null;
    /** A sync whose crypto processing failed: no position is released, and the same sync must come again (or an initial one). */
    protected syncFailed(sync: SyncInput, error: CryptoError, unprocessable?: boolean): Result<SyncOutput>;
    receiveSync(sync: SyncInput): Promise<Result<SyncOutput>>;
    /**
     * Feeds a sync's events to the machine, skipping every event fed
     * before (by key), in steps: slices of at most `sliceEvents` events and
     * `sliceBytes` of JSON, an isolated event alone, and the device lists
     * with the last step (or alone, once anything is isolated). Before each
     * step the driver stores what was settled so far and the step's keys
     * as in flight; a stop finds them there:
     * - a step in flight at a stop is fed again first, and what comes back
     *   undecryptable from it is counted as possibly processed (its first
     *   processing may have been stored by the machine and not reported);
     *   an event in flight that a re-fetch leaves out is counted so too;
     * - an event in flight at `trapsPerEvent` stops the core attributes to
     *   this sync call (or `stopsPerEvent` of any cause) is fed alone from
     *   then on; alone at as many again, it is dropped (`trapped`);
     * - a refusal by the machine counts toward the sync's attempts; at
     *   `isolateAfterFailures`, the refused step's events are fed alone,
     *   and one refused alone is dropped (`refused`); the lists refused
     *   alone after that answer `sync-unprocessable`;
     * - past `maxHeldEvents` or `maxHeldBytes` held for a sync not released,
     *   the held results are cleared and the sync is `sync-unprocessable`.
     */
    protected feedSync(core: CryptoCore, input: SyncInput, digest: string, dropped: Dropped, state: FeedState): Promise<Result<SyncOutput>>;
    /** What was in flight at a stop goes first, as it was: its outcome is settled before anything new is fed. */
    protected feedOrder<T extends {
        readonly key: string;
    }>(items: readonly T[], unknown: ReadonlySet<string>): T[];
    /**
     * One feed of the machine. The device lists and key counts go with the
     * last step only (earlier ones carry the last known counts, which never
     * read as "no keys").
     */
    protected feedSlice(core: CryptoCore, input: SyncInput, events: readonly ToDeviceEventJson[], withLists: boolean): Promise<readonly CoreToDevice[]>;
    /** The feed's progress (the in-memory copy first: it may be ahead of storage), for a sync from `since`. */
    protected syncProgress(since: string | null): Promise<FeedState>;
    /** Stores the progress, the chunks not stored yet and (when it changed) the isolation, in one write. */
    protected keepProgress(progress: SyncProgress, chunks: readonly SyncChunk[], stored: number, isolation: SyncIsolation | null): Promise<void>;
    /** Clears what is held for a sync not released: its chunks, progress and isolation. */
    protected clearHeld(chunks: number): Promise<void>;
    /** A result stored (or kept after a failed write) for exactly this sync: same position, same contents. */
    protected storedResult(input: SyncInput, digest: string): Promise<SyncOutput | null>;
    /**
     * Records the sync as handed out, in one write: the new position, the
     * result itself (for a re-feed after a lost answer), the to-device
     * dedupe window, and the slices' progress cleared. Only then is the
     * result returned. A failed write keeps the result in memory for the
     * same sync fed again.
     */
    protected releaseSync(input: SyncInput, digest: string, output: SyncOutput, window: readonly string[], feed: FeedState): Promise<Result<SyncOutput>>;
    /** What the machine handed back for one slice, added to the sync's part. */
    protected collect(part: SyncPart, processed: readonly CoreToDevice[], afterStop: boolean): Promise<SyncPart>;
    /** Everything after a stored sync. Failures are reported, never withhold the position. */
    protected afterSync(core: CryptoCore, input: SyncInput, part: SyncPart, dropped: Dropped): Promise<{
        output: SyncOutput;
        window: readonly string[];
    }>;
    /**
     * Hands each decrypted to-device event to the client once, across
     * restarts: the window of ids handed out is stored with the sync's
     * result (`releaseSync`). Plaintext events are never kept by the crate,
     * so never repeated, and pass as they are.
     */
    protected dedupeToDevice(events: readonly ClientToDeviceEvent[], window: readonly string[]): {
        events: ClientToDeviceEvent[];
        window: readonly string[];
    };
    flushRequests(): Promise<Result<FlushReport>>;
    /** One drain at a time; a call during a drain runs once more after it (coalesced). */
    protected flush(core: CryptoCore): Promise<FlushReport>;
    /**
     * Sends what the machine hands out, pass after pass, until a pass sends
     * nothing: so the second claim of a pair, handed out once the first is
     * answered, goes in the same drain. Every request handed out is sent or
     * kept for a retry; none is dropped, except a second key upload while
     * one is in flight (the machine builds a fresh one next time).
     */
    protected flushNow(core: CryptoCore): Promise<FlushReport>;
    /**
     * What one pass sends: the requests kept for a retry and those the
     * machine hands out, merged by request id, so a failed request that the
     * machine hands out again goes once, not twice.
     */
    protected drainList(handedOut: readonly OutgoingRequest[]): Map<string, OutgoingRequest>;
    /** At most one key upload in flight: a second one's answer could mark keys published that were never sent (open item 17). */
    protected mayStartUpload(): boolean;
    /**
     * Sends one request and hands the machine the answer. A request in
     * flight is not sent again meanwhile; one whose transport failed is kept
     * (by its id, so never twice) and sent again by the next drain, except
     * key uploads and queries, which the machine builds afresh.
     */
    protected sendAndMark(core: CryptoCore, r: OutgoingRequest): Promise<TransportResponse>;
    /** Whether a response body counts as an answer (a JSON object). */
    protected isAnswer(body: unknown): boolean;
    private keepForRetry;
    /** Sends a request an operation needs; its failure is the operation's. */
    protected sendRequired(core: CryptoCore, r: OutgoingRequest): Promise<void>;
    /**
     * `getMissingSessions` until it returns nothing, sending and answering
     * each claim before the next call: a new hybrid device needs both claims
     * of its pair before it has a session (open item 21).
     */
    protected claimLoop(core: CryptoCore, users: readonly string[]): Promise<number>;
    /** Before serving requests (the machine's own queue of devices to claim, for secrets and unwedging). */
    protected serveClaims(core: CryptoCore): Promise<void>;
    setRoomEncryption(roomId: string, content: RoomEncryptionContent): Promise<Result<RoomEncryptionOutcome>>;
    /** Not this build's room: never store settings for it, never send into it, from now on (stored, so across restarts). */
    protected markUnsupported(room: string, algorithm: string): Promise<void>;
    /** Settings are written once: with settings stored, the answer is the stored ones (null: write them). */
    protected settingsDecision(stored: RoomEncryptionSettings | null, wanted: RoomEncryptionSettings): RoomEncryptionOutcome | null;
    private unsupportedMark;
    roomSupport(roomId: string): Promise<Result<RoomSupport>>;
    protected roomSupportNow(core: CryptoCore, room: string): Promise<RoomSupport>;
    protected isRefusedUser(userId: string): boolean;
    /** Refuses any recipient list containing a disallowed user before any query, claim, or share. Never includes user ids in the message. */
    protected checkRefusedUsers(users: readonly string[]): CryptoError | null;
    setRefusedUsers(userIds: readonly string[]): Promise<Result<null>>;
    discardRoomKey(roomId: string): Promise<Result<null>>;
    prepareRoom(roomId: string, members: readonly string[]): Promise<Result<PrepareOutcome>>;
    /** One share or encryption at a time per room: two at once would each share a session and race the claims. */
    protected inRoom<T>(room: string, fn: () => Promise<T>): Promise<T>;
    /**
     * The settings a share uses: the room's, with the rotation by messages
     * at most MAX_INDEX, so that every message index this device sends is
     * one the receivers' replay records cover (upstream clamps there too).
     */
    protected shareSettings(settings: RoomEncryptionSettings): RoomEncryptionSettings;
    protected prepare(core: CryptoCore, room: string, members: readonly string[]): Promise<Result<PrepareOutcome>>;
    /** The members tracked, and their key queries sent and answered, before any claim. */
    protected queryMembers(core: CryptoCore, members: readonly string[]): Promise<CryptoError | null>;
    /** A failed share, typed: an identity change names its users; our own identity's state is said plainly. */
    protected shareFailure(core: CryptoCore, members: readonly string[], e: unknown): Promise<CryptoError>;
    encryptRoomEvent(input: EncryptInput): Promise<Result<EncryptedContent>>;
    /** After `room-key-not-shared`, prepare once more and encrypt again. */
    protected retryAfterNotShared(): boolean;
    decryptRoomEvent(input: DecryptInput): Promise<Result<DecryptOutcome>>;
    /** The checked decryption; a sender mismatch is tried once more after the sender's devices are fetched. */
    protected decryptOnce(core: CryptoCore, room: string, text: string, sender: string): Promise<import("./core.ts").CoreDecrypted>;
    /** The replay records: checked, and the first sight recorded, before the plaintext is handed out. */
    protected replayCheck(room: string, sessionId: string, index: number, eventId: string, originServerTs: number | null): Promise<ReplayVerdict>;
    userDevices(userId: string): Promise<Result<readonly DeviceInfo[]>>;
    identityState(userId: string): Promise<Result<IdentityState>>;
    /**
     * An identity's state. The master key last accepted here (pinned or
     * verified) is stored, so a change can show the old key beside the new.
     */
    protected identityNow(core: CryptoCore, user: string): Promise<IdentityState>;
    acknowledgeIdentityChange(userId: string): Promise<Result<AcknowledgeOutcome>>;
    withdrawVerification(userId: string): Promise<Result<null>>;
    /** After key queries: an identity that changed (or appeared changed) is an event. */
    protected checkIdentities(core: CryptoCore): Promise<void>;
    crossSigningStatus(): Promise<Result<CrossSigningState>>;
    protected crossSigningNow(core: CryptoCore): Promise<CrossSigningState>;
    private checkCrossSigning;
    bootstrapCrossSigning(): Promise<Result<CrossSigningState>>;
    /**
     * Makes our identity, or uploads the one this device made before (the
     * same keys, never a second identity): the device keys first, then the
     * identity, then this device's signature. An identity on the server
     * this device holds no keys of is refused (verify from another device
     * instead): the machine is given the server's answer, so it lets go of
     * an identity it made here that the server does not hold.
     */
    private setUpIdentity;
    /**
     * Reads again whether the identity keys the machine holds are the
     * server's (after open, a sync, a bootstrap that was refused). From the
     * record when it already says so for the same master key; otherwise
     * from an own-keys answer the driver reads itself (best effort: a
     * failed read leaves the record as it is). When the server holds
     * another identity (another of our devices set one up first), the
     * machine is given our own keys so it lets go of the one it made, and
     * that is checked: one never acts on keys nobody else has.
     */
    protected checkOwnIdentity(core: CryptoCore): Promise<void>;
    private checkOwnIdentityNow;
    /**
     * The one place that decides, from the server's master key (not null),
     * what the keys held are: the same key is accepted; another identity
     * (another of our devices set one up first) is never uploaded over: the
     * machine is given our own keys so it lets go of the one it made, and
     * that is checked (still held: not accepted, the gate stays shut).
     */
    private settleWithServer;
    /**
     * At open, before any request is flushed or any call admitted: the
     * gate's state from the stored record, shut by default (keys held that
     * no record says were accepted are not accepted). The check follows.
     */
    protected restoreOwnIdentity(core: CryptoCore): Promise<void>;
    /**
     * Our master key on the server now, read from an own-keys query whose
     * answer is NOT given to the machine (untrusted input: one that is not
     * a JSON object is a transport failure, and nothing is decided on it).
     */
    protected serverMaster(core: CryptoCore): Promise<string | null>;
    /**
     * The master key whose private part the machine holds, or null. Read
     * from a bootstrap, which reuses the keys held and makes none when all
     * three are held (it is only called then); its requests are not sent.
     */
    protected heldMaster(core: CryptoCore): Promise<string | null>;
    /** The identity's keys. */
    private sendSigningKeys;
    /** A key upload an operation needs: waits for one in flight to get its answer instead of sending a second. */
    protected sendUploadWaiting(core: CryptoCore, r: OutgoingRequest): Promise<void>;
    private toState;
    /**
     * A flow's state. The machine forgets a finished flow at its next sync
     * (and one that timed out), so the last state seen stands in: a flow
     * that ended done or cancelled stays so, and one that vanished before
     * finishing reads as cancelled.
     */
    private flowState;
    /** Keeps the flows known to a bound: the oldest finished ones are forgotten first. */
    private pruneFlows;
    /** Emits each flow whose state changed; a finished verification of our own identity asks for its keys. */
    protected pollVerifications(core: CryptoCore): Promise<void>;
    /**
     * The machine ignores a verification request from a device it does not
     * know. A new device's request often arrives in the same sync that
     * announces the device, before its keys are fetched: fetch them, then
     * feed the (plaintext) request again. Fed with the latest key counts, so
     * the key supply is not read as empty.
     */
    protected refeedVerificationRequests(core: CryptoCore, requests: readonly Readonly<Record<string, unknown>>[]): Promise<void>;
    private verificationStep;
    startVerification(userId: string, deviceId: string | null): Promise<Result<VerificationState>>;
    acceptVerification(flowId: string): Promise<Result<VerificationState>>;
    startSas(flowId: string): Promise<Result<VerificationState>>;
    acceptSas(flowId: string): Promise<Result<VerificationState>>;
    confirmSas(flowId: string): Promise<Result<VerificationState>>;
    rejectSas(flowId: string): Promise<Result<VerificationState>>;
    cancelVerification(flowId: string): Promise<Result<VerificationState>>;
    showQrCode(flowId: string): Promise<Result<VerificationState>>;
    scanQrCode(flowId: string, data: string): Promise<Result<VerificationState>>;
    confirmQrScanned(flowId: string): Promise<Result<VerificationState>>;
    verification(flowId: string): Promise<Result<VerificationState>>;
    verifications(): Promise<Result<readonly VerificationState[]>>;
    prekeyHealth(): Promise<Result<PrekeyHealthReport>>;
    protected prekeyHealthNow(core: CryptoCore): Promise<PrekeyHealthReport>;
    /** After every sync: problems surfaced as an event; a needed retirement done (the only automatic one). */
    protected checkHealth(core: CryptoCore): Promise<void>;
    retireAfterRestore(options: {
        readonly afterKnownRestore: boolean;
    }): Promise<Result<null>>;
    /** Destructive (a pre-key message on its way under the retired fallback key no longer decrypts): only when health asks or after a named restore. */
    protected retirementAllowed(health: PrekeyHealthReport, afterKnownRestore: boolean): boolean;
    private retire;
    takeEvents(): Promise<Result<readonly CryptoEvent[]>>;
}
export {};

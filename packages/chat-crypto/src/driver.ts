// The driver: `CryptoPort` over a `CryptoCore`, keeping every caller rule of
// the hybrid build (packages/matrix-crypto/README.md, "Rules for anyone
// building with the feature" and "The browser binding"). Each rule is
// enforced at one named method below, and each has a test that fails when
// that method is replaced by one without the rule (test/rules.test.ts).
//
// Rules and where they live:
// - one sync at a time; syncs in order (each `since` the last `nextBatch`
//   released, the position stored); the sync position released only after
//   the sync's crypto processing succeeded; a failed sync must be fed again
//   before a newer one; nothing recorded as handed out before the result
//   is stored, so a sync fed again after a lost answer gets the same
//   result (`syncGate`, `syncFailed`, `releaseSync`);
// - requests drained after each sync and each operation that makes them,
//   one key upload in flight, retries that do not duplicate a pending
//   request, the second claim of a pair sent in the same drain
//   (`flushNow`, `mayStartUpload`, `drainList`, `sendAndMark`);
// - before a share: members tracked, their key queries sent (`queryMembers`), then
//   `getMissingSessions` until it returns nothing (`claimLoop`); never
//   encrypt after a failed share; one re-prepare on `room-key-not-shared`
//   (`encryptRoomEvent`); before serving requests, the same claim loop for
//   the machine's own queue (`serveClaims`);
// - room settings only through the hybrid call, other algorithms marked
//   unsupported for good, settings written once (`markUnsupported`,
//   `settingsDecision`);
// - decryption through the checked call, trust explicit, a sender mismatch
//   retried once after the sender's devices are fetched (`decryptOnce`),
//   replays caught by the per-session records (`replayCheck`), and a
//   share's rotation kept within what the records cover (`shareSettings`);
// - kept to-device events handed out once (`dedupeToDevice`);
// - decrypt-only mode sends nothing and writes nothing to the driver's
//   storage (the machine's construction rewrites one marker in the crypto
//   store: README, "Two processes on one store") (`writable`,
//   `sendAndMark`);
// - prekey health read after every sync, problems surfaced, retirement only
//   when health asks or after a named restore (`checkHealth`,
//   `retirementAllowed`);
// - a share stopped by an identity change reported with the users
//   (`shareFailure`);
// - a verification request from a device not known yet fed again once its
//   keys are fetched (`refeedVerificationRequests`);
// - a module that stopped is dead for good: every call answers
//   `module-stopped` until `recreate()` (`run`, `markDead`).

import { CoreError, type CoreFactory, type CoreStoreDestroyer, type CoreToDevice, type CoreVerification, type CryptoCore } from "./core.ts";
import { DEDUPE_KEY, freshIds, toDeviceId } from "./dedupe.ts";
import {
    err,
    ok,
    type AcknowledgeOutcome,
    type ClientToDeviceEvent,
    type CrossSigningState,
    RESET_CONFIRMATION,
    type CryptoError,
    type CryptoEvent,
    type CryptoPort,
    type DecryptInput,
    type DecryptOutcome,
    type DeviceInfo,
    type EncryptedContent,
    type EncryptInput,
    type FlushReport,
    type HealthReport,
    type IdentityState,
    type OpenInfo,
    type OpenMode,
    type OpenParams,
    type ReplayCheck,
    type PrekeyHealthReport,
    type PrekeyProblem,
    type PrepareOutcome,
    type Result,
    type RoomEncryptionContent,
    type RoomEncryptionOutcome,
    type RoomEncryptionSettings,
    type RoomKeyArrival,
    type RoomSupport,
    type SyncInput,
    type SyncOutput,
    type ToDeviceEventJson,
    type VerificationState,
} from "./port.ts";
import { MAX_INDEX, ReplayGuard, type ReplayVerdict } from "./replay.ts";
import { driverKeys, SealedDriverStorage } from "./sealed-storage.ts";
import { StorageFailure, StorageUnavailable, StoreDeleted, type DriverStorage, type DriverStorageFactory } from "./storage.ts";
import type { CryptoTransport, OutgoingRequest, TransportResponse } from "./transport.ts";
import * as v from "./validate.ts";

/** The hybrid room algorithm's name, as `m.room.encryption` carries it. */
export const HYBRID_ROOM_ALGORITHM = "x.megolm.v1.aes-sha2.olm-mlkem768";

/** How long a message held for its sender's trust waits (the hybrid build's hold). */
export const HOLD_MS = 60_000;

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
    /** Failed attempts of the same sync after which a refused slice is fed event by event. */
    readonly isolateAfterFailures: number;
}

export const DEFAULT_LIMITS: DriverLimits = {
    claimRounds: 8,
    flushPasses: 8,
    uploadStuckReports: 3,
    eventQueue: 1_000,
    retryQueue: 256,
    // Measured on the release binding: 500 encrypted events take about 0.3 s, and the machine's cost grows faster than linearly.
    sliceEvents: 500,
    sliceBytes: 4 * v.MAX_JSON,
    maxEventBytes: v.MAX_JSON,
    isolateAfterFailures: 3,
};

export interface DriverOptions {
    /** Opens the machine. A second call (recreate) must give an instance sharing nothing in memory with the first. */
    readonly core: CoreFactory;
    /** Deletes a crypto store (for `destroy()`); none for a core whose stores live only in memory. */
    readonly destroyCoreStore?: CoreStoreDestroyer;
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
}

/**
 * Stores with a machine open in this realm, by mode and name: one full
 * machine per store (and one decrypt-only one, which belongs in another
 * process but may share a realm in tests).
 */
const OPEN_STORES = new Set<string>();
const openKey = (mode: OpenMode, name: string) => `${mode}|${name}`;

// The driver's storage keys.
const POSITION_KEY = "sync:position";
const LAST_SYNC_KEY = "sync:last";
const OPENED_KEY = "store:opened";
const PROGRESS_KEY = "sync:progress";
const RESET_PENDING_KEY = "identity:reset-pending";

/** A reset's uploads, kept until the server accepted them. */
interface PendingReset {
    readonly signingKeys: OutgoingRequest;
    readonly signatures: OutgoingRequest;
}
const acceptedKey = (user: string) => `identity:accepted:${user}`;
const unsupportedKey = (room: string) => `room:unsupported:${room}`;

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

/** What the slices of one sync handed back so far, for the client. */
interface SyncPart {
    readonly candidates: ClientToDeviceEvent[];
    readonly roomKeys: RoomKeyArrival[];
    undecryptable: number;
    refused: number;
    readonly verificationRequests: Readonly<Record<string, unknown>>[];
    readonly flows: [string, string][];
}

/** A sync fed in slices: how many the machine has stored, and their part. */
interface SyncProgress extends SyncId {
    readonly done: number;
    /** Attempts of this sync so far (each failure adds one). */
    readonly attempts: number;
    readonly part: SyncPart;
}

/** To-device events dropped before the machine, by reason. */
export interface Dropped {
    readonly tooLarge: number;
    readonly malformed: number;
}

const emptyPart = (): SyncPart => ({ candidates: [], roomKeys: [], undecryptable: 0, refused: 0, verificationRequests: [], flows: [] });

function mergeParts(a: SyncPart, b: SyncPart): SyncPart {
    return {
        candidates: [...a.candidates, ...b.candidates],
        roomKeys: [...a.roomKeys, ...b.roomKeys],
        undecryptable: a.undecryptable + b.undecryptable,
        refused: a.refused + b.refused,
        verificationRequests: [...a.verificationRequests, ...b.verificationRequests],
        flows: [...a.flows, ...b.flows],
    };
}

const sameSync = (a: SyncId, b: SyncId) => a.since === b.since && a.nextBatch === b.nextBatch && a.digest === b.digest;

/** The to-device events in slices of at most `events` events and `bytes` of JSON (always at least one slice, maybe empty). */
function sliceToDevice(all: readonly ToDeviceEventJson[], events: number, bytes: number): ToDeviceEventJson[][] {
    const slices: ToDeviceEventJson[][] = [];
    let current: ToDeviceEventJson[] = [];
    let size = 0;
    for (const e of all) {
        const n = JSON.stringify(e).length;
        if (current.length > 0 && (current.length >= events || size + n > bytes)) {
            slices.push(current);
            current = [];
            size = 0;
        }
        current.push(e);
        size += n;
    }
    slices.push(current);
    return slices;
}

/** Every storage error is a `StorageFailure`, so the driver can say so (`storage-failed`). */
class GuardedStorage implements DriverStorage {
    private readonly inner: DriverStorage;
    /** The storage as opened (under any sealing): it says whether it was deleted. */
    private readonly raw: DriverStorage;
    constructor(inner: DriverStorage, raw: DriverStorage) {
        this.inner = inner;
        this.raw = raw;
    }
    get deleted(): boolean {
        return this.raw.deleted === true;
    }
    async get(key: string): Promise<unknown> {
        try {
            return await this.inner.get(key);
        } catch (e) {
            if (e instanceof StoreDeleted || this.deleted) throw new StoreDeleted("read");
            throw new StorageFailure("read");
        }
    }
    async write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
        try {
            await this.inner.write(entries);
        } catch (e) {
            if (e instanceof StoreDeleted || this.deleted) throw new StoreDeleted("write");
            throw new StorageFailure("write");
        }
    }
    close(): Promise<void> {
        return this.inner.close();
    }
}

class ReadOnly extends Error {}

/**
 * An isolated slice whose events went through (one by one) but whose
 * device lists and key counts the machine refused: the events are the
 * machine's now and must be handed out; only the lists remain.
 */
class ListsRefused extends Error {
    readonly processed: CoreToDevice[];
    readonly refused: number;
    readonly reason: unknown;
    constructor(processed: CoreToDevice[], refused: number, cause: unknown) {
        super("the machine refused the sync's device lists");
        this.processed = processed;
        this.refused = refused;
        this.reason = cause;
    }
}

/** To-device event types that belong to the crypto protocol, never handed to the client. */
const INTERNAL_TO_DEVICE = new Set([
    "m.room_key",
    "m.room_key.withheld",
    "m.room_key_request",
    "m.forwarded_room_key",
    "m.secret.request",
    "m.secret.send",
    "io.element.msc4385.secret.push",
    "m.dummy",
    "io.element.msc4268.room_key_bundle",
    "m.room_key_bundle",
]);

type Dead = { readonly reason: string; readonly restartRealm: boolean };

export class CryptoDriver implements CryptoPort {
    protected readonly options: DriverOptions;
    protected readonly limits: DriverLimits;
    protected readonly now: () => number;
    protected readonly roomAlgorithm: string;
    protected core: CryptoCore | null = null;
    protected params: OpenParams | null = null;
    protected storage: DriverStorage | null = null;
    protected replay: ReplayGuard | null = null;
    protected mode: OpenMode | null = null;
    protected dead: Dead | null = null;
    /** The open store's name, once it was deleted under this instance (latched until close()). */
    protected deletedStore: string | null = null;
    /** A processed sync whose result could not be stored: the same sync, fed again, gets it. */
    protected unsaved: { readonly sync: StoredSync; readonly entries: ReadonlyArray<readonly [string, unknown]> } | null = null;
    /** The slices of a sync processed so far (ahead of storage when a progress write failed). */
    protected partial: SyncProgress | null = null;

    // The sync pump.
    protected syncing = false;
    /** The `since` of a sync that failed: it must be fed again before any other. */
    protected failedSince: { readonly since: string | null } | null = null;
    /** The latest one-time key counts (from a sync or a key upload's answer), for re-feeding an event. */
    protected lastCounts: Record<string, number> | null = null;

    // The request loop.
    protected uploadInFlight = false;
    /** Settles when the key upload in flight has its answer. */
    private uploadSettled: Promise<void> = Promise.resolve();
    /** Shares and encryptions run one at a time per room. */
    private readonly roomQueues = new Map<string, Promise<unknown>>();
    protected readonly inFlight = new Set<string>();
    protected readonly retryQueue = new Map<string, OutgoingRequest>();
    private flushRun: Promise<FlushReport> | null = null;
    private flushQueued: Promise<FlushReport> | null = null;
    /** Users whose keys were queried since the identities were last checked. */
    protected readonly queried = new Set<string>();

    // Verification flows: flow id -> the other user.
    protected readonly flows = new Map<string, string>();
    private readonly flowSnapshots = new Map<string, string>();
    private readonly identitySnapshots = new Map<string, string>();
    private healthSnapshot: string | null = null;
    private crossSigningSnapshot: string | null = null;

    private events: CryptoEvent[] = [];
    private dropped = 0;

    constructor(options: DriverOptions) {
        this.options = options;
        this.limits = { ...DEFAULT_LIMITS, ...options.limits };
        this.now = options.now ?? (() => Date.now());
        this.roomAlgorithm = options.roomAlgorithm ?? HYBRID_ROOM_ALGORITHM;
    }

    // ------------------------------------------------------------ plumbing

    /** Runs an operation: refused once dead or before open; any failure becomes a typed error. */
    protected async run<T>(needsOpen: boolean, fn: (core: CryptoCore) => Promise<Result<T>>): Promise<Result<T>> {
        if (this.storeDeleted()) return err(this.deletedError());
        if (this.dead) return err(this.stoppedError());
        if (needsOpen && !this.core) return err({ code: "not-open", message: "open the crypto store first" });
        try {
            return await fn(this.core as CryptoCore);
        } catch (e) {
            return err(this.failure(e));
        }
    }

    /**
     * Whether the open store was deleted under this instance (another tab's
     * `destroy()`, the site's data cleared). Latched: once seen, every call
     * answers `store-deleted` until `close()`; the machine is let go at
     * once (its databases are gone, and its connections would hold up the
     * deleting tab).
     */
    protected storeDeleted(seen = false): boolean {
        if (this.deletedStore === null && (seen || this.storage?.deleted === true) && this.params?.storeName) {
            this.deletedStore = this.params.storeName;
            void this.dropInstance();
        }
        return this.deletedStore !== null;
    }

    protected deletedError(): CryptoError {
        return { code: "store-deleted", message: "the store was deleted under this instance (another tab's destroy(), or the site's data cleared): close() it" };
    }

    protected stoppedError(): CryptoError {
        const d = this.dead ?? { reason: "stopped", restartRealm: !this.options.recreateAfterStop };
        return { code: "module-stopped", message: `the crypto module stopped (${d.reason}): recreate it`, restartRealm: d.restartRealm };
    }

    /**
     * Maps anything thrown to a typed error; a stopped module makes this
     * instance dead. No message from the crypto module reaches the client:
     * an unexpected failure is named by its kind only.
     */
    protected failure(e: unknown): CryptoError {
        if (e instanceof v.InvalidArgument) return e.toError();
        if (this.storeDeleted(e instanceof StoreDeleted)) return this.deletedError();
        if (e instanceof ReadOnly) return { code: "read-only", message: "opened decrypt-only: this call would send or write" };
        if (e instanceof StorageFailure) return { code: "storage-failed", message: `the driver's storage refused a ${e.message}: nothing was handed out; try again` };
        if (e instanceof StorageUnavailable || (e instanceof CoreError && e.code === "store-unavailable")) {
            return { code: "store-unavailable", message: "the store could not be opened in time (another tab may hold it)" };
        }
        if (e instanceof CoreError && e.code === "module-stopped") {
            this.markDead(e.message);
            return this.stoppedError();
        }
        if (this.core && !this.core.healthy()) {
            this.markDead(this.core.stopReason() ?? "the module reported itself stopped");
            return this.stoppedError();
        }
        if (e instanceof CoreError && e.code === "invalid-argument") return { code: "invalid-argument", message: "the crypto module refused an argument", argument: "(core)" };
        const kind = e instanceof CoreError ? `core: ${e.code}` : e instanceof Error ? e.name : typeof e;
        return { code: "internal", message: `an unexpected failure (${kind})` };
    }

    /** Decrypt-only refuses anything that sends or writes. */
    protected writable(): void {
        if (this.mode === "decrypt-only") throw new ReadOnly();
    }

    private get store(): DriverStorage {
        if (!this.storage) throw new StorageFailure("read (not open)");
        return this.storage;
    }

    protected markDead(reason: string): void {
        if (this.dead) return;
        this.dead = { reason, restartRealm: !this.options.recreateAfterStop };
        this.emit({ type: "module-stopped", reason, restartRealm: this.dead.restartRealm });
    }

    protected emit(event: CryptoEvent): void {
        if (this.events.length >= this.limits.eventQueue) {
            this.events.shift();
            this.dropped += 1;
        }
        this.events.push(event);
    }

    // ------------------------------------------------------------ lifecycle

    async open(params: OpenParams): Promise<Result<OpenInfo>> {
        if (this.deletedStore !== null) return err(this.deletedError());
        if (this.dead) return err(this.stoppedError());
        if (this.core) return err({ code: "already-open", message: "this instance already has a store open" });
        let checked: OpenParams;
        let mode: OpenMode;
        try {
            if (!v.isPlainObject(params)) throw new v.InvalidArgument("params", "must be an object");
            const storeName = v.storeName(params.storeName);
            mode = v.openMode(params.mode);
            if (mode === "decrypt-only" && storeName === null) throw new v.InvalidArgument("mode", "decrypt-only needs a stored store (a storeName)");
            checked = {
                userId: v.userId(params.userId),
                deviceId: v.deviceId(params.deviceId),
                storeName,
                passphrase: v.passphrase(params.passphrase, storeName),
                mode,
            };
        } catch (e) {
            return err(this.failure(e));
        }
        const key = checked.storeName === null ? null : openKey(mode, checked.storeName);
        if (key !== null && OPEN_STORES.has(key)) {
            return err({ code: "store-in-use", message: "a machine in this realm already has this store open (one machine per store)" });
        }
        if (key !== null) OPEN_STORES.add(key);
        this.params = checked;
        this.mode = mode;
        try {
            // The driver's own storage first: it is cheap, and a store a decrypt-only process may not create stops here.
            const raw = await this.options.storage.open(checked.storeName);
            const keys = await driverKeys(checked.passphrase);
            this.storage = new GuardedStorage(checked.passphrase === null ? raw : new SealedDriverStorage(raw, keys), raw);
            if (mode === "decrypt-only" && (await this.storage.get(OPENED_KEY)) !== true) {
                throw new StorageUnavailable("the main process has not opened this store yet");
            }
            this.replay = new ReplayGuard(this.storage, keys.digests, { readOnly: mode === "decrypt-only" });
            const core = await this.options.core(checked);
            this.core = core;
            const identityKeys = await core.identityKeys();
            if (mode === "full") {
                await this.storage.write([[OPENED_KEY, true]]);
                // Our own identity, so that cross-signing status can be read; best effort.
                await core.updateTrackedUsers([checked.userId]);
                await this.flush().catch(() => undefined);
            }
            return ok({ userId: checked.userId, deviceId: checked.deviceId, identityKeys, mode });
        } catch (e) {
            const error = this.failure(e);
            await this.dropInstance();
            this.params = null;
            this.mode = null;
            return err(error);
        }
    }

    /** Forgets the instance (and its in-memory state); never calls the module once it is dead. */
    protected async dropInstance(): Promise<void> {
        const core = this.core;
        this.core = null;
        if (core && !this.dead) await core.close().catch(() => undefined);
        await this.storage?.close().catch(() => undefined);
        this.storage = null;
        this.replay = null;
        if (this.params?.storeName && this.mode) OPEN_STORES.delete(openKey(this.mode, this.params.storeName));
        this.inFlight.clear();
        this.retryQueue.clear();
        this.uploadInFlight = false;
        this.uploadSettled = Promise.resolve();
        this.roomQueues.clear();
        this.flushRun = null;
        this.flushQueued = null;
        this.syncing = false;
        this.unsaved = null;
        this.partial = null;
    }

    async close(): Promise<Result<null>> {
        if (!this.core && !this.dead && this.deletedStore === null) return err({ code: "not-open", message: "nothing is open" });
        await this.dropInstance();
        this.deletedStore = null;
        this.params = null;
        this.mode = null;
        this.failedSince = null;
        return ok(null);
    }

    async destroy(storeName: string): Promise<Result<null>> {
        let name: string;
        try {
            const checked = v.storeName(storeName);
            if (checked === null) throw new v.InvalidArgument("storeName", "must name a stored store");
            name = checked;
        } catch (e) {
            return err(this.failure(e));
        }
        if (this.mode === "decrypt-only" && this.params?.storeName === name) return err(this.failure(new ReadOnly()));
        if (this.params?.storeName === name) {
            // Never calls a stopped module: dropInstance closes only a live one.
            await this.dropInstance();
            if (this.deletedStore === name) this.deletedStore = null;
            this.params = null;
            this.mode = null;
            this.failedSince = null;
        }
        if (OPEN_STORES.has(openKey("full", name)) || OPEN_STORES.has(openKey("decrypt-only", name))) {
            return err({ code: "store-in-use", message: "another machine in this realm has this store open: close it first" });
        }
        try {
            await this.options.destroyCoreStore?.(name);
            await this.options.storage.destroy(name);
        } catch (e) {
            return err(e instanceof StorageUnavailable || e instanceof CoreError ? this.failure(e) : { code: "store-unavailable", message: "the store could not be deleted (another tab may hold it)" });
        }
        return ok(null);
    }

    async health(): Promise<Result<HealthReport>> {
        if (this.storeDeleted()) return err(this.deletedError());
        const base = {
            open: this.core !== null,
            moduleStopped: this.dead !== null,
            restartRealm: this.dead?.restartRealm ?? false,
            stopReason: this.dead?.reason ?? null,
            mode: this.core ? this.mode : null,
        };
        if (this.dead || !this.core) return ok({ ...base, prekeys: null, thisDeviceTrusted: null });
        const read = await this.run(true, async (core) => ok({ prekeys: await this.prekeyHealthNow(), trusted: (await this.crossSigningNow(core)).thisDeviceTrusted }));
        if (!read.ok) return read.error.code === "module-stopped" ? this.health() : read;
        return ok({ ...base, prekeys: read.value.prekeys, thisDeviceTrusted: read.value.trusted });
    }

    async recreate(): Promise<Result<OpenInfo>> {
        const params = this.params;
        if (this.storeDeleted()) return err(this.deletedError());
        if (!params) return err({ code: "not-open", message: "nothing was open to recreate" });
        if (this.dead && !this.options.recreateAfterStop) return err(this.stoppedError());
        await this.dropInstance();
        this.params = null;
        this.mode = null;
        this.dead = null;
        // The failed sync (if any) must still be fed again: the client still holds the old position.
        return this.open(params);
    }

    // ------------------------------------------------------------ the sync pump

    /**
     * Syncs in order: a failed sync is fed again before any other, and with
     * a position stored, each sync's `since` is the last `nextBatch`
     * released (an older or skipped sync is refused). An initial sync
     * (`since` null) is always accepted, even after a failure: a client
     * starting over (after `M_UNKNOWN_POS`, or to leave a sync that keeps
     * failing). Returns the refusal, or null.
     */
    protected syncGate(sync: SyncInput, position: StoredPosition | null): CryptoError | null {
        if (sync.since === null) return null;
        if (this.failedSince && this.failedSince.since !== sync.since) {
            return {
                code: "sync-out-of-order",
                message: "the last sync's crypto processing failed: feed that sync again (from the same position) first, or start over with an initial sync",
                expectedSince: this.failedSince.since,
            };
        }
        if (position && sync.since !== position.expected) {
            return { code: "sync-out-of-order", message: "this sync does not continue from the position last released", expectedSince: position.expected };
        }
        return null;
    }

    /** The sync's contents, digested: two syncs at the same position with different events are different syncs. */
    protected syncDigest(input: SyncInput, dropped: Dropped): Promise<string> {
        return v.digest(v.canonicalJson([input.since, input.nextBatch, input.toDevice, input.deviceLists, input.oneTimeKeyCounts, input.unusedFallbackKeyTypes, dropped]), 43);
    }

    /** One sync at a time. */
    protected syncSingleFlight(): CryptoError | null {
        return this.syncing ? { code: "sync-in-flight", message: "a sync is being processed" } : null;
    }

    /** A sync whose crypto processing failed: no position is released, and the same sync must come again (or an initial one). */
    protected syncFailed(sync: SyncInput, error: CryptoError, isolated = false): Result<SyncOutput> {
        this.failedSince = { since: sync.since };
        if (error.code === "module-stopped" || error.code === "storage-failed" || error.code === "store-deleted") return err(error);
        if (isolated) {
            return err({ code: "sync-unprocessable", message: `the sync failed even event by event (${error.code}): start over with an initial sync (since: null)` });
        }
        return err({ code: "sync-failed", message: `the sync's crypto processing failed (${error.code})` });
    }

    async receiveSync(sync: SyncInput): Promise<Result<SyncOutput>> {
        return this.run(true, async (core) => {
            this.writable();
            const { input, dropped } = checkSync(sync, this.limits.maxEventBytes);
            const busy = this.syncSingleFlight();
            if (busy) return err(busy);
            this.syncing = true;
            try {
                const digest = await this.syncDigest(input, dropped);
                // The same sync again, after its answer was lost: the same result, from storage, without the machine.
                const again = await this.storedResult(input, digest);
                if (again) return ok({ ...again, fromStore: true });
                const position = ((await this.store.get(POSITION_KEY)) as StoredPosition | undefined) ?? null;
                const refused = this.syncGate(input, position);
                if (refused) return err(refused);
                const progress = await this.syncProgress();
                const id = { since: input.since, nextBatch: input.nextBatch, digest };
                const resume = progress !== null && sameSync(progress, id);
                // An abandoned sync's part (a reset, or other contents under the same position): handed out with this one, never lost.
                const carried = resume ? emptyPart() : mergeParts(progress?.part ?? emptyPart(), this.unsavedPart());
                let part = resume ? progress.part : emptyPart();
                const slices: (readonly ToDeviceEventJson[])[] = sliceToDevice(input.toDevice, this.limits.sliceEvents, this.limits.sliceBytes);
                const attempt = resume ? progress.attempts + 1 : 1;
                const start = resume ? progress.done : 0;
                // Every slice's events went through, but not the lists (an isolated feed): only the lists are left.
                if (start === slices.length) slices.push([]);
                for (let k = start; k < slices.length; k++) {
                    const last = k === slices.length - 1;
                    let got: { processed: CoreToDevice[]; refused: number };
                    const isolated = attempt > this.limits.isolateAfterFailures;
                    try {
                        got = await this.feedSlice(core, input, slices[k] as ToDeviceEventJson[], last, isolated);
                    } catch (e) {
                        // Events the machine took before its lists were refused are the machine's: handed out, never fed again.
                        const done = e instanceof ListsRefused ? k + 1 : k;
                        if (e instanceof ListsRefused) part = await this.collect(part, e.processed, e.refused);
                        const error = this.failure(e instanceof ListsRefused ? e.reason : e);
                        // How far the machine got is remembered, in memory even if storage refuses it, for the same sync fed again.
                        await this.keepProgress({ ...id, done, attempts: attempt, part: mergeParts(carried, part) }).catch(() => undefined);
                        return this.syncFailed(input, error, isolated);
                    }
                    part = await this.collect(part, got.processed, got.refused);
                    if (!last) {
                        try {
                            await this.keepProgress({ ...id, done: k + 1, attempts: attempt, part: mergeParts(carried, part) });
                        } catch (e) {
                            return this.syncFailed(input, this.failure(e));
                        }
                    }
                }
                // Stored by the machine: from here on the position is released, whatever follows fails.
                this.failedSince = null;
                this.partial = null;
                this.unsaved = null;
                if (input.oneTimeKeyCounts) this.lastCounts = { ...input.oneTimeKeyCounts };
                const whole = mergeParts(carried, part);
                const { output, window } = await this.afterSync(core, input, whole, dropped);
                return this.releaseSync(input, digest, output, window);
            } finally {
                this.syncing = false;
            }
        });
    }

    /**
     * One slice to the machine. Device lists and key counts go with the last
     * slice only (earlier ones carry the last known counts, which never read
     * as "no keys"). After `isolateAfterFailures` failed attempts of the
     * same sync, a slice the machine refuses is fed event by event, and the
     * events it still refuses on their own are dropped and counted.
     */
    protected async feedSlice(core: CryptoCore, input: SyncInput, events: readonly ToDeviceEventJson[], last: boolean, isolate: boolean): Promise<{ processed: CoreToDevice[]; refused: number }> {
        const known = this.lastCounts ?? {};
        const feed = (toDevice: readonly ToDeviceEventJson[], withLists: boolean) =>
            core.receiveSyncChanges({
                toDevice,
                changed: withLists ? input.deviceLists.changed : [],
                left: withLists ? input.deviceLists.left : [],
                // A sync without counts must not read as "zero keys": the last known counts stand in.
                counts: withLists ? (input.oneTimeKeyCounts ?? known) : known,
                unusedFallback: withLists ? input.unusedFallbackKeyTypes : null,
            });
        if (!isolate) return { processed: [...(await feed(events, last))], refused: 0 };
        const processed: CoreToDevice[] = [];
        let refused = 0;
        for (const event of events) {
            try {
                processed.push(...(await feed([event], false)));
            } catch (e) {
                if (e instanceof CoreError && e.code === "module-stopped") throw e;
                if (!core.healthy()) throw e;
                refused += 1;
            }
        }
        if (last) {
            try {
                processed.push(...(await feed([], true)));
            } catch (e) {
                throw new ListsRefused(processed, refused, e);
            }
        }
        return { processed, refused };
    }

    /** The stored progress of a sync fed in slices (the in-memory copy first: it may be ahead of storage). */
    protected async syncProgress(): Promise<SyncProgress | null> {
        if (this.partial) return this.partial;
        const stored = (await this.store.get(PROGRESS_KEY)) as SyncProgress | null | undefined;
        return stored ?? null;
    }

    protected async keepProgress(progress: SyncProgress): Promise<void> {
        this.partial = progress;
        await this.store.write([[PROGRESS_KEY, progress]]);
    }

    /** A processed sync whose result could not be stored, as a part (for a reset that abandons it). */
    private unsavedPart(): SyncPart {
        const out = this.unsaved?.sync.output;
        if (!out) return emptyPart();
        return { candidates: [...out.toDevice], roomKeys: [...out.roomKeys], undecryptable: out.undecryptableToDevice, refused: out.droppedToDevice.refused, verificationRequests: [], flows: [] };
    }

    /** A result stored (or kept after a failed write) for exactly this sync: same position, same contents. */
    protected async storedResult(input: SyncInput, digest: string): Promise<SyncOutput | null> {
        const id = { since: input.since, nextBatch: input.nextBatch, digest };
        if (this.unsaved && sameSync(this.unsaved.sync, id)) {
            await this.store.write(this.unsaved.entries);
            const output = this.unsaved.sync.output;
            this.unsaved = null;
            this.failedSince = null;
            return output;
        }
        const last = (await this.store.get(LAST_SYNC_KEY)) as StoredSync | undefined;
        return last && sameSync(last, id) ? last.output : null;
    }

    /**
     * Records the sync as handed out, in one write: the new position, the
     * result itself (for a re-feed after a lost answer), the to-device
     * dedupe window, and the slices' progress cleared. Only then is the
     * result returned. A failed write keeps the result in memory for the
     * same sync fed again.
     */
    protected async releaseSync(input: SyncInput, digest: string, output: SyncOutput, window: readonly string[]): Promise<Result<SyncOutput>> {
        const stored: StoredSync = { since: input.since, nextBatch: input.nextBatch, digest, output };
        const entries: [string, unknown][] = [
            [POSITION_KEY, { expected: input.nextBatch } satisfies StoredPosition],
            [LAST_SYNC_KEY, stored],
            [DEDUPE_KEY, window],
            [PROGRESS_KEY, null],
        ];
        try {
            await this.store.write(entries);
        } catch (e) {
            // Kept for the same sync fed again; no other sync is taken before it (but an initial one).
            this.unsaved = { sync: stored, entries };
            this.failedSince = { since: input.since };
            return err(this.failure(e));
        }
        this.unsaved = null;
        return ok(output);
    }

    /** What the machine handed back for one slice, added to the sync's part. */
    protected async collect(part: SyncPart, processed: readonly CoreToDevice[], refused: number): Promise<SyncPart> {
        const next: SyncPart = {
            candidates: [...part.candidates],
            roomKeys: [...part.roomKeys],
            undecryptable: part.undecryptable,
            refused: part.refused + refused,
            verificationRequests: [...part.verificationRequests],
            flows: [...part.flows],
        };
        for (const p of processed) {
            if (p.kind === "undecryptable" || p.kind === "invalid") {
                next.undecryptable += 1;
                continue;
            }
            const event = p.event;
            const type = typeof event.type === "string" ? event.type : "";
            const content = v.isPlainObject(event.content) ? event.content : {};
            const sender = p.kind === "decrypted" ? p.sender : typeof event.sender === "string" ? event.sender : "";
            if (type === "m.room_key" && p.kind === "decrypted") {
                if (typeof content.room_id === "string" && typeof content.session_id === "string") {
                    next.roomKeys.push({ roomId: content.room_id, sessionId: content.session_id, sender });
                }
                continue;
            }
            if (INTERNAL_TO_DEVICE.has(type)) continue;
            if (type.startsWith("m.key.verification.")) {
                if (typeof content.transaction_id === "string" && sender) next.flows.push([content.transaction_id, sender]);
                if (type === "m.key.verification.request" && p.kind === "plaintext") next.verificationRequests.push(event);
                continue;
            }
            const senderDevice = p.kind === "decrypted" ? p.senderDevice : null;
            next.candidates.push({
                id: await toDeviceId(p.kind === "decrypted" ? "d" : "p", sender, senderDevice, type, content),
                sender,
                senderDevice,
                type,
                content,
                encrypted: p.kind === "decrypted",
            });
        }
        return next;
    }

    /** Everything after a stored sync. Failures are reported, never withhold the position. */
    protected async afterSync(core: CryptoCore, input: SyncInput, part: SyncPart, dropped: Dropped): Promise<{ output: SyncOutput; window: readonly string[] }> {
        for (const [flow, sender] of part.flows) this.flows.set(flow, sender);
        const previous = (await this.store.get(DEDUPE_KEY)) as string[] | undefined;
        const { events: toDevice, window } = this.dedupeToDevice(part.candidates, Array.isArray(previous) ? previous : []);
        let followUpError: CryptoError | null = null;
        let requests: FlushReport = { sent: 0, failed: 0, failedKinds: [] };
        try {
            requests = await this.flush();
            await this.serveClaims(core);
            await this.refeedVerificationRequests(core, part.verificationRequests);
            await this.pollVerifications(core);
            await this.checkIdentities(core);
            await this.checkHealth(core);
            await this.checkCrossSigning(core);
        } catch (e) {
            followUpError = this.failure(e);
        }
        return {
            output: {
                nextBatch: input.nextBatch,
                toDevice,
                roomKeys: part.roomKeys,
                undecryptableToDevice: part.undecryptable,
                droppedToDevice: { tooLarge: dropped.tooLarge, malformed: dropped.malformed, refused: part.refused },
                requests,
                followUpError,
                fromStore: false,
            },
            window,
        };
    }

    /**
     * Hands each decrypted to-device event to the client once, across
     * restarts: the window of ids handed out is stored with the sync's
     * result (`releaseSync`). Plaintext events are never kept by the crate,
     * so never repeated, and pass as they are.
     */
    protected dedupeToDevice(events: readonly ClientToDeviceEvent[], window: readonly string[]): { events: ClientToDeviceEvent[]; window: readonly string[] } {
        const decryptedIds = events.filter((e) => e.encrypted).map((e) => e.id);
        const { fresh, window: next } = freshIds(window, decryptedIds);
        const handed = new Set<string>();
        const out = events.filter((e) => {
            if (!e.encrypted) return true;
            if (!fresh.has(e.id) || handed.has(e.id)) return false;
            handed.add(e.id);
            return true;
        });
        return { events: out, window: next };
    }

    // ------------------------------------------------------------ the request loop

    async flushRequests(): Promise<Result<FlushReport>> {
        return this.run(true, async () => {
            this.writable();
            return ok(await this.flush());
        });
    }

    /** One drain at a time; a call during a drain runs once more after it (coalesced). */
    protected flush(): Promise<FlushReport> {
        if (!this.flushRun) {
            const run = this.flushNow().finally(() => {
                if (this.flushRun === run) this.flushRun = null;
            });
            this.flushRun = run;
            return run;
        }
        if (!this.flushQueued) {
            const current = this.flushRun;
            this.flushQueued = current
                .catch(() => undefined)
                .then(() => {
                    this.flushQueued = null;
                    return this.flush();
                });
        }
        return this.flushQueued;
    }

    /**
     * Sends what the machine hands out, pass after pass, until a pass sends
     * nothing: so the second claim of a pair, handed out once the first is
     * answered, goes in the same drain. Every request handed out is sent or
     * kept for a retry; none is dropped, except a second key upload while
     * one is in flight (the machine builds a fresh one next time).
     */
    protected async flushNow(): Promise<FlushReport> {
        const core = this.core;
        if (!core || this.mode !== "full") return { sent: 0, failed: 0, failedKinds: [] };
        let sent = 0;
        let failed = 0;
        const failedKinds = new Set<string>();
        const attempted = new Set<string>();
        for (let pass = 0; pass < this.limits.flushPasses; pass++) {
            const todo = this.drainList(await core.outgoingRequests());
            let progressed = false;
            for (const [key, r] of todo) {
                if (attempted.has(key) || this.inFlight.has(key)) continue;
                if (r.kind === "keys-upload" && !this.mayStartUpload()) continue;
                attempted.add(key);
                const res = await this.sendAndMark(r);
                if (res.ok) {
                    sent += 1;
                    progressed = true;
                } else {
                    failed += 1;
                    failedKinds.add(r.kind);
                }
            }
            if (!progressed) break;
        }
        return { sent, failed, failedKinds: [...failedKinds] };
    }

    /**
     * What one pass sends: the requests kept for a retry and those the
     * machine hands out, merged by request id, so a failed request that the
     * machine hands out again goes once, not twice.
     */
    protected drainList(handedOut: readonly OutgoingRequest[]): Map<string, OutgoingRequest> {
        const todo = new Map<string, OutgoingRequest>();
        for (const r of [...this.retryQueue.values(), ...handedOut]) todo.set(r.id ?? `(untracked ${todo.size})`, r);
        return todo;
    }

    /** At most one key upload in flight: a second one's answer could mark keys published that were never sent (open item 17). */
    protected mayStartUpload(): boolean {
        return !this.uploadInFlight;
    }

    /**
     * Sends one request and hands the machine the answer. A request in
     * flight is not sent again meanwhile; one whose transport failed is kept
     * (by its id, so never twice) and sent again by the next drain, except
     * key uploads and queries, which the machine builds afresh.
     */
    protected async sendAndMark(r: OutgoingRequest): Promise<TransportResponse> {
        const core = this.core;
        if (!core) return { ok: false, retryable: false, message: "not open" };
        // Decrypt-only sends nothing, whatever asks.
        if (this.mode !== "full") return { ok: false, retryable: false, message: "opened decrypt-only: nothing is sent" };
        let uploadDone: () => void = () => undefined;
        if (r.kind === "keys-upload") {
            if (!this.mayStartUpload()) return { ok: false, retryable: true, message: "a key upload is in flight" };
            this.uploadInFlight = true;
            // Closed until the transport's answer comes, however late: the gate holds at the network too.
            this.uploadSettled = new Promise<void>((resolve) => (uploadDone = resolve));
        }
        if (r.id) this.inFlight.add(r.id);
        try {
            let res: TransportResponse;
            try {
                res = await this.options.transport.send(r);
            } catch (e) {
                res = { ok: false, retryable: true, message: e instanceof Error ? e.message : String(e) };
            }
            // Only a JSON object is an answer: anything else would be handed to the machine as one.
            if (res.ok && !this.isAnswer(res.body)) res = { ok: false, retryable: false, message: "the response body is not a JSON object" };
            if (!res.ok) {
                if (r.id && r.kind !== "keys-upload" && r.kind !== "keys-query") this.keepForRetry(r);
                return res;
            }
            if (r.id) await core.markRequestAsSent(r.id, r.kind, res.body);
            if (r.id) this.retryQueue.delete(r.id);
            if (r.kind === "keys-upload") {
                const counts = (JSON.parse(res.body) as { one_time_key_counts?: Record<string, number> }).one_time_key_counts;
                if (counts && typeof counts === "object") this.lastCounts = { ...counts };
            }
            if (r.kind === "keys-query") {
                const asked = (JSON.parse(r.body) as { device_keys?: Record<string, unknown> }).device_keys ?? {};
                for (const u of Object.keys(asked)) this.queried.add(u);
            }
            return res;
        } finally {
            if (r.id) this.inFlight.delete(r.id);
            if (r.kind === "keys-upload") {
                this.uploadInFlight = false;
                uploadDone();
            }
        }
    }

    /** Whether a response body counts as an answer (a JSON object). */
    protected isAnswer(body: unknown): boolean {
        return isJsonObjectText(body);
    }

    private keepForRetry(r: OutgoingRequest): void {
        if (!r.id) return;
        this.retryQueue.delete(r.id);
        this.retryQueue.set(r.id, r);
        while (this.retryQueue.size > this.limits.retryQueue) {
            const oldest = this.retryQueue.keys().next().value;
            if (oldest === undefined) break;
            this.retryQueue.delete(oldest);
        }
    }

    /** Sends a request an operation needs; its failure is the operation's. */
    protected async sendRequired(r: OutgoingRequest): Promise<void> {
        const res = await this.sendAndMark(r);
        if (!res.ok) throw new TransportFailure(res.message, res.retryable);
    }

    /**
     * `getMissingSessions` until it returns nothing, sending and answering
     * each claim before the next call: a new hybrid device needs both claims
     * of its pair before it has a session (open item 21).
     */
    protected async claimLoop(core: CryptoCore, users: readonly string[]): Promise<number> {
        for (let round = 0; round < this.limits.claimRounds; round++) {
            const claim = await core.getMissingSessions(users);
            if (!claim) return round;
            await this.sendRequired(claim);
        }
        throw new ClaimsUnsettled();
    }

    /** Before serving requests (the machine's own queue of devices to claim, for secrets and unwedging). */
    protected async serveClaims(core: CryptoCore): Promise<void> {
        await this.claimLoop(core, []);
        await this.flush();
    }

    // ------------------------------------------------------------ rooms

    async setRoomEncryption(roomId: string, content: RoomEncryptionContent): Promise<Result<RoomEncryptionOutcome>> {
        return this.run<RoomEncryptionOutcome>(true, async (core) => {
            this.writable();
            const room = v.roomId(roomId);
            if (!v.isPlainObject(content)) throw new v.InvalidArgument("content", "must be the m.room.encryption content object");
            const algorithm = typeof content.algorithm === "string" ? content.algorithm : "";
            const marked = await this.unsupportedMark(room);
            if (marked !== null) return ok({ status: "unsupported", algorithm: marked });
            if (algorithm !== this.roomAlgorithm) {
                await this.markUnsupported(room, algorithm || "(none)");
                return ok({ status: "unsupported", algorithm: algorithm || "(none)" });
            }
            const wanted: RoomEncryptionSettings = {
                algorithm,
                rotationPeriodMs: optionalCount(content.rotation_period_ms, "rotation_period_ms"),
                rotationPeriodMessages: optionalCount(content.rotation_period_msgs, "rotation_period_msgs"),
            };
            const decided = this.settingsDecision(await core.getRoomEncryption(room), wanted);
            if (decided) return ok(decided);
            await core.setRoomEncryption(room, wanted);
            return ok({ status: "stored" });
        });
    }

    /** Not this build's room: never store settings for it, never send into it, from now on (stored, so across restarts). */
    protected async markUnsupported(room: string, algorithm: string): Promise<void> {
        await this.store.write([[unsupportedKey(room), algorithm]]);
    }

    /** Settings are written once: with settings stored, the answer is the stored ones (null: write them). */
    protected settingsDecision(stored: RoomEncryptionSettings | null, wanted: RoomEncryptionSettings): RoomEncryptionOutcome | null {
        if (!stored) return null;
        if (stored.algorithm !== this.roomAlgorithm) return { status: "unsupported", algorithm: stored.algorithm };
        const same = stored.rotationPeriodMs === wanted.rotationPeriodMs && stored.rotationPeriodMessages === wanted.rotationPeriodMessages;
        // A change of options keeps the stored settings (reported, not re-set).
        return same ? { status: "unchanged" } : { status: "kept-stored", stored };
    }

    private async unsupportedMark(room: string): Promise<string | null> {
        const m = await this.store.get(unsupportedKey(room));
        return typeof m === "string" ? m : null;
    }

    async roomSupport(roomId: string): Promise<Result<RoomSupport>> {
        return this.run(true, async (core) => ok(await this.roomSupportNow(core, v.roomId(roomId))));
    }

    protected async roomSupportNow(core: CryptoCore, room: string): Promise<RoomSupport> {
        const marked = await this.unsupportedMark(room);
        if (marked !== null) return { status: "unsupported", algorithm: marked };
        const stored = await core.getRoomEncryption(room);
        if (!stored) return { status: "not-encrypted" };
        if (stored.algorithm !== this.roomAlgorithm) return { status: "unsupported", algorithm: stored.algorithm };
        return { status: "hybrid", settings: stored };
    }

    async prepareRoom(roomId: string, members: readonly string[]): Promise<Result<PrepareOutcome>> {
        return this.run(true, (core) => {
            this.writable();
            const room = v.roomId(roomId);
            const users = v.users(members);
            return this.inRoom(room, () => this.prepare(core, room, users));
        });
    }

    /** One share or encryption at a time per room: two at once would each share a session and race the claims. */
    protected inRoom<T>(room: string, fn: () => Promise<T>): Promise<T> {
        const before = this.roomQueues.get(room) ?? Promise.resolve();
        const run = before.then(fn, fn);
        const tail = run.catch(() => undefined);
        this.roomQueues.set(room, tail);
        void tail.then(() => {
            if (this.roomQueues.get(room) === tail) this.roomQueues.delete(room);
        });
        return run;
    }

    /**
     * The settings a share uses: the room's, with the rotation by messages
     * at most MAX_INDEX, so that every message index this device sends is
     * one the receivers' replay records cover (upstream clamps there too).
     */
    protected shareSettings(settings: RoomEncryptionSettings): RoomEncryptionSettings {
        const n = settings.rotationPeriodMessages;
        return n === null ? settings : { ...settings, rotationPeriodMessages: Math.min(Math.max(n, 1), MAX_INDEX) };
    }

    protected async prepare(core: CryptoCore, room: string, members: readonly string[]): Promise<Result<PrepareOutcome>> {
        const support = await this.roomSupportNow(core, room);
        if (support.status === "not-encrypted") return err({ code: "room-not-encrypted", message: "feed the room's m.room.encryption state first" });
        if (support.status === "unsupported") {
            return err({ code: "room-unsupported", message: "the room's encryption names another algorithm", algorithm: support.algorithm });
        }
        try {
            const queried = await this.queryMembers(core, members);
            if (queried) return err(queried);
            const claimRounds = await this.claimLoop(core, members);
            let requests: readonly OutgoingRequest[];
            try {
                requests = await core.shareRoomKey(room, members, this.shareSettings(support.settings));
            } catch (e) {
                return err(await this.shareFailure(core, members, e));
            }
            for (const r of requests) await this.sendRequired(r);
            return ok({ claimRounds, sharedWith: requests.length });
        } catch (e) {
            if (e instanceof TransportFailure) return err({ code: "transport-failed", message: e.message, retryable: e.retryable });
            if (e instanceof ClaimsUnsettled) return err({ code: "claims-did-not-settle", message: e.message });
            throw e;
        }
    }

    /** The members tracked, and their key queries sent and answered, before any claim. */
    protected async queryMembers(core: CryptoCore, members: readonly string[]): Promise<CryptoError | null> {
        await core.updateTrackedUsers(members);
        const flushed = await this.flush();
        if (flushed.failedKinds.includes("keys-query")) {
            return { code: "transport-failed", message: "the members' key query could not be sent", retryable: true };
        }
        return null;
    }

    /** A failed share, typed: an identity change names its users; our own identity's state is said plainly. */
    protected async shareFailure(core: CryptoCore, members: readonly string[], e: unknown): Promise<CryptoError> {
        if (e instanceof CoreError) {
            if (e.code === "identity-changed") {
                const users: string[] = [];
                for (const u of members) {
                    const id = await core.identity(u);
                    if (id && !id.own && (id.needsApproval || id.verificationViolation)) users.push(u);
                }
                return { code: "identity-needs-acknowledgement", message: "sending is paused until these identity changes are accepted", users };
            }
            if (e.code === "cross-signing-not-set-up") {
                return { code: "own-identity-not-ready", message: "set up cross-signing first", reason: "cross-signing-not-set-up" };
            }
            if (e.code === "own-device-not-verified") {
                return { code: "own-identity-not-ready", message: "verify this device first", reason: "device-not-verified" };
            }
        }
        return this.failure(e);
    }

    async encryptRoomEvent(input: EncryptInput): Promise<Result<EncryptedContent>> {
        return this.run(true, async (core) => {
            this.writable();
            if (!v.isPlainObject(input)) throw new v.InvalidArgument("input", "must be an object");
            const room = v.roomId(input.roomId);
            const members = v.users(input.members);
            const type = v.eventType(input.type);
            const content = v.jsonObject(input.content, "content");
            return this.inRoom(room, async (): Promise<Result<EncryptedContent>> => {
                for (let attempt = 0; attempt < 2; attempt++) {
                    const prepared = await this.prepare(core, room, members);
                    if (!prepared.ok) return prepared;
                    try {
                        // The checked call only: it refuses where upstream's encrypt would trap.
                        const encrypted = await core.encryptRoomEvent(room, type, content);
                        return ok({ type: "m.room.encrypted", content: JSON.parse(encrypted) as Record<string, unknown> });
                    } catch (e) {
                        if (!(e instanceof CoreError)) throw e;
                        if (e.code === "not-hybrid") return err({ code: "room-unsupported", message: "the room's session is not under the hybrid algorithm", algorithm: null });
                        if (e.code !== "room-key-not-shared" || !this.retryAfterNotShared()) {
                            if (e.code === "room-key-not-shared") return err({ code: "room-key-not-shared", message: "the room key was not shared with the members" });
                            throw e;
                        }
                        // Share again (a new room key), then encrypt again: once.
                    }
                }
                return err({ code: "room-key-not-shared", message: "the room key could not be shared and used after preparing again" });
            });
        });
    }

    /** After `room-key-not-shared`, prepare once more and encrypt again. */
    protected retryAfterNotShared(): boolean {
        return true;
    }

    async decryptRoomEvent(input: DecryptInput): Promise<Result<DecryptOutcome>> {
        return this.run(true, async (core) => {
            if (!v.isPlainObject(input)) throw new v.InvalidArgument("input", "must be an object");
            const room = v.roomId(input.roomId);
            const event = input.event;
            if (!v.isPlainObject(event)) throw new v.InvalidArgument("event", "must be the event object");
            const eventId = v.eventId(event.event_id, "event.event_id");
            const sender = v.userId(event.sender, "event.sender");
            if (event.type !== "m.room.encrypted") throw new v.InvalidArgument("event.type", "must be m.room.encrypted");
            const text = v.jsonObject(event, "event");
            const undecryptable = (reason: Extract<DecryptOutcome, { kind: "undecryptable" }>["reason"], withheldCode: string | null = null) =>
                ok<DecryptOutcome>({ kind: "undecryptable", eventId, reason, withheldCode });

            let decrypted;
            try {
                decrypted = await this.decryptOnce(core, room, text, sender);
            } catch (e) {
                if (!(e instanceof CoreError)) throw e;
                switch (e.code) {
                    case "sender-mismatch":
                        return undecryptable("sender-mismatch");
                    case "missing-key":
                        return undecryptable("missing-key", e.withheldCode);
                    case "not-hybrid":
                        return undecryptable("not-hybrid");
                    case "decryption-failed":
                        return undecryptable("failed", e.withheldCode);
                    default:
                        throw e;
                }
            }
            const verdict = await this.replayCheck(room, decrypted.sessionId, decrypted.messageIndex, eventId, v.originTs(event.origin_server_ts));
            const plain = decrypted.event;
            const type = typeof plain.type === "string" ? plain.type : "";
            const content = v.isPlainObject(plain.content) ? plain.content : {};
            if (verdict.verdict === "replay") {
                this.emit({ type: "replay-detected", roomId: room, eventId, sessionId: decrypted.sessionId, messageIndex: decrypted.messageIndex });
                return ok({
                    kind: "replay",
                    eventId,
                    sessionId: decrypted.sessionId,
                    messageIndex: decrypted.messageIndex,
                    firstSeenOriginServerTs: verdict.firstSeenOriginServerTs,
                    earlierThanFirstSeen: verdict.earlier,
                    // The copy that claims to be earlier is the one to show, so the client gets its plaintext.
                    earlierCopy: verdict.earlier ? { type, content, trust: decrypted.trust } : null,
                });
            }
            return ok({
                kind: "decrypted",
                eventId,
                sender: decrypted.sender,
                senderDevice: decrypted.senderDevice,
                type,
                content,
                trust: decrypted.trust,
                shieldStrict: decrypted.shieldStrict,
                shieldLax: decrypted.shieldLax,
                sessionId: decrypted.sessionId,
                messageIndex: decrypted.messageIndex,
                replayCheck: replayCheckOf(verdict),
            });
        });
    }

    /** The checked decryption; a sender mismatch is tried once more after the sender's devices are fetched. */
    protected async decryptOnce(core: CryptoCore, room: string, text: string, sender: string) {
        try {
            return await core.decryptRoomEvent(room, text);
        } catch (e) {
            // Decrypt-only sends nothing: no fetch, no second try.
            if (!(e instanceof CoreError) || e.code !== "sender-mismatch" || this.mode !== "full") throw e;
            const query = await core.queryKeysForUsers([sender]);
            const res = await this.sendAndMark(query);
            if (!res.ok) throw e;
            return core.decryptRoomEvent(room, text);
        }
    }

    /** The replay records: checked, and the first sight recorded, before the plaintext is handed out. */
    protected replayCheck(room: string, sessionId: string, index: number, eventId: string, originServerTs: number | null): Promise<ReplayVerdict> {
        if (!this.replay) throw new StorageFailure("read (not open)");
        return this.replay.check(room, sessionId, index, eventId, originServerTs);
    }

    // ------------------------------------------------------------ identities and devices

    async userDevices(userId: string): Promise<Result<readonly DeviceInfo[]>> {
        return this.run(true, async (core) => {
            const user = v.userId(userId);
            const devices = await core.devices(user);
            return ok(
                devices.map((d) => ({
                    userId: user,
                    deviceId: d.deviceId,
                    displayName: d.displayName,
                    signedByOwner: d.signedByOwner,
                    verified: d.verified,
                    blacklisted: d.blacklisted,
                    isThisDevice: user === core.userId && d.deviceId === core.deviceId,
                })),
            );
        });
    }

    async identityState(userId: string): Promise<Result<IdentityState>> {
        return this.run(true, async (core) => ok(await this.identityNow(core, v.userId(userId))));
    }

    /**
     * An identity's state. The master key last accepted here (pinned or
     * verified) is stored, so a change can show the old key beside the new.
     */
    protected async identityNow(core: CryptoCore, user: string): Promise<IdentityState> {
        const id = await core.identity(user);
        if (!id) return { kind: "unknown", userId: user };
        if (id.own) return { kind: "own", userId: user, masterKey: id.masterKey, verified: id.verified };
        const stored = await this.store.get(acceptedKey(user));
        const accepted = typeof stored === "string" ? stored : null;
        if (id.verificationViolation || id.needsApproval) {
            return { kind: "changed", userId: user, masterKey: id.masterKey, previousMasterKey: accepted, was: id.verificationViolation ? "verified" : "pinned" };
        }
        if (accepted !== id.masterKey && this.mode === "full") await this.store.write([[acceptedKey(user), id.masterKey]]);
        return { kind: id.verified ? "verified" : "pinned", userId: user, masterKey: id.masterKey };
    }

    async acknowledgeIdentityChange(userId: string): Promise<Result<AcknowledgeOutcome>> {
        return this.run(true, async (core) => {
            this.writable();
            const user = v.userId(userId);
            const id = await core.identity(user);
            if (!id || id.own) return err({ code: "unknown-identity", message: "no other user's identity is known for this id" });
            let action: AcknowledgeOutcome["action"] = "nothing";
            // A verified identity that changed is lifted only by withdrawing the verification (a pin alone does not).
            if (id.verificationViolation) {
                await core.withdrawVerification(user);
                action = "withdrawn";
            }
            const after = await core.identity(user);
            if (after?.needsApproval) {
                await core.pinIdentity(user);
                action = action === "nothing" ? "pinned" : action;
            }
            this.identitySnapshots.set(user, JSON.stringify(await this.identityNow(core, user)));
            return ok({ action, syncWithinMs: HOLD_MS });
        });
    }

    async withdrawVerification(userId: string): Promise<Result<null>> {
        return this.run(true, async (core) => {
            this.writable();
            const user = v.userId(userId);
            if (!(await core.identity(user))) return err({ code: "unknown-identity", message: "no identity is known for this user" });
            await core.withdrawVerification(user);
            return ok(null);
        });
    }

    /** After key queries: an identity that changed (or appeared changed) is an event. */
    protected async checkIdentities(core: CryptoCore): Promise<void> {
        const users = [...this.queried];
        this.queried.clear();
        for (const user of users) {
            const state = await this.identityNow(core, user);
            const snapshot = JSON.stringify(state);
            const before = this.identitySnapshots.get(user);
            this.identitySnapshots.set(user, snapshot);
            if (before === snapshot) continue;
            const ownChanged = state.kind === "own" && before !== undefined && (JSON.parse(before) as IdentityState).kind === "own" && (JSON.parse(before) as { masterKey: string }).masterKey !== state.masterKey;
            if (state.kind === "changed" || ownChanged) this.emit({ type: "identity-changed", userId: user, state });
        }
    }

    async crossSigningStatus(): Promise<Result<CrossSigningState>> {
        return this.run(true, async (core) => ok(await this.crossSigningNow(core)));
    }

    protected async crossSigningNow(core: CryptoCore): Promise<CrossSigningState> {
        const cs = await core.crossSigningStatus();
        const own = await core.identity(core.userId);
        const device = (await core.devices(core.userId)).find((d) => d.deviceId === core.deviceId);
        const allKeys = cs.hasMaster && cs.hasSelfSigning && cs.hasUserSigning;
        const ownIdentityVerified = Boolean(own?.verified);
        const thisDeviceSigned = Boolean(device?.signedByOwner);
        let status: CrossSigningState["status"];
        if (!own) status = "needs-bootstrap";
        else if (!ownIdentityVerified) status = "verify-this-device";
        else if (!allKeys) status = "waiting-for-secrets";
        else if (!thisDeviceSigned) status = "needs-bootstrap";
        else status = "ready";
        if (status !== "ready" && this.storage && (await this.pendingReset())) status = "reset-pending";
        return {
            status,
            hasMaster: cs.hasMaster,
            hasSelfSigning: cs.hasSelfSigning,
            hasUserSigning: cs.hasUserSigning,
            ownIdentityVerified,
            thisDeviceSigned,
            thisDeviceTrusted: ownIdentityVerified && thisDeviceSigned,
        };
    }

    private async checkCrossSigning(core: CryptoCore): Promise<void> {
        const state = await this.crossSigningNow(core);
        const snapshot = JSON.stringify(state);
        if (snapshot !== this.crossSigningSnapshot) {
            if (this.crossSigningSnapshot !== null) this.emit({ type: "own-cross-signing", state });
            this.crossSigningSnapshot = snapshot;
        }
    }

    async bootstrapCrossSigning(): Promise<Result<CrossSigningState>> {
        return this.run(true, (core) => this.setUpIdentity(core, false));
    }

    async resetCrossSigning(confirmation: typeof RESET_CONFIRMATION): Promise<Result<CrossSigningState>> {
        return this.run(true, (core) => {
            if (confirmation !== RESET_CONFIRMATION) throw new v.InvalidArgument("confirmation", `must be "${RESET_CONFIRMATION}" (the person confirmed the reset)`);
            return this.setUpIdentity(core, true);
        });
    }

    /**
     * Makes our identity: the device keys first, then the identity, then
     * this device's signature. Without `reset`, an identity on the server
     * this device holds no keys of is refused (verify from another device
     * instead); with it, a new identity replaces it, and its upload asks the
     * transport for interactive auth.
     */
    private async setUpIdentity(core: CryptoCore, reset: boolean): Promise<Result<CrossSigningState>> {
        this.writable();
        try {
            const pending = await this.pendingReset();
            if (pending) {
                if (!reset) return err({ code: "identity-reset-pending", message: "a reset of the identity did not finish: finish it with resetCrossSigning, which sends the same keys again" });
                // The same keys again: the machine stored the new identity before handing out its upload.
                await this.uploadIdentity(core, pending);
            } else {
                // What the server holds now, not what we last heard.
                await this.sendRequired(await core.queryKeysForUsers([core.userId]));
                const cs = await core.crossSigningStatus();
                if (!reset && (await core.identity(core.userId)) && !cs.hasMaster) {
                    return err({ code: "identity-exists", message: "an identity exists and this device holds none of its keys: verify this device from another one, or reset the identity" });
                }
                await this.flush();
                const b = await core.bootstrapCrossSigning(reset);
                const upload: PendingReset = { signingKeys: b.signingKeys, signatures: b.signatures };
                // Kept before anything is sent: a failure, or a stop, resumes with these keys rather than making others.
                if (reset) await this.store.write([[RESET_PENDING_KEY, upload]]);
                if (b.keysUpload) await this.sendUploadWaiting(b.keysUpload);
                await this.uploadIdentity(core, upload);
            }
            if (reset) await this.store.write([[RESET_PENDING_KEY, null]]);
        } catch (e) {
            if (e instanceof TransportFailure) return err({ code: "transport-failed", message: e.message, retryable: e.retryable });
            throw e;
        }
        const state = await this.crossSigningNow(core);
        this.crossSigningSnapshot = JSON.stringify(state);
        return ok(state);
    }

    /** A reset whose upload has not gone through, or null. */
    protected async pendingReset(): Promise<PendingReset | null> {
        const p = (await this.store.get(RESET_PENDING_KEY)) as PendingReset | null | undefined;
        return p ?? null;
    }

    /** The identity's keys, then this device's signature with them, then our keys as the server now holds them. */
    private async uploadIdentity(core: CryptoCore, upload: PendingReset): Promise<void> {
        let res: TransportResponse;
        try {
            res = await this.options.transport.send(upload.signingKeys);
        } catch (e) {
            res = { ok: false, retryable: true, message: e instanceof Error ? e.message : String(e) };
        }
        if (!res.ok) throw new TransportFailure(res.message, res.retryable);
        // The same check as every other answer: only a JSON object is one.
        if (!this.isAnswer(res.body)) throw new TransportFailure("the server's answer to the identity upload is not a JSON object", true);
        await this.sendRequired(upload.signatures);
        await this.sendRequired(await core.queryKeysForUsers([core.userId]));
        await this.flush();
    }

    /** A key upload an operation needs: waits for one in flight to get its answer instead of sending a second. */
    protected async sendUploadWaiting(r: OutgoingRequest): Promise<void> {
        while (this.uploadInFlight) await this.uploadSettled;
        await this.sendRequired(r);
    }

    // ------------------------------------------------------------ verification

    private toState(core: CryptoCore, c: CoreVerification): VerificationState {
        return {
            flowId: c.flowId,
            otherUserId: c.otherUserId,
            otherDeviceId: c.otherDeviceId,
            ownDevice: c.otherUserId === core.userId,
            weStarted: c.weStarted,
            phase: c.phase,
            emoji: c.emoji,
            qrCode: c.qrCode,
            cancelReason: c.cancelReason,
        };
    }

    /**
     * A flow's state. The machine forgets a finished flow at its next sync
     * (and one that timed out), so the last state seen stands in: a flow
     * that ended done or cancelled stays so, and one that vanished before
     * finishing reads as cancelled.
     */
    private async flowState(core: CryptoCore, flow: string): Promise<VerificationState | null> {
        const user = this.flows.get(flow);
        if (!user) return null;
        const c = await core.verification(user, flow);
        const last = this.flowSnapshots.get(flow);
        const before = last ? (JSON.parse(last) as VerificationState) : null;
        if (c) {
            const state = this.toState(core, c);
            // Once only the emoji comparison is left, the machine no longer names the other device.
            return state.otherDeviceId === null && before?.otherDeviceId ? { ...state, otherDeviceId: before.otherDeviceId } : state;
        }
        if (!before) return null;
        if (before.phase === "done" || before.phase === "cancelled") return before;
        return { ...before, phase: "cancelled", emoji: null, qrCode: null, cancelReason: "ended-without-finishing" };
    }

    /** Keeps the flows known to a bound: the oldest finished ones are forgotten first. */
    private pruneFlows(): void {
        const MAX_FLOWS = 256;
        for (const [flow, snapshot] of this.flowSnapshots) {
            if (this.flows.size <= MAX_FLOWS) break;
            const phase = (JSON.parse(snapshot) as VerificationState).phase;
            if (phase === "done" || phase === "cancelled") {
                this.flows.delete(flow);
                this.flowSnapshots.delete(flow);
            }
        }
    }

    /** Emits each flow whose state changed; a finished verification of our own identity asks for its keys. */
    protected async pollVerifications(core: CryptoCore): Promise<void> {
        this.pruneFlows();
        for (const flow of [...this.flows.keys()]) {
            const state = await this.flowState(core, flow);
            if (!state) continue;
            const snapshot = JSON.stringify(state);
            if (this.flowSnapshots.get(flow) === snapshot) continue;
            this.flowSnapshots.set(flow, snapshot);
            this.emit({ type: "verification", state });
            if (state.phase === "done" && state.ownDevice) {
                const cs = await core.crossSigningStatus();
                if (!(cs.hasMaster && cs.hasSelfSigning && cs.hasUserSigning) && (await core.requestMissingSecrets())) await this.flush();
            }
        }
    }

    /**
     * The machine ignores a verification request from a device it does not
     * know. A new device's request often arrives in the same sync that
     * announces the device, before its keys are fetched: fetch them, then
     * feed the (plaintext) request again. Fed with the latest key counts, so
     * the key supply is not read as empty.
     */
    protected async refeedVerificationRequests(core: CryptoCore, requests: readonly Readonly<Record<string, unknown>>[]): Promise<void> {
        for (const event of requests) {
            const content = event.content as Record<string, unknown>;
            const sender = String(event.sender);
            const flow = String(content.transaction_id);
            const from = String(content.from_device);
            if (await core.verification(sender, flow)) continue;
            if (!(await core.devices(sender)).some((d) => d.deviceId === from)) {
                await core.updateTrackedUsers([sender]);
                await this.flush();
                if (!(await core.devices(sender)).some((d) => d.deviceId === from)) continue;
            }
            if (this.lastCounts === null) continue;
            await core.receiveSyncChanges({ toDevice: [event], changed: [], left: [], counts: this.lastCounts, unusedFallback: null });
        }
    }

    private async verificationStep(
        flowId: string,
        allowed: readonly VerificationState["phase"][],
        step: (core: CryptoCore, user: string, flow: string) => Promise<readonly OutgoingRequest[]>,
    ): Promise<Result<VerificationState>> {
        return this.run(true, async (core) => {
            this.writable();
            const flow = v.flowId(flowId);
            const before = await this.flowState(core, flow);
            if (!before) return err({ code: "unknown-verification", message: "no verification with this id" });
            if (!allowed.includes(before.phase)) {
                return err({ code: "verification-step-refused", message: `not possible in the ${before.phase} phase`, phase: before.phase });
            }
            try {
                for (const r of await step(core, before.otherUserId, flow)) await this.sendRequired(r);
                await this.flush();
            } catch (e) {
                if (e instanceof TransportFailure) return err({ code: "transport-failed", message: e.message, retryable: e.retryable });
                if (e instanceof StepRefused) return err({ code: "verification-step-refused", message: e.message, phase: before.phase });
                throw e;
            }
            await this.pollVerifications(core);
            const after = await this.flowState(core, flow);
            return after ? ok(after) : err({ code: "unknown-verification", message: "the verification is gone" });
        });
    }

    async startVerification(userId: string, deviceId: string | null): Promise<Result<VerificationState>> {
        return this.run(true, async (core) => {
            this.writable();
            const user = v.userId(userId);
            const device = deviceId === null ? null : v.deviceId(deviceId);
            if (device === null && user !== core.userId) throw new v.InvalidArgument("deviceId", "is required for another user");
            if (device !== null && !(await core.devices(user)).some((d) => d.deviceId === device)) {
                await core.updateTrackedUsers([user]);
                await this.flush();
                if (!(await core.devices(user)).some((d) => d.deviceId === device)) {
                    throw new v.InvalidArgument("deviceId", "is not a known device of this user");
                }
            }
            const { flowId, request } = await core.requestVerification(user, device ?? "");
            this.flows.set(flowId, user);
            try {
                await this.sendRequired(request);
            } catch (e) {
                if (e instanceof TransportFailure) return err({ code: "transport-failed", message: e.message, retryable: e.retryable });
                throw e;
            }
            await this.pollVerifications(core);
            const state = await this.flowState(core, flowId);
            return state ? ok(state) : err({ code: "unknown-verification", message: "the verification was not created" });
        });
    }

    acceptVerification(flowId: string): Promise<Result<VerificationState>> {
        return this.verificationStep(flowId, ["incoming"], async (core, user, flow) => nonNull(await core.acceptVerification(user, flow)));
    }

    startSas(flowId: string): Promise<Result<VerificationState>> {
        return this.verificationStep(flowId, ["ready"], async (core, user, flow) => nonNull(await core.startSas(user, flow)));
    }

    acceptSas(flowId: string): Promise<Result<VerificationState>> {
        return this.verificationStep(flowId, ["sas-incoming"], async (core, user, flow) => nonNull(await core.acceptSas(user, flow)));
    }

    confirmSas(flowId: string): Promise<Result<VerificationState>> {
        return this.verificationStep(flowId, ["emoji"], (core, user, flow) => core.confirmSas(user, flow));
    }

    rejectSas(flowId: string): Promise<Result<VerificationState>> {
        return this.verificationStep(flowId, ["emoji", "sas-started", "sas-incoming", "confirmed"], async (core, user, flow) =>
            nonNull(await core.cancelVerification(user, flow, "m.mismatched_sas")),
        );
    }

    cancelVerification(flowId: string): Promise<Result<VerificationState>> {
        return this.verificationStep(
            flowId,
            ["requested", "incoming", "ready", "sas-incoming", "sas-started", "emoji", "confirmed", "qr-shown", "qr-scanned-by-other", "qr-reciprocated"],
            async (core, user, flow) => nonNull(await core.cancelVerification(user, flow, null)),
        );
    }

    showQrCode(flowId: string): Promise<Result<VerificationState>> {
        return this.verificationStep(flowId, ["ready"], async (core, user, flow) => {
            if (!(await core.showQrCode(user, flow))) throw new StepRefused("this verification cannot use a QR code (the other device cannot scan one, or our identity is not set up)");
            return [];
        });
    }

    scanQrCode(flowId: string, data: string): Promise<Result<VerificationState>> {
        return this.run(true, async () => {
            const bytes = v.bytes(data, "data");
            return this.verificationStep(flowId, ["ready", "qr-shown"], async (core, user, flow) => nonNull(await core.scanQrCode(user, flow, bytes)));
        });
    }

    confirmQrScanned(flowId: string): Promise<Result<VerificationState>> {
        return this.verificationStep(flowId, ["qr-scanned-by-other"], (core, user, flow) => core.confirmQrScanned(user, flow));
    }

    async verification(flowId: string): Promise<Result<VerificationState>> {
        return this.run(true, async (core) => {
            const state = await this.flowState(core, v.flowId(flowId));
            return state ? ok(state) : err({ code: "unknown-verification", message: "no verification with this id" });
        });
    }

    async verifications(): Promise<Result<readonly VerificationState[]>> {
        return this.run(true, async (core) => {
            const states: VerificationState[] = [];
            for (const flow of this.flows.keys()) {
                const s = await this.flowState(core, flow);
                if (s) states.push(s);
            }
            return ok(states);
        });
    }

    // ------------------------------------------------------------ prekeys

    async prekeyHealth(): Promise<Result<PrekeyHealthReport>> {
        return this.run(true, async () => ok(await this.prekeyHealthNow()));
    }

    protected async prekeyHealthNow(): Promise<PrekeyHealthReport> {
        const h = await (this.core as CryptoCore).prekeyHealth();
        const problems: PrekeyProblem[] = [];
        if (h.needsRetirement) problems.push("needs-retirement");
        if (h.waitingReports >= this.limits.uploadStuckReports) problems.push("upload-stuck");
        if (h.rotationHeldBack) problems.push("rotation-held-back");
        if (h.lastError) problems.push("upkeep-error");
        return { ...h, problems };
    }

    /** After every sync: problems surfaced as an event; a needed retirement done (the only automatic one). */
    protected async checkHealth(core: CryptoCore): Promise<void> {
        const report = await this.prekeyHealthNow();
        const snapshot = JSON.stringify(report);
        if (snapshot !== this.healthSnapshot && (report.problems.length > 0 || this.healthSnapshot !== null)) {
            this.emit({ type: "prekey-health", health: report });
        }
        this.healthSnapshot = report.problems.length > 0 || this.healthSnapshot !== null ? snapshot : null;
        if (report.needsRetirement) await this.retire(core, false);
    }

    async retireAfterRestore(options: { readonly afterKnownRestore: boolean }): Promise<Result<null>> {
        return this.run(true, async (core) => {
            this.writable();
            if (!v.isPlainObject(options)) throw new v.InvalidArgument("options", "must be { afterKnownRestore }");
            const restore = v.boolean(options.afterKnownRestore, "afterKnownRestore");
            if (!this.retirementAllowed(await this.prekeyHealthNow(), restore)) {
                return err({ code: "retirement-not-needed", message: "health does not ask for it and no restore was named" });
            }
            return this.retire(core, restore);
        });
    }

    /** Destructive (a pre-key message on its way under the retired fallback key no longer decrypts): only when health asks or after a named restore. */
    protected retirementAllowed(health: PrekeyHealthReport, afterKnownRestore: boolean): boolean {
        return afterKnownRestore || health.needsRetirement;
    }

    private async retire(core: CryptoCore, restore: boolean): Promise<Result<null>> {
        if ((await core.prekeyHealth()).waitingForUpload) await this.flush();
        if ((await core.prekeyHealth()).waitingForUpload) {
            return err({ code: "keys-waiting-for-upload", message: "keys wait for upload and the upload could not be sent" });
        }
        try {
            await core.retireAfterRestore(restore);
        } catch (e) {
            if (e instanceof CoreError && e.code === "retirement-not-needed") return err({ code: "retirement-not-needed", message: "the prekeys do not need retiring" });
            if (e instanceof CoreError && e.code === "keys-waiting-for-upload") return err({ code: "keys-waiting-for-upload", message: "keys wait for upload" });
            throw e;
        }
        this.emit({ type: "prekeys-retired", reason: restore ? "restore" : "health" });
        await this.flush();
        return ok(null);
    }

    // ------------------------------------------------------------ events

    async takeEvents(): Promise<Result<readonly CryptoEvent[]>> {
        const events: CryptoEvent[] = this.dropped > 0 ? [{ type: "events-dropped", count: this.dropped }, ...this.events] : this.events;
        this.events = [];
        this.dropped = 0;
        return ok(events);
    }
}

class TransportFailure extends Error {
    readonly retryable: boolean;
    constructor(message: string, retryable: boolean) {
        super(message);
        this.retryable = retryable;
    }
}

class StepRefused extends Error {}

class ClaimsUnsettled extends Error {
    constructor() {
        super("getMissingSessions still asked for claims after the round limit");
    }
}

const nonNull = (r: OutgoingRequest | null): OutgoingRequest[] => (r ? [r] : []);

function replayCheckOf(verdict: Exclude<ReplayVerdict, { verdict: "replay" }>): ReplayCheck {
    switch (verdict.verdict) {
        case "first":
            return "recorded";
        case "same":
            return "same";
        case "unverifiable":
            return "unverifiable";
        case "not-recorded":
            return "not-recorded";
    }
}

function isJsonObjectText(text: unknown): text is string {
    if (typeof text !== "string") return false;
    try {
        return v.isPlainObject(JSON.parse(text));
    } catch {
        return false;
    }
}

function optionalCount(value: unknown, argument: string): number | null {
    return value === undefined || value === null ? null : v.count(value, argument);
}

/**
 * A sync's input, checked: every field the right shape before any of it
 * reaches the core. The to-device events come from other users through the
 * server, so one that is not an event, or too large, is dropped and
 * counted rather than refusing the sync (which would stop it for good).
 */
function checkSync(sync: SyncInput, maxEventBytes: number): { input: SyncInput; dropped: Dropped } {
    if (!v.isPlainObject(sync)) throw new v.InvalidArgument("sync", "must be an object");
    const since = sync.since === null ? null : v.syncToken(sync.since, "since");
    const nextBatch = v.syncToken(sync.nextBatch, "nextBatch");
    if (!Array.isArray(sync.toDevice)) throw new v.InvalidArgument("toDevice", "must be an array");
    let tooLarge = 0;
    let malformed = 0;
    const toDevice: ToDeviceEventJson[] = [];
    for (const e of sync.toDevice as unknown[]) {
        if (!v.isPlainObject(e) || typeof e.sender !== "string" || typeof e.type !== "string" || !v.isPlainObject(e.content)) {
            malformed += 1;
            continue;
        }
        try {
            v.jsonObject(e, "toDevice[]", maxEventBytes);
        } catch (x) {
            if (x instanceof v.InvalidArgument && /longer than/.test(x.message)) tooLarge += 1;
            else malformed += 1;
            continue;
        }
        toDevice.push(e as ToDeviceEventJson);
    }
    const lists = sync.deviceLists;
    if (!v.isPlainObject(lists)) throw new v.InvalidArgument("deviceLists", "must be { changed, left }");
    const counts = sync.oneTimeKeyCounts;
    if (counts !== null && !v.isPlainObject(counts)) throw new v.InvalidArgument("oneTimeKeyCounts", "must be an object or null");
    const checkedCounts = counts === null ? null : Object.fromEntries(Object.entries(counts).map(([k, n]) => [v.eventType(k, "oneTimeKeyCounts key"), v.count(n, `oneTimeKeyCounts.${k}`)]));
    const fallback = sync.unusedFallbackKeyTypes;
    if (fallback !== null && (!Array.isArray(fallback) || fallback.length > 64)) throw new v.InvalidArgument("unusedFallbackKeyTypes", "must be an array or null");
    return {
        input: {
            since,
            nextBatch,
            toDevice,
            deviceLists: { changed: v.users(lists.changed, "deviceLists.changed"), left: v.users(lists.left, "deviceLists.left") },
            oneTimeKeyCounts: checkedCounts,
            unusedFallbackKeyTypes: fallback === null ? null : fallback.map((t, i) => v.eventType(t, `unusedFallbackKeyTypes[${i}]`)),
        },
        dropped: { tooLarge, malformed },
    };
}

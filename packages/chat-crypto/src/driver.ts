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
    PORT_METHODS,
    UNACCEPTED_IDENTITY_POLICY,
    type CryptoError,
    type CryptoEvent,
    type CryptoPort,
    type DecryptInput,
    type DecryptOutcome,
    type DeviceInfo,
    type DropDetail,
    type DropReason,
    MAX_DROP_DETAILS,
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
import type { CryptoTransport, OutgoingRequest, RequestKind, TransportResponse } from "./transport.ts";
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
    trapsPerEvent: 2,
    stopsPerEvent: 8,
    maxHeldEvents: 50_000,
    maxHeldBytes: 64 * v.MAX_JSON,
};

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
/**
 * Unsealed, beside the sealed entries: the driver's storage was written for
 * this store (by any passphrase). With `OPENED_KEY` it tells a wrong
 * passphrase (present, but nothing reads under this one) from storage that
 * is missing (a destroy that did not finish).
 */
const PRESENT_KEY = "store:present";
const PROGRESS_KEY = "sync:progress";
const ISOLATION_KEY = "sync:isolation";
/**
 * Our own identity as this store holds it: the master key (public) whose
 * private part the machine holds, and whether the driver has seen the
 * server hold exactly that key. Written before an identity made here is
 * uploaded, so a failed upload or a stop leaves it "not accepted".
 */
const OWN_IDENTITY_KEY = "identity:own";

interface OwnIdentityRecord {
    readonly master: string;
    readonly accepted: boolean;
}

/** The master key (public) in a signing-keys upload's body, or null. */
function masterOfUpload(body: string): string | null {
    try {
        const keys = (JSON.parse(body) as { master_key?: { keys?: Record<string, unknown> } }).master_key?.keys ?? {};
        const first = Object.values(keys)[0];
        return typeof first === "string" ? first : null;
    } catch {
        return null;
    }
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

/** The pseudo key of a feed of the device lists and counts alone. */
const LISTS = "#lists";
const chunkKey = (i: number) => `sync:chunk:${i}`;
const emptyIsolation = (): SyncIsolation => ({ isolate: [], stops: {}, traps: {} });
const emptyProgress = (since: string | null): SyncProgress => ({ since, attempts: 0, chunks: 0, heldEvents: 0, heldBytes: 0, inFlight: null, inFlightTrap: false });
/** Past the bound of what a sync not released may hold. */
class HeldTooMuch extends Error {}

const emptyPart = (): SyncPart => ({ candidates: [], roomKeys: [], undecryptable: 0, possiblyProcessed: 0, refused: 0, trapped: 0, details: [], verificationRequests: [], flows: [] });

function mergeParts(a: SyncPart, b: SyncPart): SyncPart {
    return {
        candidates: [...a.candidates, ...b.candidates],
        roomKeys: [...a.roomKeys, ...b.roomKeys],
        undecryptable: a.undecryptable + b.undecryptable,
        possiblyProcessed: a.possiblyProcessed + b.possiblyProcessed,
        refused: a.refused + b.refused,
        trapped: a.trapped + b.trapped,
        details: [...a.details, ...b.details].slice(0, MAX_DROP_DETAILS),
        verificationRequests: [...a.verificationRequests, ...b.verificationRequests],
        flows: [...a.flows, ...b.flows],
    };
}

/** A dropped event's detail: its sender and type, when they are well-formed strings. */
function dropDetail(event: unknown, reason: DropReason): DropDetail {
    const e = v.isPlainObject(event) ? event : {};
    const str = (x: unknown) => (typeof x === "string" && x.length <= 255 && v.wellFormed(x) ? x : null);
    return { sender: str(e.sender), type: str(e.type), reason };
}

/** A key for each event: a digest of its JSON and its occurrence (two identical events are two). */
async function eventKeys(events: readonly ToDeviceEventJson[]): Promise<string[]> {
    const seen = new Map<string, number>();
    const keys: string[] = [];
    for (const e of events) {
        const d = await v.digest(v.canonicalJson(e), 22);
        const n = seen.get(d) ?? 0;
        seen.set(d, n + 1);
        keys.push(`${d}.${n}`);
    }
    return keys;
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
    /** Whether the open this storage belongs to is still the current one: no read or write of an ended open. */
    private readonly alive: () => boolean;
    constructor(inner: DriverStorage, raw: DriverStorage, alive: () => boolean = () => true) {
        this.inner = inner;
        this.raw = raw;
        this.alive = alive;
    }
    get deleted(): boolean {
        return this.raw.deleted === true;
    }
    async get(key: string): Promise<unknown> {
        return this.guard("read", () => this.inner.get(key));
    }
    async write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
        return this.guard("write", () => this.inner.write(entries));
    }
    /** Under no sealing: for the presence marker, which must read whatever the passphrase. */
    getUnsealed(key: string): Promise<unknown> {
        return this.guard("read", () => this.raw.get(key));
    }
    writeUnsealed(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
        return this.guard("write", () => this.raw.write(entries));
    }
    private async guard<T>(what: "read" | "write", f: () => Promise<T>): Promise<T> {
        if (!this.alive()) throw new SessionEnded(`a ${what} of an open that has ended`);
        try {
            const out = await f();
            if (!this.alive()) throw new SessionEnded(`a ${what} of an open that has ended`);
            return out;
        } catch (e) {
            if (e instanceof SessionEnded || !this.alive()) throw e instanceof SessionEnded ? e : new SessionEnded(`a ${what} of an open that has ended`);
            if (e instanceof StoreDeleted || this.deleted) throw new StoreDeleted(what);
            if (e instanceof StorageUnavailable) throw e;
            throw new StorageFailure(what);
        }
    }
    close(): Promise<void> {
        return this.inner.close();
    }
}

class ReadOnly extends Error {}

/**
 * The open an operation started in has ended (`close()`, `recreate()`, a
 * store deleted under it) while the operation waited: it stops, and writes
 * nothing to the next open's storage or state.
 */
class SessionEnded extends Error {}

/** For a best-effort step: its failure is ignored, never the end of the open it belongs to. */
function ignoreUnlessEnded(e: unknown): void {
    if (e instanceof SessionEnded) throw e;
}

const ENDED: CryptoError = { code: "not-open", message: "the store was closed while this call ran: nothing of it was kept" };

/** The members of a `CryptoCore` that are not calls into the module (read at any time). */
const CORE_PLAIN = new Set<string | symbol>(["userId", "deviceId", "healthy", "stopReason", "stoppedIn"]);

/**
 * The core of one open: every call checks, before it starts and when it
 * settles, that the open is still the current one, and otherwise throws
 * `SessionEnded`. The raw core is kept for `close()`.
 */
const SESSION_OF = new WeakMap<CryptoCore, number>();

function sessionCore(raw: CryptoCore, token: number, alive: () => boolean): CryptoCore {
    const bound = new Proxy(raw, {
        get(target, name, receiver) {
            const value = Reflect.get(target, name, receiver) as unknown;
            if (typeof value !== "function" || CORE_PLAIN.has(name)) return typeof value === "function" ? value.bind(target) : value;
            return (...args: unknown[]) => {
                if (!alive()) return Promise.reject(new SessionEnded("the open this call belongs to has ended"));
                const result = (value as (...a: unknown[]) => unknown).apply(target, args);
                if (!(result instanceof Promise)) return result;
                return result.then(
                    (v) => {
                        if (!alive()) throw new SessionEnded("the open this call belongs to has ended");
                        return v;
                    },
                    (e: unknown) => {
                        throw alive() ? e : new SessionEnded("the open this call belongs to has ended");
                    },
                );
            };
        },
    });
    SESSION_OF.set(bound, token);
    return bound;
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

/** An open whose machine is in place, handed from its part in the lifecycle turn to its first operation. */
type Opening = { readonly core: CryptoCore; readonly token: number; readonly checked: OpenParams; readonly mode: OpenMode };

export class CryptoDriver implements CryptoPort {
    protected readonly options: DriverOptions;
    protected readonly limits: DriverLimits;
    protected readonly now: () => number;
    protected readonly roomAlgorithm: string;
    protected core: CryptoCore | null = null;
    /** The raw core of the current open (its calls are not bound to the open): only for close(). */
    private rawCore: CryptoCore | null = null;
    /**
     * The current open: a number every open and every drop of an instance
     * advances. An operation captures it when it starts; its core, storage
     * and transport answers are bound to it, so once it has ended the
     * operation stops at its next wait and writes nothing.
     */
    protected session = 0;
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
    protected partial: FeedState | null = null;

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
    private openRefusePattern: RegExp | null = null;
    private openRefusedUsers = new Set<string>();
    private dynamicRefusedUsers = new Set<string>();

    constructor(options: DriverOptions) {
        this.options = options;
        this.limits = { ...DEFAULT_LIMITS, ...options.limits };
        this.now = options.now ?? (() => Date.now());
        this.roomAlgorithm = options.roomAlgorithm ?? HYBRID_ROOM_ALGORITHM;
        // The gate of an identity the server does not hold, by allow-list: every port method passes through it,
        // and one whose row in UNACCEPTED_IDENTITY_POLICY is not "allowed" (or that has none) is refused while
        // the machine holds identity keys the server has not been seen to hold.
        const self = this as unknown as Record<string, (...a: unknown[]) => Promise<Result<unknown>>>;
        for (const method of PORT_METHODS) {
            const original = self[method];
            if (typeof original !== "function") continue;
            self[method] = (...args: unknown[]) => {
                const refused = this.gated(method);
                return refused ? Promise.resolve(err(refused)) : original.apply(this, args);
            };
        }
    }

    /** Signature uploads the request loop did not send while the identity was not accepted (a count, for tests and logs). */
    discardedSignatures = 0;

    /** The ids of the room events the machine handed out this open that were never sent: see refusedRequest. */
    protected refusedRoomRequests = new Set<string>();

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
    protected refusedRequest(r: OutgoingRequest): string | null {
        return r.kind === "room-message" ? "a room event of the machine's is never sent (this port verifies over to-device only)" : null;
    }

    /** Whether the machine holds identity keys, and whether the server holds them (kept beside the stored record). */
    protected heldIdentity: CrossSigningState["heldIdentity"] = "none";

    /** Every read-then-write of the identity record (the check, the bootstrap) runs alone, in call order. */
    private identityTurn: Promise<unknown> = Promise.resolve();
    protected inIdentityTurn<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.afterQueue(this.identityTurn, fn);
        this.identityTurn = run.catch(() => undefined);
        return run;
    }

    /** The open a bound core belongs to (every core an operation holds is one `sessionCore` made). */
    protected tokenOf(core: CryptoCore): number {
        const token = SESSION_OF.get(core);
        if (token === undefined) throw new Error("a core not bound to an open");
        return token;
    }

    /** Throws `SessionEnded` when the open `token` names is no longer the current one. */
    protected current(token: number): void {
        if (token !== this.session) throw new SessionEnded("the open this operation belongs to has ended");
    }

    /** Runs `fn` once `before` settles, if the open it was queued in is still the current one. */
    protected afterQueue<T>(before: Promise<unknown>, fn: () => Promise<T>): Promise<T> {
        const token = this.session;
        const go = () => {
            this.current(token);
            return fn();
        };
        return before.then(go, go);
    }

    /** A wait on something not bound to the open (a digest): the open must still be current when it settles. */
    protected async bound<T>(p: Promise<T>): Promise<T> {
        const token = this.session;
        const out = await p;
        this.current(token);
        return out;
    }

    /** One transport send for the open `token` names: not sent once it has ended, and its answer bound to it. */
    protected async transportSend(r: OutgoingRequest, token: number): Promise<TransportResponse> {
        // A second check, as in sendAndMark: every caller reaches this only after a wait bound to its open.
        this.current(token);
        try {
            const res = await this.options.transport.send(r);
            this.current(token);
            return res;
        } catch (e) {
            this.current(token);
            throw e;
        }
    }

    /** While the identity is not accepted, a method its policy row does not allow is refused. */
    protected gated(method: string): CryptoError | null {
        if (this.heldIdentity !== "unaccepted") return null;
        if ((UNACCEPTED_IDENTITY_POLICY as Record<string, string>)[method] === "allowed") return null;
        return {
            code: "own-identity-not-ready",
            message: `this device's identity is not on the server yet: ${method} waits until bootstrapCrossSigning has uploaded it`,
            reason: "identity-not-accepted",
        };
    }

    /** Writes our own identity's record (or clears it), and keeps what it says in memory for the gate. */
    protected async keepOwnIdentity(record: OwnIdentityRecord | null): Promise<void> {
        await this.store.write([[OWN_IDENTITY_KEY, record]]);
        this.heldIdentity = record === null ? "none" : record.accepted ? "accepted" : "unaccepted";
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
            if (e instanceof SessionEnded) return err(ENDED);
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
        // Never mapped here: an operation of an ended open stops (run() and open() answer it), writing nothing.
        if (e instanceof SessionEnded) throw e;
        if (e instanceof v.InvalidArgument) return e.toError();
        if (this.storeDeleted(e instanceof StoreDeleted)) return this.deletedError();
        if (e instanceof ReadOnly) return { code: "read-only", message: "opened decrypt-only: this call would send or write" };
        if (e instanceof StorageFailure) return { code: "storage-failed", message: `the driver's storage refused a ${e.message}: nothing was handed out; try again` };
        if (e instanceof StorageUnavailable || (e instanceof CoreError && e.code === "store-unavailable")) {
            return { code: "store-unavailable", message: "the store is not available now (an open that did not finish in time, or a connection closed by another tab's upgrade or by the browser): recreate() or open it again" };
        }
        if (e instanceof CoreError && e.code === "store-incomplete") return { code: "store-incomplete", message: e.message };
        if (e instanceof CoreError && e.code === "wrong-passphrase") return { code: "wrong-passphrase", message: e.message };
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

    /**
     * `open`, `close`, `destroy` and `recreate` run one at a time per
     * instance, in call order (the worker server runs calls as they come):
     * each waits for the one before it to finish its part in this turn. An
     * open's part is everything up to its machine being in place; its first
     * drain and identity check run after, as the open's first operation,
     * which a later `close()` ends rather than waits for.
     */
    private lifecycleTurn: Promise<unknown> = Promise.resolve();
    protected inLifecycle<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.lifecycleTurn.then(fn, fn);
        this.lifecycleTurn = run.catch(() => undefined);
        return run;
    }

    async open(params: OpenParams): Promise<Result<OpenInfo>> {
        const local = await this.inLifecycle(() => this.openLocal(params));
        return local.ok ? this.openRest(local.value) : local;
    }

    /** Whether the open `token` names is still the current one (everything of that open is bound to this). */
    protected openAlive(token: number): boolean {
        return this.session === token;
    }

    /** What an open makes before its machine is in place (in the lifecycle turn). */
    protected async openLocal(params: OpenParams): Promise<Result<Opening>> {
        if (this.deletedStore !== null) return err(this.deletedError());
        if (this.dead) return err(this.stoppedError());
        if (this.core) return err({ code: "already-open", message: "this instance already has a store open" });
        let checked: OpenParams;
        let mode: OpenMode;
        let refuseConfig: v.CheckedRefuseUsers | null;
        try {
            if (!v.isPlainObject(params)) throw new v.InvalidArgument("params", "must be an object");
            const storeName = v.storeName(params.storeName);
            mode = v.openMode(params.mode);
            if (mode === "decrypt-only" && storeName === null) throw new v.InvalidArgument("mode", "decrypt-only needs a stored store (a storeName)");
            refuseConfig = v.refuseUsersConfig(params.refuseUsers);
            checked = {
                userId: v.userId(params.userId),
                deviceId: v.deviceId(params.deviceId),
                storeName,
                passphrase: v.passphrase(params.passphrase, storeName),
                mode,
                ...(refuseConfig
                    ? {
                          refuseUsers: {
                              localpartPattern: refuseConfig.localpartPattern ? refuseConfig.localpartPattern.source : null,
                              userIds: refuseConfig.userIds,
                          },
                      }
                    : {}),
            };
        } catch (e) {
            return err(this.failure(e));
        }
        const key = checked.storeName === null ? null : openKey(mode, checked.storeName);
        if (key !== null && OPEN_STORES.has(key)) {
            return err({ code: "store-in-use", message: "a machine in this realm already has this store open (one machine per store)" });
        }
        // The open's number before its first wait: anything that ends it (a store deleted under it) is seen at once.
        // A second guard today: in the lifecycle turn nothing can end an open before its storage is in place (a
        // deleted store is seen only through `this.storage`), so taking it after the storage's waits would do too.
        const token = ++this.session;
        const alive = () => this.openAlive(token);
        // What this open made, so an open that ends part way closes exactly that, and nothing of the next open's.
        // Once in place (`this.storage`, `this.rawCore`), a drop closes them; until then only this open can.
        const made = { raw: null as DriverStorage | null, core: null as CryptoCore | null, rawPlaced: false, corePlaced: false };
        if (key !== null) OPEN_STORES.add(key);
        this.params = checked;
        this.mode = mode;
        this.openRefusePattern = refuseConfig?.localpartPattern ?? null;
        this.openRefusedUsers = new Set(refuseConfig?.userIds ?? []);
        try {
            // The driver's own storage first: it is cheap, and a store a decrypt-only process may not create stops here.
            const raw = await this.options.storage.open(checked.storeName);
            made.raw = raw;
            // This check and the next two are second guards today (see the open's number above): kept so that an open
            // never goes on once ended, whatever ends it later.
            if (!alive()) throw new SessionEnded("the open ended while its storage opened");
            const keys = await driverKeys(checked.passphrase);
            if (!alive()) throw new SessionEnded("the open ended while its keys were derived");
            const guarded = new GuardedStorage(checked.passphrase === null ? raw : new SealedDriverStorage(raw, keys), raw, alive);
            this.storage = guarded;
            made.rawPlaced = true;
            const opened = (await guarded.get(OPENED_KEY)) === true;
            const present = checked.storeName !== null && (await guarded.getUnsealed(PRESENT_KEY)) === true;
            // Written under some passphrase, and nothing reads under this one: the passphrase is wrong, not the store.
            if (present && !opened) throw new CoreError("wrong-passphrase", "this is not the store's passphrase: nothing was opened");
            if (mode === "decrypt-only" && !opened) {
                throw new StorageUnavailable("the main process has not opened this store yet");
            }
            // A crypto store with no driver storage at all: a destroy() that deleted the driver's database first and stopped.
            if (mode === "full" && !opened && checked.storeName !== null && (await this.storeIncomplete(checked.storeName))) {
                throw new CoreError("store-incomplete", "the crypto store exists without its driver storage (a destroy() that did not finish): destroy() it again");
            }
            if (!alive()) throw new SessionEnded("the open ended while it read its storage");
            if (mode === "full") {
                // Marked before the machine creates its store, so a first open stopped part way is retried, never
                // read as a half-destroyed store: the sealed marker first, then the unsealed one.
                await guarded.write([[OPENED_KEY, true]]);
                if (checked.storeName !== null) await guarded.writeUnsealed([[PRESENT_KEY, true]]);
            }
            this.replay = new ReplayGuard(guarded, keys.digests, { readOnly: mode === "decrypt-only" });
            const rawCore = await this.options.core(checked);
            made.core = rawCore;
            if (!alive()) throw new SessionEnded("the open ended while its machine was made");
            this.rawCore = rawCore;
            made.corePlaced = true;
            const core = sessionCore(rawCore, token, alive);
            if (mode === "full") await this.restoreOwnIdentity(core);
            this.core = core;
            return ok({ core, token, checked, mode });
        } catch (e) {
            if (e instanceof SessionEnded || !alive()) {
                // Ended part way (a store deleted under it): what it made is closed here, never left to the next open.
                if (made.core && !made.corePlaced && !this.dead) await made.core.close().catch(() => undefined);
                // A second guard today, as the checks above: the storage is in place before anything can end the open.
                if (made.raw && !made.rawPlaced) await made.raw.close().catch(() => undefined);
                // Its realm entry went with the drop that ended it (the entry `this.params` names is this open's).
                return err(ENDED);
            }
            const error = this.failure(e);
            await this.dropInstance();
            // A machine or storage made but not yet in place is this open's to close.
            if (made.core && !made.corePlaced && !this.dead) await made.core.close().catch(() => undefined);
            if (made.raw && !made.rawPlaced) await made.raw.close().catch(() => undefined);
            this.params = null;
            this.mode = null;
            return err(error);
        }
    }

    /** The open's first operation, outside the lifecycle turn: its first drain and identity check. */
    protected async openRest(o: Opening): Promise<Result<OpenInfo>> {
        const { core, token, checked, mode } = o;
        try {
            const identityKeys = await core.identityKeys();
            if (mode === "full") {
                // Our own identity, so that cross-signing status can be read; best effort.
                await core.updateTrackedUsers([checked.userId]);
                await this.flush(core).catch(ignoreUnlessEnded);
                // Whether the identity keys held are the server's, read again (from the record, or the server).
                try {
                    await this.checkOwnIdentity(core);
                } catch (e) {
                    if (!(e instanceof TransportFailure || e instanceof StorageUnavailable || e instanceof StorageFailure)) throw e;
                    // Not decided: the store opens, keys held are never taken as accepted, and the next sync checks again.
                    this.heldIdentity = (await core.crossSigningStatus()).hasMaster ? "unaccepted" : "none";
                }
            }
            // Every wait above is bound to this open, so an open that ended has answered not-open already.
            return ok({ userId: checked.userId, deviceId: checked.deviceId, identityKeys, mode });
        } catch (e) {
            // Closed while it opened: the open that ended is not this one's to clean up again.
            if (e instanceof SessionEnded) return err(ENDED);
            const error = this.failure(e);
            // Dropped in the lifecycle turn, and only if no lifecycle call ended this open meanwhile. Both are a
            // second guard today: a failure of an open that has ended reaches here as SessionEnded (every wait
            // above is bound to the open), so only a current open's failure gets here; kept so that a future
            // wait that is not bound cannot drop the next open.
            await this.inLifecycle(async () => {
                if (this.session !== token) return;
                await this.dropInstance();
                this.params = null;
                this.mode = null;
            });
            return err(error);
        }
    }

    /** Whether the crypto store exists while the driver's storage has never been written for it. */
    protected async storeIncomplete(storeName: string): Promise<boolean> {
        return (await this.options.coreStoreExists?.(storeName)) === true;
    }

    /** Forgets the instance (and its in-memory state); never calls the module once it is dead. */
    protected async dropInstance(): Promise<void> {
        // The open ends first: what of it still waits stops at its next wait and writes nothing.
        this.session += 1;
        const core = this.rawCore;
        const storage = this.storage;
        if (this.params?.storeName && this.mode) OPEN_STORES.delete(openKey(this.mode, this.params.storeName));
        this.resetOpenState();
        if (core && !this.dead) await core.close().catch(() => undefined);
        await storage?.close().catch(() => undefined);
    }

    /**
     * Every field that belongs to one open, back to its value before any
     * open: the one place they are reset, so nothing of an open reaches the
     * next one (another user's included). Events not taken are dropped. A
     * test walks the instance's own fields and fails on one neither reset
     * here nor named as the instance's own.
     */
    protected resetOpenState(): void {
        this.core = null;
        this.rawCore = null;
        this.storage = null;
        this.replay = null;
        this.unsaved = null;
        this.partial = null;
        this.syncing = false;
        this.lastCounts = null;
        this.uploadInFlight = false;
        this.uploadSettled = Promise.resolve();
        this.roomQueues.clear();
        this.inFlight.clear();
        this.retryQueue.clear();
        this.flushRun = null;
        this.flushQueued = null;
        this.queried.clear();
        this.flows.clear();
        this.flowSnapshots.clear();
        this.identitySnapshots.clear();
        this.healthSnapshot = null;
        this.crossSigningSnapshot = null;
        this.events = [];
        this.dropped = 0;
        this.discardedSignatures = 0;
        this.refusedRoomRequests = new Set();
        this.heldIdentity = "none";
        this.identityTurn = Promise.resolve();
        this.openRefusePattern = null;
        this.openRefusedUsers.clear();
        this.dynamicRefusedUsers.clear();
    }

    async close(): Promise<Result<null>> {
        return this.inLifecycle(async () => {
            if (!this.core && !this.dead && this.deletedStore === null) return err({ code: "not-open", message: "nothing is open" });
            await this.dropInstance();
            this.deletedStore = null;
            this.params = null;
            this.mode = null;
            this.failedSince = null;
            return ok(null);
        });
    }

    async destroy(storeName: string): Promise<Result<null>> {
        // After any open of this instance still being made (it may be of this store): one lifecycle call at a time.
        return this.inLifecycle(() => this.destroyNow(storeName));
    }

    protected async destroyNow(storeName: string): Promise<Result<null>> {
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
            await this.destroyStores(name);
        } catch (e) {
            return err(e instanceof StorageUnavailable || e instanceof CoreError ? this.failure(e) : { code: "store-unavailable", message: "the store could not be deleted (another tab may hold it)" });
        }
        return ok(null);
    }

    /**
     * The driver's database first: it holds the marker that the main
     * process opened the store, so a destroy that fails before the crypto
     * store is deleted leaves a store a decrypt-only open refuses, never
     * one on which it would build a new account. (The marker is sealed
     * under the passphrase, which `destroy` is not given, so the whole
     * database goes first.) A failed destroy must be repeated before the
     * store is used again.
     */
    protected async destroyStores(name: string): Promise<void> {
        await this.options.storage.destroy(name);
        await this.options.destroyCoreStore?.(name);
    }

    async health(): Promise<Result<HealthReport>> {
        if (this.storeDeleted()) return err(this.deletedError());
        const base = {
            open: this.core !== null,
            moduleStopped: this.dead !== null,
            restartRealm: this.dead?.restartRealm ?? false,
            stopReason: this.dead?.reason ?? null,
            mode: this.core ? this.mode : null,
            discardedSignatures: this.discardedSignatures,
            refusedRoomEvents: this.refusedRoomRequests.size,
        };
        if (this.dead || !this.core) return ok({ ...base, prekeys: null, thisDeviceTrusted: null });
        const read = await this.run(true, async (core) => ok({ prekeys: await this.prekeyHealthNow(core), trusted: (await this.crossSigningNow(core)).thisDeviceTrusted }));
        if (!read.ok) return read.error.code === "module-stopped" ? this.health() : read;
        return ok({ ...base, prekeys: read.value.prekeys, thisDeviceTrusted: read.value.trusted });
    }

    async recreate(): Promise<Result<OpenInfo>> {
        const local = await this.inLifecycle(async (): Promise<Result<Opening>> => {
            const params = this.params;
            if (this.storeDeleted()) return err(this.deletedError());
            if (!params) return err({ code: "not-open", message: "nothing was open to recreate" });
            if (this.dead && !this.options.recreateAfterStop) return err(this.stoppedError());
            const dynamicRefused = [...this.dynamicRefusedUsers];
            await this.dropInstance();
            this.params = null;
            this.mode = null;
            this.dead = null;
            // The failed sync (if any) must still be fed again: the client still holds the old position.
            const reopened = await this.openLocal(params);
            if (reopened.ok) this.dynamicRefusedUsers = new Set(dynamicRefused);
            return reopened;
        });
        return local.ok ? this.openRest(local.value) : local;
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
    protected syncFailed(sync: SyncInput, error: CryptoError, unprocessable = false): Result<SyncOutput> {
        this.failedSince = { since: sync.since };
        if (error.code === "module-stopped" || error.code === "storage-failed" || error.code === "store-deleted" || error.code === "store-unavailable") return err(error);
        if (unprocessable) {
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
            const token = this.session;
            try {
                const digest = await this.bound(this.syncDigest(input, dropped));
                // The same sync again, after its answer was lost: the same result, from storage, without the machine.
                const again = await this.storedResult(input, digest);
                if (again) return ok({ ...again, fromStore: true });
                const position = ((await this.store.get(POSITION_KEY)) as StoredPosition | undefined) ?? null;
                const refused = this.syncGate(input, position);
                if (refused) return err(refused);
                return await this.feedSync(core, input, digest, dropped, await this.syncProgress(input.since));
            } finally {
                // Only this open's flag: a sync of an ended open leaves the next open's alone.
                if (this.session === token) this.syncing = false;
            }
        });
    }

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
    protected async feedSync(core: CryptoCore, input: SyncInput, digest: string, dropped: Dropped, state: FeedState): Promise<Result<SyncOutput>> {
        const limit = this.limits.isolateAfterFailures;
        let chunks = [...state.chunks];
        let stored = state.stored;
        let attempts = state.progress.attempts;
        let heldEvents = state.progress.heldEvents ?? 0;
        let heldBytes = state.progress.heldBytes ?? 0;
        const isolate = new Set(state.isolation.isolate);
        const stops: Record<string, number> = { ...state.isolation.stops };
        const traps: Record<string, number> = { ...state.isolation.traps };
        let isolationChanged = false;
        const over = (k: string) => (traps[k] ?? 0) >= this.limits.trapsPerEvent || (stops[k] ?? 0) >= this.limits.stopsPerEvent;
        const unknown = new Set<string>();
        const inFlight = state.progress.inFlight;
        if (inFlight) {
            const trap = state.progress.inFlightTrap === true;
            for (const k of inFlight) {
                stops[k] = (stops[k] ?? 0) + 1;
                if (trap) traps[k] = (traps[k] ?? 0) + 1;
                if (k !== LISTS && !isolate.has(k) && over(k)) {
                    // From a slice (of any size, one event too) to alone: counted again from zero.
                    isolate.add(k);
                    stops[k] = 0;
                    traps[k] = 0;
                }
                unknown.add(k);
            }
            isolationChanged = true;
        }
        const isolation = (): SyncIsolation => ({ isolate: [...isolate], stops: { ...stops }, traps: { ...traps } });
        let current: SyncProgress = { ...state.progress, since: input.since, heldEvents, heldBytes, inFlight: null, inFlightTrap: false };
        const save = async (keys: readonly string[] | null, add: readonly SyncChunk[]): Promise<void> => {
            chunks = [...chunks, ...add];
            for (const c of add) {
                heldEvents += c.fed.length;
                heldBytes += JSON.stringify(c).length;
            }
            if (heldEvents > this.limits.maxHeldEvents || heldBytes > this.limits.maxHeldBytes) throw new HeldTooMuch();
            const progress: SyncProgress = { since: input.since, attempts, chunks: chunks.length, heldEvents, heldBytes, inFlight: keys, inFlightTrap: false };
            current = progress;
            // In memory, nothing is in flight unless the machine is being fed (a failed write does not make a stop).
            this.partial = { progress: { ...progress, inFlight: null }, isolation: isolation(), chunks, stored };
            await this.keepProgress(progress, chunks, stored, isolationChanged ? isolation() : null);
            stored = chunks.length;
            isolationChanged = false;
            this.partial = { progress: { ...progress, inFlight: null }, isolation: isolation(), chunks, stored };
        };
        const tooMuch = async (): Promise<Result<SyncOutput>> => {
            await this.clearHeld(chunks.length).catch(ignoreUnlessEnded);
            return this.syncFailed(input, { code: "internal", message: "more held for this sync than the bound" }, true);
        };

        const fed = new Set(chunks.flatMap((c) => c.fed));
        const keys = await this.bound(eventKeys(input.toDevice));
        const present = new Set(keys);
        const pending = input.toDevice.map((event, i) => ({ key: keys[i] as string, event })).filter((x) => !fed.has(x.key));
        let carry: SyncChunk[] = [];
        // Left out by an earlier re-fetch and carried again: fed again (first, as in flight), and the count it
        // was given taken back; what comes back undecryptable from it is counted again as possibly processed.
        const left = new Set(chunks.flatMap((c) => c.omitted ?? []));
        for (const c of chunks) for (const k of c.returned ?? []) left.delete(k);
        const back = pending.filter((x) => left.has(x.key)).map((x) => x.key);
        if (back.length > 0) {
            for (const k of back) unknown.add(k);
            const part = emptyPart();
            part.possiblyProcessed = -back.length;
            carry.push({ fed: [], part, returned: back });
        }
        // In flight at a stop and left out of this response (a re-fetch): their outcome is unknown; counted.
        const omitted = [...(inFlight ?? [])].filter((k) => k !== LISTS && !present.has(k) && !fed.has(k) && !left.has(k));
        if (omitted.length > 0) {
            const part = emptyPart();
            part.possiblyProcessed = omitted.length;
            carry.push({ fed: [], part, omitted });
        }
        // An event alone in flight at its limit of stops stops the module: dropped, so that the sync goes on.
        const trapped = pending.filter((x) => isolate.has(x.key) && over(x.key));
        if (trapped.length > 0) {
            const part = emptyPart();
            part.trapped = trapped.length;
            for (const x of trapped) if (part.details.length < MAX_DROP_DETAILS) part.details.push(dropDetail(x.event, "trapped"));
            carry.push({ fed: trapped.map((x) => x.key), part });
        }
        if (over(LISTS)) {
            // The lists alone stopped the module at their limit: only a start over leaves them.
            await save(null, carry).catch(ignoreUnlessEnded);
            return this.syncFailed(input, { code: "internal", message: "the device lists stopped the module" }, true);
        }
        if (heldEvents > this.limits.maxHeldEvents || heldBytes > this.limits.maxHeldBytes) return tooMuch();
        const live = pending.filter((x) => !trapped.includes(x));
        const ordered = this.feedOrder(live, unknown);
        type Item = (typeof ordered)[number];
        const steps: { items: Item[]; alone: boolean; unknown: boolean; lists: boolean }[] = [];
        let run: Item[] = [];
        const flush = () => {
            if (run.length === 0) return;
            // Consecutive runs of in-flight and new events, in the order given: never one slice of both.
            const groups: Item[][] = [];
            for (const x of run) {
                const last = groups.at(-1);
                if (last && unknown.has((last[0] as Item).key) === unknown.has(x.key)) last.push(x);
                else groups.push([x]);
            }
            for (const group of groups) {
                const unk = unknown.has((group[0] as Item).key);
                const slices = sliceToDevice(
                    group.map((x) => x.event),
                    this.limits.sliceEvents,
                    this.limits.sliceBytes,
                );
                let at = 0;
                for (const sl of slices) {
                    if (sl.length === 0) continue;
                    steps.push({ items: group.slice(at, at + sl.length), alone: false, unknown: unk, lists: false });
                    at += sl.length;
                }
            }
            run = [];
        };
        for (const x of ordered) {
            if (isolate.has(x.key)) {
                flush();
                steps.push({ items: [x], alone: true, unknown: unknown.has(x.key), lists: false });
            } else run.push(x);
        }
        flush();
        const listsAlone = isolate.size > 0 || attempts >= limit || steps.length === 0 || (steps.at(-1) as { alone: boolean }).alone;
        if (listsAlone) steps.push({ items: [], alone: true, unknown: false, lists: true });
        else (steps.at(-1) as { lists: boolean }).lists = true;

        for (const step of steps) {
            const stepKeys = step.items.length === 0 ? [LISTS] : step.items.map((x) => x.key);
            try {
                await save(stepKeys, carry);
            } catch (e) {
                if (e instanceof HeldTooMuch) return tooMuch();
                return this.syncFailed(input, this.failure(e));
            }
            carry = [];
            let got: readonly CoreToDevice[];
            try {
                got = await this.feedSlice(
                    core,
                    input,
                    step.items.map((x) => x.event),
                    step.lists,
                );
            } catch (e) {
                // A stop: the step stays in flight in storage, for the feed after recreate() to find.
                if ((e instanceof CoreError && e.code === "module-stopped") || !core.healthy()) {
                    // Attributed to this call by the core: recorded (best effort; the driver's storage is not the module's).
                    if (core.stoppedIn?.() === "receiveSyncChanges") {
                        await this.keepProgress({ ...current, inFlight: stepKeys, inFlightTrap: true }, chunks, stored, null).catch(ignoreUnlessEnded);
                    }
                    return this.syncFailed(input, this.failure(e));
                }
                const error = this.failure(e);
                if (step.alone && step.items.length === 1 && !step.lists) {
                    // Refused on its own: dropped and counted; the sync goes on.
                    const item = step.items[0] as Item;
                    const part = emptyPart();
                    part.refused = 1;
                    part.details.push(dropDetail(item.event, "refused"));
                    carry = [{ fed: [item.key], part }];
                    continue;
                }
                attempts += 1;
                if (attempts >= limit) {
                    for (const x of step.items) isolate.add(x.key);
                    isolationChanged = true;
                }
                try {
                    await save(null, []);
                } catch (s) {
                    ignoreUnlessEnded(s);
                    if (s instanceof HeldTooMuch) return tooMuch();
                }
                return this.syncFailed(input, error, step.lists && step.items.length === 0 && attempts > limit);
            }
            carry = [{ fed: step.items.map((x) => x.key), part: await this.collect(emptyPart(), got, step.unknown) }];
        }

        // Stored by the machine: from here on the position is released, whatever follows fails.
        chunks = [...chunks, ...carry];
        const whole = chunks.reduce((a, c) => mergeParts(a, c.part), emptyPart());
        this.failedSince = null;
        this.partial = null;
        this.unsaved = null;
        if (input.oneTimeKeyCounts) this.lastCounts = { ...input.oneTimeKeyCounts };
        const { output, window } = await this.afterSync(core, input, whole, dropped);
        return this.releaseSync(input, digest, output, window, { progress: { ...current, attempts: 0, chunks: chunks.length, inFlight: null, inFlightTrap: false }, isolation: emptyIsolation(), chunks, stored });
    }

    /** What was in flight at a stop goes first, as it was: its outcome is settled before anything new is fed. */
    protected feedOrder<T extends { readonly key: string }>(items: readonly T[], unknown: ReadonlySet<string>): T[] {
        return [...items.filter((x) => unknown.has(x.key)), ...items.filter((x) => !unknown.has(x.key))];
    }

    /**
     * One feed of the machine. The device lists and key counts go with the
     * last step only (earlier ones carry the last known counts, which never
     * read as "no keys").
     */
    protected async feedSlice(core: CryptoCore, input: SyncInput, events: readonly ToDeviceEventJson[], withLists: boolean): Promise<readonly CoreToDevice[]> {
        const known = this.lastCounts ?? {};
        return core.receiveSyncChanges({
            toDevice: events,
            changed: withLists ? input.deviceLists.changed : [],
            left: withLists ? input.deviceLists.left : [],
            // A sync without counts must not read as "zero keys": the last known counts stand in.
            counts: withLists ? (input.oneTimeKeyCounts ?? known) : known,
            unusedFallback: withLists ? input.unusedFallbackKeyTypes : null,
        });
    }

    /** The feed's progress (the in-memory copy first: it may be ahead of storage), for a sync from `since`. */
    protected async syncProgress(since: string | null): Promise<FeedState> {
        let s = this.partial;
        if (!s) {
            const p = (await this.store.get(PROGRESS_KEY)) as SyncProgress | null | undefined;
            if (p) {
                const chunks: SyncChunk[] = [];
                for (let i = 0; i < p.chunks; i++) chunks.push(((await this.store.get(chunkKey(i))) as SyncChunk | undefined) ?? { fed: [], part: emptyPart() });
                const isolation = ((await this.store.get(ISOLATION_KEY)) as SyncIsolation | null | undefined) ?? emptyIsolation();
                s = { progress: p, isolation, chunks, stored: p.chunks };
            } else {
                s = { progress: emptyProgress(since), isolation: emptyIsolation(), chunks: [], stored: 0 };
            }
        }
        // Another position (a start over): what was fed stays fed (a server delivers the same events again); the refusals, and the lists' stops, start over.
        if (s.progress.since !== since) {
            const { [LISTS]: _s, ...stops } = s.isolation.stops;
            const { [LISTS]: _t, ...traps } = s.isolation.traps;
            s = { ...s, progress: { ...s.progress, since, attempts: 0 }, isolation: { ...s.isolation, stops, traps } };
        }
        return s;
    }

    /** Stores the progress, the chunks not stored yet and (when it changed) the isolation, in one write. */
    protected async keepProgress(progress: SyncProgress, chunks: readonly SyncChunk[], stored: number, isolation: SyncIsolation | null): Promise<void> {
        const entries: [string, unknown][] = [];
        for (let i = stored; i < chunks.length; i++) entries.push([chunkKey(i), chunks[i]]);
        entries.push([PROGRESS_KEY, progress]);
        if (isolation) entries.push([ISOLATION_KEY, isolation]);
        await this.store.write(entries);
    }

    /** Clears what is held for a sync not released: its chunks, progress and isolation. */
    protected async clearHeld(chunks: number): Promise<void> {
        this.partial = null;
        const entries: [string, unknown][] = [
            [PROGRESS_KEY, null],
            [ISOLATION_KEY, null],
        ];
        for (let i = 0; i < chunks; i++) entries.push([chunkKey(i), undefined]);
        await this.store.write(entries);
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
    protected async releaseSync(input: SyncInput, digest: string, output: SyncOutput, window: readonly string[], feed: FeedState): Promise<Result<SyncOutput>> {
        const stored: StoredSync = { since: input.since, nextBatch: input.nextBatch, digest, output };
        const entries: [string, unknown][] = [
            [POSITION_KEY, { expected: input.nextBatch } satisfies StoredPosition],
            [LAST_SYNC_KEY, stored],
            [DEDUPE_KEY, window],
            [PROGRESS_KEY, null],
            [ISOLATION_KEY, null],
        ];
        for (let i = 0; i < feed.chunks.length; i++) entries.push([chunkKey(i), undefined]);
        try {
            await this.store.write(entries);
        } catch (e) {
            ignoreUnlessEnded(e);
            // Kept for the same sync fed again; another (an initial one) carries what was fed instead (in this
            // instance: a stop before the next feed, or the bound on what is held, can still lose it, counted or not).
            this.unsaved = { sync: stored, entries };
            this.partial = feed;
            this.failedSince = { since: input.since };
            return err(this.failure(e));
        }
        this.unsaved = null;
        return ok(output);
    }

    /** What the machine handed back for one slice, added to the sync's part. */
    protected async collect(part: SyncPart, processed: readonly CoreToDevice[], afterStop: boolean): Promise<SyncPart> {
        const next: SyncPart = { ...part, candidates: [...part.candidates], roomKeys: [...part.roomKeys], details: [...part.details], verificationRequests: [...part.verificationRequests], flows: [...part.flows] };
        for (const p of processed) {
            if (p.kind === "undecryptable" || p.kind === "invalid") {
                // Fed again after a stop: the machine may have taken it the first time (an Olm message decrypts once).
                if (afterStop) next.possiblyProcessed += 1;
                else next.undecryptable += 1;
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
                id: await this.bound(toDeviceId(p.kind === "decrypted" ? "d" : "p", sender, senderDevice, type, content)),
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
        let requests: FlushReport = { sent: 0, failed: 0, failedKinds: [], refusedRoomEvents: 0 };
        try {
            requests = await this.flush(core);
            await this.serveClaims(core);
            await this.refeedVerificationRequests(core, part.verificationRequests);
            await this.pollVerifications(core);
            await this.checkIdentities(core);
            await this.checkHealth(core);
            await this.checkOwnIdentity(core);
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
                possiblyProcessedToDevice: part.possiblyProcessed,
                droppedToDevice: {
                    tooLarge: dropped.tooLarge,
                    malformed: dropped.malformed,
                    refused: part.refused,
                    trapped: part.trapped,
                    details: [...dropped.details, ...part.details].slice(0, MAX_DROP_DETAILS),
                },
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
        return this.run(true, async (core) => {
            this.writable();
            return ok(await this.flush(core));
        });
    }

    /** One drain at a time; a call during a drain runs once more after it (coalesced). */
    protected flush(core: CryptoCore): Promise<FlushReport> {
        // The drain of the open `core` belongs to, never another's (the coalesced run below is the current open's).
        try {
            this.current(this.tokenOf(core));
        } catch (e) {
            return Promise.reject(e);
        }
        if (!this.flushRun) {
            const run = this.flushNow(core).finally(() => {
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
                    // Checked again by flush(): queued in an open that has ended, it stops there.
                    return this.flush(core);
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
    protected async flushNow(core: CryptoCore): Promise<FlushReport> {
        if (this.mode !== "full") return { sent: 0, failed: 0, failedKinds: [], refusedRoomEvents: 0 };
        let sent = 0;
        let failed = 0;
        let refusedRoomEvents = 0;
        const failedKinds = new Set<string>();
        const attempted = new Set<string>();
        for (let pass = 0; pass < this.limits.flushPasses; pass++) {
            const todo = this.drainList(await core.outgoingRequests());
            let progressed = false;
            for (const [key, r] of todo) {
                if (attempted.has(key) || this.inFlight.has(key)) continue;
                if (r.kind === "keys-upload" && !this.mayStartUpload()) continue;
                if (r.kind === "signature-upload" && this.heldIdentity === "unaccepted") {
                    // A signature made while our identity is not accepted is made with keys the server does not
                    // hold: never sent. Discarded (the machine is told it went, so it does not hand it out again).
                    attempted.add(key);
                    this.retryQueue.delete(key);
                    if (r.id) await core.markRequestAsSent(r.id, r.kind, JSON.stringify({ failures: {} }));
                    this.discardedSignatures += 1;
                    continue;
                }
                attempted.add(key);
                const res = await this.sendAndMark(core, r);
                if (res.ok) {
                    sent += 1;
                    progressed = true;
                } else if (this.refusedRequest(r)) {
                    // Not a failure to deliver: never sent, by rule (reported apart, so a caller retrying failures does not chase it).
                    refusedRoomEvents += 1;
                } else {
                    failed += 1;
                    failedKinds.add(r.kind);
                }
            }
            if (!progressed) break;
        }
        return { sent, failed, failedKinds: [...failedKinds], refusedRoomEvents };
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
    protected async sendAndMark(core: CryptoCore, r: OutgoingRequest): Promise<TransportResponse> {
        // The open `core` belongs to: nothing is sent or marked for an open that has ended. Every caller today
        // reaches this only after a wait bound to its open, so this check is a second one: it is here so that a
        // new caller cannot send for an ended open by forgetting its own.
        const token = this.tokenOf(core);
        this.current(token);
        const refused = this.refusedRequest(r);
        if (refused) {
            // Counted by id: the machine hands the same request out again on every drain (it is never marked sent).
            this.refusedRoomRequests.add(r.id ?? `(untracked ${this.refusedRoomRequests.size})`);
            return { ok: false, retryable: false, message: refused };
        }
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
                res = await this.transportSend(r, token);
            } catch (e) {
                if (e instanceof SessionEnded) throw e;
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
            // The answer of an open that has ended leaves the next open's request state alone.
            if (this.session === token) {
                if (r.id) this.inFlight.delete(r.id);
                if (r.kind === "keys-upload") this.uploadInFlight = false;
            }
            if (r.kind === "keys-upload") uploadDone();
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
    protected async sendRequired(core: CryptoCore, r: OutgoingRequest): Promise<void> {
        const res = await this.sendAndMark(core, r);
        if (!res.ok) throw new TransportFailure("failed", res.retryable, r.kind);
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
            await this.sendRequired(core, claim);
        }
        throw new ClaimsUnsettled();
    }

    /** Before serving requests (the machine's own queue of devices to claim, for secrets and unwedging). */
    protected async serveClaims(core: CryptoCore): Promise<void> {
        await this.claimLoop(core, []);
        await this.flush(core);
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

    protected isRefusedUser(userId: string): boolean {
        if (this.options.refuseUsers?.(userId)) return true;
        if (this.openRefusedUsers.has(userId) || this.dynamicRefusedUsers.has(userId)) return true;
        if (this.openRefusePattern !== null) {
            const colon = userId.indexOf(":");
            const localpart = colon > 1 ? userId.slice(1, colon) : "";
            if (this.openRefusePattern.test(localpart)) return true;
        }
        return false;
    }

    /** Refuses any recipient list containing a disallowed user before any query, claim, or share. Never includes user ids in the message. */
    protected checkRefusedUsers(users: readonly string[]): CryptoError | null {
        for (const u of users) {
            if (this.isRefusedUser(u)) return { code: "recipient-refused", message: "one or more recipients are refused" };
        }
        return null;
    }

    async setRefusedUsers(userIds: readonly string[]): Promise<Result<null>> {
        return this.run(true, async () => {
            this.dynamicRefusedUsers = new Set(v.users(userIds, "userIds"));
            return ok(null);
        });
    }

    async discardRoomKey(roomId: string): Promise<Result<null>> {
        return this.run(true, (core) => {
            this.writable();
            const room = v.roomId(roomId);
            return this.inRoom(room, async () => {
                await core.discardRoomKey(room);
                return ok(null);
            });
        });
    }

    async prepareRoom(roomId: string, members: readonly string[]): Promise<Result<PrepareOutcome>> {
        return this.run(true, (core) => {
            this.writable();
            const room = v.roomId(roomId);
            const users = v.users(members);
            const refused = this.checkRefusedUsers(users);
            if (refused) return Promise.resolve(err(refused));
            return this.inRoom(room, () => this.prepare(core, room, users));
        });
    }

    /** One share or encryption at a time per room: two at once would each share a session and race the claims. */
    protected inRoom<T>(room: string, fn: () => Promise<T>): Promise<T> {
        const before = this.roomQueues.get(room) ?? Promise.resolve();
        const run = this.afterQueue(before, fn);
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
        const refused = this.checkRefusedUsers(members);
        if (refused) return err(refused);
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
            for (const r of requests) await this.sendRequired(core, r);
            return ok({ claimRounds, sharedWith: requests.length });
        } catch (e) {
            if (e instanceof TransportFailure) return err({ code: "transport-failed", message: e.message, retryable: e.retryable, request: e.request });
            if (e instanceof ClaimsUnsettled) return err({ code: "claims-did-not-settle", message: e.message });
            throw e;
        }
    }

    /** The members tracked, and their key queries sent and answered, before any claim. */
    protected async queryMembers(core: CryptoCore, members: readonly string[]): Promise<CryptoError | null> {
        await core.updateTrackedUsers(members);
        const flushed = await this.flush(core);
        if (flushed.failedKinds.includes("keys-query")) {
            return { code: "transport-failed", message: "the members' key query could not be sent", retryable: true, request: "keys-query" };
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
            const refused = this.checkRefusedUsers(members);
            if (refused) return err(refused);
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
            const res = await this.sendAndMark(core, query);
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
        // An identity made here that the server has not been seen to hold: never reported as verified.
        if (id.own) return { kind: "own", userId: user, masterKey: id.masterKey, verified: id.verified && this.heldIdentity !== "unaccepted" };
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
        // The machine holds an identity it made as ours and verified; until the server is seen to hold it, it
        // is reported as not verified, and the status asks for the bootstrap that uploads it.
        const unaccepted = this.heldIdentity === "unaccepted";
        const ownIdentityVerified = Boolean(own?.verified) && !unaccepted;
        const thisDeviceSigned = Boolean(device?.signedByOwner);
        let status: CrossSigningState["status"];
        if (!own || unaccepted) status = "needs-bootstrap";
        else if (!ownIdentityVerified) status = "verify-this-device";
        else if (!allKeys) status = "waiting-for-secrets";
        else if (!thisDeviceSigned) status = "needs-bootstrap";
        else status = "ready";
        return {
            status,
            heldIdentity: this.heldIdentity,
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
        return this.run(true, (core) => this.inIdentityTurn(() => this.setUpIdentity(core)));
    }

    /**
     * Makes our identity, or uploads the one this device made before (the
     * same keys, never a second identity): the device keys first, then the
     * identity, then this device's signature. An identity on the server
     * this device holds no keys of is refused (verify from another device
     * instead): the machine is given the server's answer, so it lets go of
     * an identity it made here that the server does not hold.
     */
    private async setUpIdentity(core: CryptoCore): Promise<Result<CrossSigningState>> {
        this.writable();
        try {
            // What the server holds now, not what we last heard.
            await this.sendRequired(core, await core.queryKeysForUsers([core.userId]));
            const cs = await core.crossSigningStatus();
            const current = await core.identity(core.userId);
            if (current && !cs.hasMaster) {
                await this.checkOwnIdentityNow(core);
                return err({ code: "identity-exists", message: "the identity on the server is not one this device holds the keys of: verify this device from another one" });
            }
            await this.flush(core);
            const b = await core.bootstrapCrossSigning();
            const master = masterOfUpload(b.signingKeys.body);
            const record = (await this.store.get(OWN_IDENTITY_KEY)) as OwnIdentityRecord | null | undefined;
            let accepted = master !== null && record?.master === master && record.accepted;
            // Recorded as not accepted before anything is sent: a failure, or a stop, leaves the gate shut.
            if (master !== null && !accepted) await this.keepOwnIdentity({ master, accepted: false });
            if (b.keysUpload) await this.sendUploadWaiting(core, b.keysUpload);
            if (master !== null && !accepted) {
                // The server read immediately before the upload, never an upload blind (a failed read answers
                // transport-failed, keys-query). Exactly these keys: an upload that went through with its answer
                // lost; nothing is sent again. Another identity: never uploaded over; the machine is moved to it.
                const server = await this.serverMaster(core);
                if (server !== null) {
                    await this.settleWithServer(core, master, server);
                    if (server !== master) {
                        return err({ code: "identity-exists", message: "the identity on the server is not one this device holds the keys of: verify this device from another one" });
                    }
                    accepted = true;
                }
            }
            if (!accepted) await this.sendSigningKeys(core, b.signingKeys);
            // The server holds this identity: the device may act on it (its own signature goes out next).
            if (master !== null) await this.keepOwnIdentity({ master, accepted: true });
            await this.sendRequired(core, b.signatures);
            await this.sendRequired(core, await core.queryKeysForUsers([core.userId]));
            await this.flush(core);
        } catch (e) {
            if (e instanceof TransportFailure) return err({ code: "transport-failed", message: e.message, retryable: e.retryable, request: e.request });
            throw e;
        }
        const state = await this.crossSigningNow(core);
        this.crossSigningSnapshot = JSON.stringify(state);
        return ok(state);
    }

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
    protected checkOwnIdentity(core: CryptoCore): Promise<void> {
        return this.inIdentityTurn(() => this.checkOwnIdentityNow(core));
    }

    private async checkOwnIdentityNow(core: CryptoCore): Promise<void> {
        if (this.mode !== "full") return;
        const record = (await this.store.get(OWN_IDENTITY_KEY)) as OwnIdentityRecord | null | undefined;
        const cs = await core.crossSigningStatus();
        if (!cs.hasMaster) {
            if (record) await this.keepOwnIdentity(null);
            else this.heldIdentity = "none";
            return;
        }
        // Cheap first: the machine's own identity names the master key it holds.
        const own = await core.identity(core.userId);
        if (record?.accepted && own?.masterKey === record.master) {
            this.heldIdentity = "accepted";
            return;
        }
        const held = await this.heldMaster(core);
        if (held === null) {
            if (record) await this.keepOwnIdentity(null);
            else this.heldIdentity = "none";
            return;
        }
        if (record?.accepted && record.master === held) {
            this.heldIdentity = "accepted";
            return;
        }
        let server: string | null;
        try {
            server = await this.serverMaster(core);
        } catch (e) {
            if (!(e instanceof TransportFailure)) throw e;
            // Not read: what the record says stands; keys it does not name are not accepted.
            this.heldIdentity = record?.master === held && record.accepted ? "accepted" : "unaccepted";
            if (record?.master !== held) await this.keepOwnIdentity({ master: held, accepted: false });
            return;
        }
        if (server !== null) await this.settleWithServer(core, held, server);
        else await this.keepOwnIdentity({ master: held, accepted: false });
    }

    /**
     * The one place that decides, from the server's master key (not null),
     * what the keys held are: the same key is accepted; another identity
     * (another of our devices set one up first) is never uploaded over: the
     * machine is given our own keys so it lets go of the one it made, and
     * that is checked (still held: not accepted, the gate stays shut).
     */
    private async settleWithServer(core: CryptoCore, held: string, server: string): Promise<void> {
        if (server === held) {
            await this.keepOwnIdentity({ master: held, accepted: true });
            return;
        }
        await this.sendRequired(core, await core.queryKeysForUsers([core.userId]));
        await this.flush(core);
        if ((await this.heldMaster(core)) === null) await this.keepOwnIdentity(null);
        else await this.keepOwnIdentity({ master: held, accepted: false });
    }

    /**
     * At open, before any request is flushed or any call admitted: the
     * gate's state from the stored record, shut by default (keys held that
     * no record says were accepted are not accepted). The check follows.
     */
    protected async restoreOwnIdentity(core: CryptoCore): Promise<void> {
        const record = (await this.store.get(OWN_IDENTITY_KEY)) as OwnIdentityRecord | null | undefined;
        const held = await this.heldMaster(core);
        this.heldIdentity = held === null ? "none" : record?.accepted && record.master === held ? "accepted" : "unaccepted";
    }

    /**
     * Our master key on the server now, read from an own-keys query whose
     * answer is NOT given to the machine (untrusted input: one that is not
     * a JSON object is a transport failure, and nothing is decided on it).
     */
    protected async serverMaster(core: CryptoCore): Promise<string | null> {
        const query = await core.queryKeysForUsers([core.userId]);
        let res: TransportResponse;
        try {
            res = await this.transportSend(query, this.tokenOf(core));
        } catch (e) {
            if (e instanceof SessionEnded) throw e;
            res = { ok: false, retryable: true, message: e instanceof Error ? e.message : String(e) };
        }
        if (!res.ok) throw new TransportFailure("failed", res.retryable, "keys-query");
        if (!this.isAnswer(res.body)) throw new TransportFailure("not-an-answer", true, "keys-query");
        const master = (JSON.parse(res.body) as { master_keys?: Record<string, unknown> }).master_keys?.[core.userId];
        // Anything but an object whose first key is a string reads as no identity (masterOfUpload).
        return masterOfUpload(JSON.stringify({ master_key: master }));
    }

    /**
     * The master key whose private part the machine holds, or null. Read
     * from a bootstrap, which reuses the keys held and makes none when all
     * three are held (it is only called then); its requests are not sent.
     */
    protected async heldMaster(core: CryptoCore): Promise<string | null> {
        const cs = await core.crossSigningStatus();
        if (!cs.hasMaster || !cs.hasSelfSigning || !cs.hasUserSigning) return null;
        return masterOfUpload((await core.bootstrapCrossSigning()).signingKeys.body);
    }

    /** The identity's keys. */
    private async sendSigningKeys(core: CryptoCore, upload: OutgoingRequest): Promise<void> {
        let res: TransportResponse;
        try {
            res = await this.transportSend(upload, this.tokenOf(core));
        } catch (e) {
            if (e instanceof SessionEnded) throw e;
            res = { ok: false, retryable: true, message: e instanceof Error ? e.message : String(e) };
        }
        if (!res.ok) throw new TransportFailure("failed", res.retryable, "signing-keys-upload");
        // The same check as every other answer: only a JSON object is one.
        if (!this.isAnswer(res.body)) throw new TransportFailure("not-an-answer", true, "signing-keys-upload");
    }

    /** A key upload an operation needs: waits for one in flight to get its answer instead of sending a second. */
    protected async sendUploadWaiting(core: CryptoCore, r: OutgoingRequest): Promise<void> {
        const token = this.tokenOf(core);
        while (this.uploadInFlight) {
            await this.uploadSettled;
            // Its open ended while it waited: it stops here rather than wait on the next open's uploads
            // (sendAndMark refuses it too, so this only stops the wait early).
            this.current(token);
        }
        await this.sendRequired(core, r);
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
                if (!(cs.hasMaster && cs.hasSelfSigning && cs.hasUserSigning) && (await core.requestMissingSecrets())) await this.flush(core);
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
                await this.flush(core);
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
                for (const r of await step(core, before.otherUserId, flow)) await this.sendRequired(core, r);
                await this.flush(core);
            } catch (e) {
                if (e instanceof TransportFailure) return err({ code: "transport-failed", message: e.message, retryable: e.retryable, request: e.request });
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
                await this.flush(core);
                if (!(await core.devices(user)).some((d) => d.deviceId === device)) {
                    throw new v.InvalidArgument("deviceId", "is not a known device of this user");
                }
            }
            const { flowId, request } = await core.requestVerification(user, device ?? "");
            this.flows.set(flowId, user);
            try {
                await this.sendRequired(core, request);
            } catch (e) {
                if (e instanceof TransportFailure) return err({ code: "transport-failed", message: e.message, retryable: e.retryable, request: e.request });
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
        return this.run(true, async (core) => ok(await this.prekeyHealthNow(core)));
    }

    protected async prekeyHealthNow(core: CryptoCore): Promise<PrekeyHealthReport> {
        const h = await core.prekeyHealth();
        const problems: PrekeyProblem[] = [];
        if (h.needsRetirement) problems.push("needs-retirement");
        if (h.waitingReports >= this.limits.uploadStuckReports) problems.push("upload-stuck");
        if (h.rotationHeldBack) problems.push("rotation-held-back");
        if (h.lastError) problems.push("upkeep-error");
        return { ...h, problems };
    }

    /** After every sync: problems surfaced as an event; a needed retirement done (the only automatic one). */
    protected async checkHealth(core: CryptoCore): Promise<void> {
        const report = await this.prekeyHealthNow(core);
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
            if (!this.retirementAllowed(await this.prekeyHealthNow(core), restore)) {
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
        if ((await core.prekeyHealth()).waitingForUpload) await this.flush(core);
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
        await this.flush(core);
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

/**
 * A request the transport could not deliver. Its message is fixed by the
 * request's kind: the transport's own text (an exception's message can
 * carry a URL with a token) never reaches the client.
 */
class TransportFailure extends Error {
    readonly retryable: boolean;
    readonly request: RequestKind | null;
    constructor(why: "failed" | "not-an-answer", retryable: boolean, request: RequestKind | null) {
        super(why === "failed" ? `the transport could not deliver the ${request ?? "operation's"} request` : `the server's answer to the ${request ?? "operation's"} request is not a JSON object`);
        this.retryable = retryable;
        this.request = request;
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
    const details: DropDetail[] = [];
    const drop = (e: unknown, reason: DropReason) => {
        if (reason === "too-large") tooLarge += 1;
        else malformed += 1;
        if (details.length < MAX_DROP_DETAILS) details.push(dropDetail(e, reason));
    };
    const toDevice: ToDeviceEventJson[] = [];
    for (const e of sync.toDevice as unknown[]) {
        if (!v.isPlainObject(e) || typeof e.sender !== "string" || typeof e.type !== "string" || !v.isPlainObject(e.content)) {
            drop(e, "malformed");
            continue;
        }
        try {
            v.jsonObject(e, "toDevice[]", maxEventBytes);
        } catch (x) {
            drop(e, x instanceof v.InvalidArgument && /longer than/.test(x.message) ? "too-large" : "malformed");
            continue;
        }
        // A lone surrogate is not Unicode: the machine cannot take it as UTF-8, and it would vanish uncounted.
        if (!v.wellFormedDeep(e)) {
            drop(e, "lone-surrogate");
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
        dropped: { tooLarge, malformed, details },
    };
}

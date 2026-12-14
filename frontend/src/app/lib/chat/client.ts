// The chat client without UI: the sync loop, the room state, the decrypt
// pipeline and the send path, over the transport (matrix/) and the crypto
// port. Framework-free; runs in the dedicated worker beside the port (design
// B). One loop per client object, and one client object per session.
//
// The rules it keeps (README.md has the full table):
// - Every sync goes to `receiveSync` first. The client's own position
//   advances only after `receiveSync` answered ok AND the sync's room data is
//   stored, in one transaction with the position.
// - It never adopts the driver's `expectedSince`: the way out of every sync
//   state is an initial sync.
// - Decrypted content is held in memory only (`#states`), never in the
//   store or a log; it is decrypted again on the next start (design H7).
// - Nothing is sent but what `encryptRoomEvent` returned, through
//   `sendEncrypted` (which takes `m.room.encrypted` only).
// - No join, no mention, no media, presence or typing call exists here.

import type { ChatCryptoPort, CryptoError, CryptoErrorCode, DecryptOutcome, SyncInput, SyncOutput } from "./cryptoPortTypes";
import { isValidEmbedReplyRef } from "./embeds/replyLabel";
import { classify, classifySender, decryptErrorAction, failClosed, filterAgentRecipients, isAgentUser, outcomeState, shieldFor, type SenderClassifier } from "./eventKinds";
import { isCryptoStop, sendErrorAction, sendTransportAction, syncErrorAction, transportAction, type SyncErrorAction } from "./decisions";
import * as api from "./matrix/api";
import { own, sleep, systemClock, type Clock, type JsonObject } from "./matrix/http";
import type { Failure } from "./matrix/result";
import type { MatrixSession } from "./matrix/session";
import { isCount, isEventType, isUserId } from "./matrix/validate";
import type {
    BackoffReason,
    ChatEvent,
    ChatListener,
    ChatLogger,
    EmbedReplyRef,
    EventState,
    MemberState,
    RoomSummary,
    SendFailure,
    SessionSignal,
    StopReason,
    SyncStatus,
    TimelineEntry,
    TimelineView,
} from "./model";
import { encryptionContent, isConfirmedAgentOwner, isObject, LIMITS, readPage, recipients, reduceSync, roomAgentState, type Reduced, type RoomRecord, type StoredEvent, type StoredMember } from "./roomState";
import { emptyMeta, type ClientStore, type Meta, type OutboxRecord } from "./store";

export interface ChatClientOptions {
    readonly session: MatrixSession;
    readonly crypto: ChatCryptoPort;
    readonly store: ClientStore;
    readonly clock?: Clock;
    /** A number in [0, 1): the backoff's jitter. */
    readonly random?: () => number;
    readonly log?: ChatLogger;
    /** S6's seam: human or agent per sender device. A null/empty device is never human, and known agents stay agents (enforced). */
    readonly classifySender?: SenderClassifier;
    /** S6's seam: custom recipient filter, composed with always-on agent exclusion. */
    readonly filterRecipients?: (roomId: string, members: readonly string[]) => readonly string[];
    /** This app's own origin (`window.location.origin` / `FRONTEND_URL`), for `own-origin-url` embed checks. */
    readonly ownOrigin?: string | null;
    readonly tuning?: Partial<Tuning>;
}

export interface Tuning {
    /** The long poll, ms. */
    readonly pollTimeoutMs: number;
    readonly backoffBaseMs: number;
    readonly backoffMaxMs: number;
    /** Network-class failures in a row before the status says the server cannot be reached. */
    readonly cannotReachAfter: number;
    /** Automatic retries of a send before it is marked failed (the person can retry). */
    readonly sendRetries: number;
    /** Events per `/messages` page. */
    readonly pageLimit: number;
    /** Older events kept in memory per room, beyond the stored window. */
    readonly olderMax: number;
    /**
     * The least wait after a sync that made no progress (answered at once
     * with nothing in it, whatever its `next_batch`): such a server would
     * otherwise be asked again without pause. Doubles while it repeats, up
     * to `pollTimeoutMs`.
     */
    readonly idleMinMs: number;
    /**
     * Rounds for one message while its recipients keep changing under it (a
     * sync applying a leave or a join meanwhile): at most this many
     * `prepareRoom` calls (a ciphertext discarded after encrypting counts
     * through the share that follows), and at most this many member-list
     * requests. The budget is per `#sendOne` call: it starts again with a
     * retry after a retryable failure and with `retrySend`. Past either, the
     * message fails with `recipients-changing` (retryable); a ciphertext made
     * for a list already known to be stale is not stored or sent. (On a server
     * that refuses `at` on `/members`, a list is trusted only when no sync was
     * applied while it was out, and a sync from ANY room counts: an active
     * account can reach `recipients-changing` with nobody joining or leaving.)
     */
    readonly recipientRounds: number;
}

const DEFAULT_TUNING: Tuning = {
    pollTimeoutMs: 30_000,
    backoffBaseMs: 1_000,
    backoffMaxMs: 60_000,
    cannotReachAfter: 5,
    sendRetries: 5,
    pageLimit: 20,
    olderMax: 1_000,
    idleMinMs: 1_000,
    recipientRounds: 3,
};

/**
 * A sync whose answer came back in less than this fraction of the long-poll
 * timeout with nothing in it made no progress, whatever its `next_batch`. An
 * idle poll that ran its timeout (Synapse answers it with the same
 * `next_batch`) is normal: the next request goes at once.
 */
export const NO_PROGRESS_FRACTION = 0.5;

/** Whether two recipient lists name the same users. */
function sameMembers(a: readonly string[], b: readonly string[]): boolean {
    const set = new Set(a);
    return a.length === b.length && set.size === new Set(b).size && b.every((u) => set.has(u));
}

/** The smaller timeline limit after an oversized sync (the transport README's remedy), tried once. */
export const SHRUNK_FILTER_LIMIT = 5;
/** The longest text sent, in UTF-8 bytes: its ciphertext must fit the event content bound. */
export const MAX_TEXT_BYTES = 30_000;
/** `module-stopped` on the same sync this often: "syncing is held up" (README, "A hang only the page timeout catches"). */
const HELD_UP_AFTER = 3;
const TOKEN_REJECTED_LIMIT = 3;

/**
 * The sync filter (design A.6): presence off, `m.direct` only, a bounded
 * timeline with lazy-loaded members, private receipts only (no typing:
 * design H6), the fully-read marker. Event fields are not trimmed: the
 * crypto needs whole events.
 */
export function buildFilter(limit: number): JsonObject {
    return {
        presence: { not_types: ["*"] },
        account_data: { types: ["m.direct"] },
        room: {
            timeline: { limit, lazy_load_members: true },
            state: { lazy_load_members: true },
            ephemeral: { types: ["m.receipt"] },
            account_data: { types: ["m.fully_read"] },
        },
    };
}

/**
 * The crypto half of a sync response, for `receiveSync`, read defensively:
 * the to-device events go as received (the driver checks each); the
 * device lists keep well-formed user ids, deduplicated and bounded at the
 * port's 10,000; the key counts keep well-formed entries. `extraChanged`
 * lists users whose keys must be queried again (after a start over).
 */
export function syncInputOf(since: string | null, nextBatch: string, response: JsonObject, extraChanged: readonly string[]): SyncInput {
    const toDevice = isObject(own(response, "to_device")) ? own(own(response, "to_device") as JsonObject, "events") : undefined;
    const lists = isObject(own(response, "device_lists")) ? (own(response, "device_lists") as JsonObject) : {};
    const users = (value: unknown, extra: readonly string[]) =>
        [...new Set([...(Array.isArray(value) ? value.filter(isUserId) : []), ...extra])].slice(0, LIMITS.members);
    const countsRaw = own(response, "device_one_time_keys_count");
    let counts: Record<string, number> | null = null;
    if (isObject(countsRaw)) {
        counts = {};
        for (const k of Object.keys(countsRaw).slice(0, 64)) {
            const n = own(countsRaw, k);
            if (isEventType(k) && isCount(n, Number.MAX_SAFE_INTEGER)) counts[k] = n;
        }
    }
    const fallback = own(response, "device_unused_fallback_key_types");
    return {
        since,
        nextBatch,
        toDevice: (Array.isArray(toDevice) ? toDevice : []) as SyncInput["toDevice"],
        deviceLists: { changed: users(own(lists, "changed"), extraChanged), left: users(own(lists, "left"), []) },
        oneTimeKeyCounts: counts,
        unusedFallbackKeyTypes: Array.isArray(fallback) ? fallback.filter(isEventType).slice(0, 64) : null,
    };
}

/** A message on its way out. `text` is in memory only; `content` is ciphertext. */
interface Outgoing {
    readonly key: string;
    readonly roomId: string;
    readonly txnId: string;
    readonly seq: number;
    text: string | null;
    content: JsonObject | null;
    state: EventState;
    attempts: number;
    eventId: string | null;
    /** The server's copy came back in a sync: drop it from view, and once its request settles, from the queue. */
    echoed: boolean;
    /** The room's encryption was fed again once for this message. */
    refed: boolean;
    /** Its ciphertext is in the client store's outbox (it survives a reload). */
    stored: boolean;
    /** The recipients its ciphertext (`content`) was made for; null when unknown (restored from the outbox). */
    recipients: string[] | null;
    /** Optional reply target and pinned artifact version. */
    readonly replyTo?: EmbedReplyRef;
}

/** One message's budget of rounds while its recipients keep changing (`Tuning.recipientRounds`). */
interface Rounds {
    /** Key shares (`prepareRoom`), including those after a ciphertext was discarded. */
    shares: number;
    /** Member-list fetches, including those asked again after a gap or an overlapped answer. */
    fetches: number;
}

export interface SendTextOptions {
    readonly replyTo?: EmbedReplyRef;
}

export type SendRefusal = "not-running" | "unknown-room" | "not-joined" | "room-not-encrypted" | "room-encryption-pending" | "room-unsupported" | "empty" | "too-long" | "invalid-text" | "invalid-reply" | "storage-full";

/** `cancelled`: a `stop()` came while the start waited for the previous run or read the store; nothing runs. */
export type StartResult = { readonly ok: true } | { readonly ok: false; readonly code: "already-running" | "not-signed-in" | "client-store" | "cancelled" };

const IDLE: SyncStatus = {
    phase: "idle",
    backoff: null,
    cannotReach: false,
    stopReason: null,
    contentMayBeLost: false,
    heldUp: false,
    verificationMayNeedRestart: false,
    roomsNotShown: 0,
    invitesNotShown: 0,
    unsentAtRisk: 0,
};

type Step = "continue" | "stop";

export class ChatClient {
    readonly #session: MatrixSession;
    readonly #crypto: ChatCryptoPort;
    readonly #store: ClientStore;
    readonly #clock: Clock;
    readonly #random: () => number;
    readonly #log: ChatLogger;
    readonly #classify: SenderClassifier;
    readonly #filterRecipients: (roomId: string, members: readonly string[]) => readonly string[];
    readonly #ownOrigin: string | null;
    readonly #t: Tuning;
    readonly #listeners = new Set<ChatListener>();

    // Committed state: what the store holds.
    #rooms = new Map<string, RoomRecord>();
    #direct = new Map<string, string>();
    #meta: Meta = emptyMeta();
    #ownUserId = "";

    // Memory only (design H7): what decryption gave, per event id; older pages.
    readonly #states = new Map<string, EventState>();
    readonly #older = new Map<string, { events: StoredEvent[]; token: string | null }>();
    /** `sessionId|messageIndex` → the event that showed that message first (to resolve replays). */
    readonly #firstCopy = new Map<string, string>();
    /** A per-room counter bumped when a window is replaced: a page loaded across it is dropped. */
    readonly #roomEpoch = new Map<string, number>();

    // The send queues, per room, in the order typed. Survive stop/start.
    readonly #queues = new Map<string, Outgoing[]>();
    readonly #pumping = new Set<string>();
    /** Sent and acknowledged, waiting for the server's copy in a sync (shown as "sent"). */
    readonly #sent = new Map<string, Outgoing[]>();
    #seq = 0;

    // The loop.
    #running = false;
    #gen = 0;
    #abort = new AbortController();
    #loop: Promise<void> = Promise.resolve();
    readonly #work = new Set<Promise<unknown>>();
    #status: SyncStatus = IDLE;
    #focus: string | null = null;
    #decrypting = false;
    #decryptAgain = false;
    #starting = false;
    /** Syncs in a row that made no progress (the same position back). */
    #idle = 0;
    /** The last one-time key counts and unused fallback key types the server reported (serialised), null until seen this run. */
    #keyCounts: string | null = null;
    #fallbackTypes: string | null = null;
    /** Rooms and invites the server named that are not kept (at the bounds), since the last initial sync. */
    readonly #notShown = { rooms: new Set<string>(), invites: new Set<string>() };
    /**
     * Each room's members for recipients: fetched once per run (`/members`),
     * then kept current from the membership changes of every sync. Dropped
     * when the room's timeline had a gap or the room was replaced (an
     * initial sync), so a change that the gap hid is never missed.
     */
    readonly #recipientCache = new Map<string, Record<string, StoredMember>>();
    /** Changes seen while a room's `/members` is in flight (null: a gap: fetch again). */
    readonly #membersFetching = new Map<string, Array<Readonly<Record<string, StoredMember>>> | null>();
    /** `/members` with `at` (the applied sync token) until the server refuses it, for the run. */
    #membersAt = true;
    /** Syncs applied this run, and work waiting for the next one. */
    #applied = 0;
    #syncWaiters: Array<() => void> = [];

    // The start-over ladder and its companions.
    #startOver = false;
    #rung = 0;
    #noFilter = false;
    #shrunk = false;
    #lossPending = false;
    #failures = 0;
    #networkFailures = 0;
    #tokenRejected = 0;
    #storageFull = false;
    /** A sync `receiveSync` refused for storage: fed again as it is. */
    #held: { input: SyncInput; response: JsonObject } | null = null;
    /** Module stops on one `since`, across restarts by the session package. */
    #stops: { since: string | null; count: number } = { since: null, count: 0 };

    constructor(options: ChatClientOptions) {
        this.#session = options.session;
        this.#crypto = options.crypto;
        this.#store = options.store;
        this.#clock = options.clock ?? systemClock;
        this.#random = options.random ?? Math.random;
        this.#log = options.log ?? (() => undefined);
        this.#classify = failClosed(options.classifySender ?? classifySender);
        this.#filterRecipients = options.filterRecipients ?? ((_roomId, members) => members);
        this.#ownOrigin = options.ownOrigin ?? null;
        this.#t = { ...DEFAULT_TUNING, ...options.tuning };
    }

    // ------------------------------------------------------------ events out

    /** Subscribes to changes. Returns the unsubscribe function. A listener that throws is ignored. */
    subscribe(listener: ChatListener): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    #emit(event: ChatEvent): void {
        for (const l of [...this.#listeners]) {
            try {
                l(event);
            } catch {
                this.#log({ event: "listener-threw", code: null, count: null });
            }
        }
    }

    #setStatus(patch: Partial<SyncStatus>): void {
        this.#status = { ...this.#status, ...patch };
        this.#emit({ type: "status", status: this.#status });
    }

    status(): SyncStatus {
        return this.#status;
    }

    /** The UI says it showed the content-loss notice. */
    acknowledgeContentLoss(): void {
        this.#setStatus({ contentMayBeLost: false, verificationMayNeedRestart: false });
    }

    /** The room on screen: its events are decrypted first. */
    focusRoom(roomId: string | null): void {
        this.#focus = roomId;
    }

    // ------------------------------------------------------------ lifecycle

    /**
     * Loads the store and starts the loop (it runs until `stop()` or a stop
     * of its own). Refused while running: one loop per client object.
     */
    async start(): Promise<StartResult> {
        if (this.#running || this.#starting) return { ok: false, code: "already-running" };
        const userId = this.#session.userId;
        if (userId === null) return { ok: false, code: "not-signed-in" };
        // The previous loop (stopped by stop() or on its own) may still be in a
        // port call: never two loops, never two syncs at the port at once.
        this.#starting = true;
        const before = this.#gen;
        try {
            await this.#settle();
        } finally {
            this.#starting = false;
        }
        // stop() while waiting: this start ends here.
        if (this.#gen !== before) return { ok: false, code: "cancelled" };
        this.#running = true;
        const gen = ++this.#gen;
        this.#abort = new AbortController();
        this.#ownUserId = userId;
        this.#setStatus({ ...IDLE, phase: "connecting", contentMayBeLost: this.#status.contentMayBeLost, heldUp: this.#stops.count >= HELD_UP_AFTER });
        const loaded = await this.#store.load();
        if (gen !== this.#gen) return { ok: false, code: "cancelled" };
        if (!loaded.ok) {
            this.#halt(gen, { kind: "client-store-unavailable", code: loaded.code }, "client-store");
            return { ok: false, code: "client-store" };
        }
        const snap = loaded.value;
        this.#meta = snap.meta;
        this.#rooms = new Map(snap.rooms.map((r) => [r.roomId, r]));
        this.#direct = new Map(snap.meta.direct);
        this.#states.clear();
        this.#older.clear();
        this.#firstCopy.clear();
        this.#startOver = snap.meta.since === null;
        this.#rung = 0;
        this.#noFilter = false;
        this.#shrunk = false;
        this.#held = null;
        this.#idle = 0;
        this.#keyCounts = null;
        this.#fallbackTypes = null;
        this.#membersAt = true;
        this.#recipientCache.clear();
        this.#notShown.rooms.clear();
        this.#notShown.invites.clear();
        this.#restoreOutbox(snap.outbox);
        this.#emit({ type: "rooms" });
        // A restored outbox goes after the first sync of this run, so that an
        // echo of a message sent before the reload is seen before any resend.
        this.#loop = this.#run(gen);
        this.#spawn(gen, this.#decryptAll(gen));
        return { ok: true };
    }

    /**
     * Stops the loop: aborts the request in flight, and resolves once every
     * step in progress has settled. Nothing is applied after it resolves.
     * Messages not sent stay queued (in memory) for the next `start()`.
     */
    async stop(): Promise<void> {
        if (this.#running || this.#starting) {
            this.#gen += 1;
            this.#running = false;
            this.#abort.abort();
            this.#setStatus({ phase: "stopped", stopReason: "stopped", backoff: null });
            this.#wakeSyncWaiters();
        }
        // Also after a stop the loop made itself: the caller can await the old work.
        await this.#settle();
    }

    /** Sign-out: stops, then deletes this library's store. (The crypto store is the session package's to destroy.) */
    async destroy(): Promise<{ ok: boolean }> {
        await this.stop();
        // Queued text (memory only) goes with the account.
        this.#queues.clear();
        this.#sent.clear();
        this.#states.clear();
        this.#rooms.clear();
        this.#older.clear();
        this.#recipientCache.clear();
        this.#updateUnsent();
        const r = await this.#store.destroy();
        return { ok: r.ok };
    }

    /** Resolves when the loop and every step it started have settled (never rejects). */
    async #settle(): Promise<void> {
        await this.#loop;
        while (this.#work.size > 0) await Promise.allSettled([...this.#work]);
    }

    /** Work `stop()` waits for. The returned promise is the caller's to handle. */
    #track<T>(p: Promise<T>): Promise<T> {
        this.#work.add(p);
        const done = () => void this.#work.delete(p);
        p.then(done, done);
        return p;
    }

    /**
     * Work nobody awaits: tracked like `#track`, and a rejection (a bug: every
     * step returns typed results) stops the loop with a typed signal instead
     * of leaking an unhandled rejection.
     */
    #spawn(gen: number, p: Promise<unknown>): void {
        this.#track(p).catch(() => this.#crashed(gen));
    }

    #crashed(gen: number): void {
        this.#log({ event: "unexpected-exception", code: null, count: null });
        if (gen === this.#gen && this.#running) this.#halt(gen, { kind: "sync-stopped", reason: "internal", code: "exception" }, "internal");
    }

    /** Stops on the loop's own account and tells the session package (or the UI) why: always with a typed signal. */
    #halt(gen: number, signal: SessionSignal, reason: StopReason): void {
        // Every caller has just checked that `gen` is current.
        this.#gen = gen + 1;
        this.#running = false;
        this.#abort.abort();
        this.#wakeSyncWaiters();
        this.#setStatus({ phase: "stopped", stopReason: reason, backoff: null });
        this.#emit({ type: "session", signal });
        this.#log({ event: "stopped", code: reason, count: null });
    }

    /** Resolves every wait for the next applied sync (also on a stop: the waiter re-checks its generation). */
    #wakeSyncWaiters(): void {
        for (const w of this.#syncWaiters.splice(0)) w();
    }

    #nextSync(gen: number): Promise<boolean> {
        return new Promise((resolve) => this.#syncWaiters.push(() => resolve(gen === this.#gen)));
    }

    #haltCrypto(gen: number, code: CryptoErrorCode): void {
        this.#halt(gen, { kind: "crypto-unavailable", code }, "crypto");
    }

    // ------------------------------------------------------------ the loop

    async #run(gen: number): Promise<void> {
        try {
            while (gen === this.#gen && (await this.#once(gen)) === "continue");
        } catch {
            this.#crashed(gen);
        }
    }

    /** One sync: fetch (or the held one), the crypto, the store, then the rest. */
    async #once(gen: number): Promise<Step> {
        const signal = this.#abort.signal;
        let since: string | null;
        let input: SyncInput;
        let response: JsonObject;
        // Whether the answer came back well before the long poll's timeout (a held sync: it did).
        let quick = true;
        if (this.#held !== null) {
            ({ input, response } = this.#held);
            since = input.since;
        } else {
            const meta = this.#meta;
            since = this.#startOver ? null : meta.since;
            let filterId: string | null = null;
            if (!this.#noFilter) {
                filterId = meta.filterId;
                if (filterId === null) {
                    const up = await api.uploadFilter(this.#session, buildFilter(meta.filterLimit), { signal });
                    if (gen !== this.#gen) return "stop";
                    if (!up.ok) return this.#onTransportFailure(gen, up);
                    filterId = up.value.filterId;
                    this.#meta = { ...meta, filterId };
                }
            }
            const asked = this.#clock.now();
            const r = await api.sync(this.#session, { since, filterId, timeoutMs: since === null ? 0 : this.#t.pollTimeoutMs }, { signal });
            quick = this.#clock.now() - asked < this.#t.pollTimeoutMs * NO_PROGRESS_FRACTION;
            if (gen !== this.#gen) return "stop";
            if (!r.ok) return this.#onTransportFailure(gen, r);
            response = r.value.response;
            input = syncInputOf(since, r.value.nextBatch, response, since === null ? this.#encryptedRoomMembers() : []);
        }

        // 1. The crypto half first.
        const fed = await this.#crypto.receiveSync(input);
        if (gen !== this.#gen) return "stop";
        if (!fed.ok) return this.#onSyncError(gen, fed.error, since, input, response);
        this.#held = null;
        const out = fed.value;

        // 2. The room changes, with every m.room.encryption fed to the port.
        const reduced = reduceSync({ rooms: this.#rooms, direct: this.#direct, ownUserId: this.#ownUserId, initial: since === null }, response);
        if (reduced.skippedRooms.length + reduced.skippedInvites.length > 0) this.#log({ event: "rooms-skipped", code: null, count: reduced.skippedRooms.length + reduced.skippedInvites.length });
        const fedEncryption = await this.#feedEncryption(gen, reduced);
        if (fedEncryption === "stop") return "stop";

        // Nothing in it (the token may still be new). Decided from what the server SENT as well as from what
        // the port handed back: the driver keeps much to-device traffic to itself (forwarded room keys,
        // withheld notices, key requests, secrets, verification, held or undecryptable messages), and a
        // sync carrying only that is not idle. So a to-device event in the answer is progress whatever the
        // port made of it, and so is a change in the one-time or fallback key counts (Synapse repeats them
        // on every answer: their mere presence is not progress, only a different value).
        const keysChanged = this.#noteKeyCounts(input);
        const empty =
            since !== null &&
            reduced.changed.size === 0 &&
            reduced.removed.size === 0 &&
            !reduced.directChanged &&
            input.toDevice.length === 0 &&
            out.toDevice.length === 0 &&
            out.roomKeys.length === 0 &&
            input.deviceLists.changed.length === 0 &&
            input.deviceLists.left.length === 0 &&
            !keysChanged;

        // 3. The position and the room data in one transaction; skipped for an empty answer at the same position (nothing to write).
        const meta: Meta = { ...this.#meta, since: out.nextBatch, direct: [...reduced.direct] };
        const put = [...reduced.changed].flatMap((id) => reduced.rooms.get(id) ?? []);
        const committed = empty && out.nextBatch === since ? ({ ok: true } as const) : await this.#store.commit({ meta, put, remove: [...reduced.removed], replaceAll: since === null });
        if (gen !== this.#gen) return "stop";
        if (!committed.ok) {
            // Never an advanced position with missing rooms: start over from an initial sync.
            this.#log({ event: "commit-failed", code: committed.code, count: null });
            this.#startOver = true;
            if (committed.code === "closed" || committed.code === "unavailable" || committed.code === "deleted") {
                this.#halt(gen, { kind: "client-store-unavailable", code: committed.code }, "client-store");
                return "stop";
            }
            if (committed.code === "quota") this.#storageFull = true;
            return this.#backoff(gen, "storage", null, false);
        }
        this.#applyCommitted(meta, reduced, since === null);
        this.#afterSuccess(since);

        if (out.followUpError !== null) {
            this.#log({ event: "sync-follow-up", code: out.followUpError.code, count: null });
            if (isCryptoStop(out.followUpError.code)) {
                this.#haltCrypto(gen, out.followUpError.code);
                return "stop";
            }
        }

        // 4. The port's events, for the UI layer.
        const taken = await this.#crypto.takeEvents();
        if (gen !== this.#gen) return "stop";
        if (!taken.ok) {
            this.#log({ event: "take-events-failed", code: taken.error.code, count: null });
            if (isCryptoStop(taken.error.code)) {
                this.#haltCrypto(gen, taken.error.code);
                return "stop";
            }
        } else if (taken.value.length > 0) {
            this.#emit({ type: "crypto-events", events: taken.value });
        }
        if (out.toDevice.length > 0) this.#emit({ type: "to-device", events: out.toDevice });

        // 5. Retries of what waited for keys; 6. decryption of what is new.
        this.#afterKeys(out);
        await this.#decryptAll(gen);
        if (gen !== this.#gen) return "stop";
        for (const roomId of this.#queues.keys()) this.#pump(roomId, gen);

        // 7. A sync that made no progress (answered early with nothing in it, whatever its token, and no to-device event
        //    sent): never ask again at once.
        if (empty && quick) {
            this.#idle += 1;
            const ms = Math.min(this.#t.pollTimeoutMs, this.#t.idleMinMs * 2 ** Math.min(this.#idle - 1, 20));
            this.#log({ event: "sync-no-progress", code: null, count: this.#idle });
            await sleep(this.#clock, ms, this.#abort.signal);
            if (gen !== this.#gen) return "stop";
        } else {
            this.#idle = 0;
        }
        return "continue";
    }

    /**
     * Records the key counts this answer carried and says whether either one
     * differs from the last answer that carried it. The first sight of a count
     * (a new run) is a baseline, not a change; an answer without the field
     * changes nothing.
     */
    #noteKeyCounts(input: SyncInput): boolean {
        let changed = false;
        if (input.oneTimeKeyCounts !== null) {
            const now = JSON.stringify(Object.entries(input.oneTimeKeyCounts).sort(([a], [b]) => (a < b ? -1 : 1)));
            changed = this.#keyCounts !== null && this.#keyCounts !== now;
            this.#keyCounts = now;
        }
        if (input.unusedFallbackKeyTypes !== null) {
            const now = JSON.stringify([...input.unusedFallbackKeyTypes].sort());
            changed = (this.#fallbackTypes !== null && this.#fallbackTypes !== now) || changed;
            this.#fallbackTypes = now;
        }
        return changed;
    }

    /** The members of every encrypted room this client knows: their keys are queried again after a start over (transport README). */
    #encryptedRoomMembers(): string[] {
        const out = new Set<string>();
        for (const r of this.#rooms.values()) {
            if (r.encryption.status === "none") continue;
            for (const [u, m] of Object.entries(r.members)) if (m.m === "join" || m.m === "invite") out.add(u);
        }
        return [...out];
    }

    /**
     * Feeds every `m.room.encryption` of this sync, and every room still
     * pending from before, to `setRoomEncryption`, and records the answers
     * in the reduced rooms (before they are stored).
     */
    async #feedEncryption(gen: number, reduced: Reduced): Promise<"ok" | "stop"> {
        const feeds: Array<{ roomId: string; content: unknown }> = [...reduced.encryption];
        for (const r of reduced.rooms.values()) {
            if (r.encryption.status === "pending" && r.encryption.content !== null && !feeds.some((f) => f.roomId === r.roomId)) {
                feeds.push({ roomId: r.roomId, content: r.encryption.content });
            }
        }
        for (const { roomId, content } of feeds) {
            const checked = encryptionContent(content);
            // A room left in this same sync is not fed. (`reduced` is this step's own: nothing else changes it.)
            const room = reduced.rooms.get(roomId);
            if (checked === null || room === undefined) continue;
            const r = await this.#crypto.setRoomEncryption(roomId, checked);
            if (gen !== this.#gen) return "stop";
            if (!r.ok) {
                this.#log({ event: "room-encryption-failed", code: r.error.code, count: null });
                if (isCryptoStop(r.error.code)) {
                    this.#haltCrypto(gen, r.error.code);
                    return "stop";
                }
                // Not stored by the port yet: stays pending, fed again at the next sync. Sending waits.
                continue;
            }
            const outcome = r.value;
            const status = room.encryption.status === "unsupported" ? room.encryption : outcome.status === "unsupported" ? { status: "unsupported" as const, algorithm: outcome.algorithm, content: room.encryption.content } : { ...room.encryption, status: "hybrid" as const };
            if (outcome.status === "kept-stored") this.#log({ event: "room-encryption-kept-stored", code: null, count: null });
            reduced.rooms.set(roomId, { ...room, encryption: status });
            reduced.changed.add(roomId);
        }
        return "ok";
    }

    #applyCommitted(meta: Meta, reduced: Reduced, initial: boolean): void {
        const previous = this.#rooms;
        this.#meta = meta;
        this.#rooms = reduced.rooms;
        this.#direct = reduced.direct;
        for (const id of [...reduced.reset, ...reduced.removed]) {
            const kept = new Set((this.#rooms.get(id)?.window ?? []).map((e) => e.eventId));
            for (const e of this.#older.get(id)?.events ?? []) if (!kept.has(e.eventId)) this.#states.delete(e.eventId);
            this.#older.delete(id);
            this.#roomEpoch.set(id, (this.#roomEpoch.get(id) ?? 0) + 1);
            // A gap may hide membership changes: the recipients are fetched again.
            this.#recipientCache.delete(id);
            if (this.#membersFetching.has(id)) this.#membersFetching.set(id, null);
        }
        for (const [id, changes] of reduced.memberChanges) {
            const cached = this.#recipientCache.get(id);
            if (cached !== undefined) Object.assign(cached, changes);
            this.#membersFetching.get(id)?.push(changes);
        }
        this.#noteNotShown(reduced, initial);
        // Decrypted content of events no longer loaded (trimmed, replaced by a gap, the room gone) leaves memory.
        for (const id of [...reduced.changed, ...reduced.removed]) {
            const loaded = new Set([...(this.#rooms.get(id)?.window ?? []), ...(this.#older.get(id)?.events ?? [])].map((e) => e.eventId));
            for (const e of previous.get(id)?.window ?? []) if (!loaded.has(e.eventId)) this.#states.delete(e.eventId);
        }
        // Our own messages whose server copy came back: one entry, not two.
        const txns = new Set<string>();
        const ids = new Set<string>();
        for (const id of reduced.changed) {
            for (const e of this.#rooms.get(id)?.window ?? []) {
                ids.add(e.eventId);
                if (e.txnId !== null) txns.add(e.txnId);
            }
        }
        for (const [roomId, list] of this.#sent) {
            this.#sent.set(roomId, list.filter((m) => !txns.has(m.txnId) && !ids.has(m.eventId as string)));
        }
        for (const queue of this.#queues.values()) {
            for (const m of [...queue]) if (!m.echoed && txns.has(m.txnId)) this.#echoed(m, queue);
        }
        this.#applied += 1;
        this.#wakeSyncWaiters();
        this.#emit({ type: "rooms" });
        for (const id of reduced.changed) this.#emit({ type: "timeline", roomId: id });
    }

    /** Rooms and invites past the bounds: counted (distinct, bounded) until the next initial sync, and shown in the status. */
    #noteNotShown(reduced: Reduced, initial: boolean): void {
        if (initial) {
            this.#notShown.rooms.clear();
            this.#notShown.invites.clear();
        }
        for (const id of reduced.skippedRooms) if (this.#notShown.rooms.size < LIMITS.members) this.#notShown.rooms.add(id);
        for (const id of reduced.skippedInvites) if (this.#notShown.invites.size < LIMITS.members) this.#notShown.invites.add(id);
        // A room the server names again later, kept now, is no longer "not shown".
        for (const id of this.#rooms.keys()) {
            this.#notShown.rooms.delete(id);
            this.#notShown.invites.delete(id);
        }
        const rooms = this.#notShown.rooms.size;
        const invites = this.#notShown.invites.size;
        if (rooms !== this.#status.roomsNotShown || invites !== this.#status.invitesNotShown) this.#setStatus({ roomsNotShown: rooms, invitesNotShown: invites });
    }

    #afterSuccess(since: string | null): void {
        const wasFull = this.#storageFull;
        this.#startOver = false;
        this.#rung = 0;
        this.#failures = 0;
        this.#networkFailures = 0;
        this.#tokenRejected = 0;
        this.#storageFull = false;
        this.#stops = { since: null, count: 0 };
        const loss = this.#lossPending && since === null;
        if (loss) this.#lossPending = false;
        this.#setStatus({ phase: "live", backoff: null, cannotReach: false, heldUp: false, contentMayBeLost: this.#status.contentMayBeLost || loss });
        if (loss) this.#retryDecryption(() => true);
        if (wasFull) this.#retryDecryption((s) => s.s === "storage-full");
    }

    /** Step 5: retry what waited for keys that arrived, or that may have arrived uncounted. */
    #afterKeys(out: SyncOutput): void {
        const lost = out.possiblyProcessedToDevice + out.droppedToDevice.refused + out.droppedToDevice.trapped;
        const dropped = out.droppedToDevice.tooLarge + out.droppedToDevice.malformed + out.droppedToDevice.refused + out.droppedToDevice.trapped;
        if (dropped > 0) this.#log({ event: "to-device-dropped", code: null, count: dropped });
        if (lost > 0) {
            this.#setStatus({ verificationMayNeedRestart: true });
            this.#retryDecryption(() => true);
        }
        if (out.roomKeys.length > 0) {
            const arrived = new Set(out.roomKeys.map((k) => `${k.roomId}|${k.sessionId}`));
            for (const [roomId, room] of this.#rooms) {
                for (const e of [...(this.#older.get(roomId)?.events ?? []), ...room.window]) {
                    if (e.k !== "encrypted" || !arrived.has(`${roomId}|${e.sessionId}`)) continue;
                    // Only what waits for a key: a final verdict (another reason, an error) is not retried.
                    const s = this.#states.get(e.eventId);
                    if (s?.s === "undecryptable" && s.retry === "waiting") this.#states.delete(e.eventId);
                }
            }
        }
        for (const [id, s] of this.#states) {
            if (s.s === "undecryptable" && s.retry === "waiting") this.#states.set(id, { ...s, syncsWaited: s.syncsWaited + 1 });
        }
    }

    /** Marks matching undecryptable or storage-full events for another decryption. */
    #retryDecryption(match: (s: EventState) => boolean): void {
        for (const [id, s] of this.#states) {
            if (((s.s === "undecryptable" && s.retry === "waiting") || s.s === "storage-full") && match(s)) this.#states.delete(id);
        }
    }

    async #onTransportFailure(gen: number, f: Failure): Promise<Step> {
        this.#log({ event: "sync-request-failed", code: f.code, count: null });
        const action = transportAction(f);
        switch (action.a) {
            case "backoff":
                return this.#backoff(gen, action.reason, action.afterMs, action.long);
            case "token-rejected":
                this.#tokenRejected += 1;
                if (this.#tokenRejected >= TOKEN_REJECTED_LIMIT) {
                    this.#halt(gen, { kind: "sign-in-needed", code: "token-rejected" }, "session");
                    return "stop";
                }
                return this.#backoff(gen, "token", null, false);
            case "session":
                this.#halt(gen, action.signal, "session");
                return "stop";
            case "start-over":
                this.#startOver = true;
                this.#rung = Math.max(this.#rung, 1);
                return "continue";
            case "climb":
                this.#rung += 1;
                if (this.#rung > 2) {
                    this.#halt(gen, { kind: "sync-stopped", reason: "sync-refused", code: f.code }, "sync-refused");
                    return "stop";
                }
                this.#startOver = true;
                if (this.#rung === 2) {
                    this.#noFilter = true;
                    this.#log({ event: "filter-suspect", code: null, count: null });
                }
                return "continue";
            case "shrink": {
                if (this.#shrunk || this.#noFilter) {
                    this.#halt(gen, { kind: "sync-stopped", reason: "sync-too-large", code: f.code }, "sync-too-large");
                    return "stop";
                }
                this.#shrunk = true;
                this.#startOver = true;
                this.#meta = { ...this.#meta, filterId: null, filterLimit: SHRUNK_FILTER_LIMIT };
                return "continue";
            }
            case "stop":
                this.#halt(gen, { kind: "sync-stopped", reason: action.reason, code: f.code }, action.reason);
                return "stop";
            /* v8 ignore next -- exhaustive: the compiler proves no other value reaches here */
            default: {
                const unhandled: never = action;
                return unhandled;
            }
        }
    }

    async #onSyncError(gen: number, e: CryptoError, since: string | null, input: SyncInput, response: JsonObject): Promise<Step> {
        this.#log({ event: "receive-sync-failed", code: e.code, count: null });
        const action: SyncErrorAction = syncErrorAction(e);
        switch (action.a) {
            case "refetch":
                return this.#backoff(gen, "crypto-retry", null, false);
            case "start-over":
                if (action.contentMayBeLost) this.#lossPending = true;
                if (since === null) return this.#backoff(gen, "crypto-retry", null, false);
                this.#startOver = true;
                return "continue";
            case "refeed":
                this.#storageFull = true;
                this.#held = { input, response };
                this.#setStatus({ phase: "storage-full" });
                return this.#backoff(gen, "storage", null, false);
            case "crypto-stop":
                if (e.code === "module-stopped") {
                    this.#stops = this.#stops.since === since && this.#stops.count > 0 ? { since, count: this.#stops.count + 1 } : { since, count: 1 };
                    this.#setStatus({ heldUp: this.#stops.count >= HELD_UP_AFTER });
                }
                this.#haltCrypto(gen, e.code);
                return "stop";
            case "backoff":
                return this.#backoff(gen, "crypto-retry", null, false);
            case "stop":
                this.#halt(gen, { kind: "sync-stopped", reason: "internal", code: e.code }, "internal");
                return "stop";
            /* v8 ignore next -- exhaustive: the compiler proves no other value reaches here */
            default: {
                const unhandled: never = action;
                return unhandled;
            }
        }
    }

    /** Waits: `afterMs` when the server named it, else 1 s doubling to the cap, with jitter (half to all of it). */
    async #backoff(gen: number, reason: BackoffReason, afterMs: number | null, long: boolean): Promise<Step> {
        this.#failures += 1;
        if (reason === "network" || reason === "server") this.#networkFailures += 1;
        const base = long ? this.#t.backoffMaxMs : Math.min(this.#t.backoffMaxMs, this.#t.backoffBaseMs * 2 ** Math.min(this.#failures - 1, 30));
        const ms = afterMs !== null ? afterMs : Math.round(base / 2 + (this.#random() * base) / 2);
        this.#setStatus({
            phase: this.#storageFull ? "storage-full" : "backing-off",
            backoff: { reason, retryAt: this.#clock.now() + ms, failures: this.#failures },
            cannotReach: this.#networkFailures >= this.#t.cannotReachAfter,
        });
        await sleep(this.#clock, ms, this.#abort.signal);
        return gen === this.#gen ? "continue" : "stop";
    }

    // ------------------------------------------------------------ decryption

    /**
     * Decrypts every encrypted event not decrypted yet: the focused room
     * first, one at a time, stopping at once on `stop()`. One pass at a
     * time: a call while one runs makes it go round once more.
     */
    async #decryptAll(gen: number): Promise<void> {
        if (this.#decrypting) {
            this.#decryptAgain = true;
            return;
        }
        this.#decrypting = true;
        try {
            do {
                this.#decryptAgain = false;
                await this.#decryptPass(gen);
            } while (this.#decryptAgain && gen === this.#gen);
        } finally {
            this.#decrypting = false;
        }
    }

    async #decryptPass(gen: number): Promise<void> {
        // A snapshot: a room a sync removes meanwhile is finished, harmlessly (states are keyed by event id).
        const order = [...this.#rooms].sort(([a], [b]) => Number(b === this.#focus) - Number(a === this.#focus));
        for (const [roomId, room] of order) {
            let changed = false;
            for (const e of [...(this.#older.get(roomId)?.events ?? []), ...room.window]) {
                if (e.k !== "encrypted" || this.#states.has(e.eventId)) continue;
                const r = await this.#crypto.decryptRoomEvent({ roomId, event: e.raw });
                if (gen !== this.#gen) return;
                changed = true;
                if (r.ok) {
                    this.#decrypted(roomId, e, r.value);
                    continue;
                }
                this.#log({ event: "decrypt-failed", code: r.error.code, count: null });
                const action = decryptErrorAction(r.error);
                if (action === "stop") {
                    this.#haltCrypto(gen, r.error.code);
                    return;
                }
                if (action === "storage") {
                    this.#storageFull = true;
                    this.#states.set(e.eventId, { s: "storage-full" });
                    this.#setStatus({ phase: "storage-full" });
                } else {
                    this.#states.set(e.eventId, { s: "error" });
                }
            }
            if (changed) this.#emit({ type: "timeline", roomId });
        }
    }

    /**
     * Replays (README, "Replays"). Of the copies of one message (one room key
     * and index), the copy first shown on this visit stays shown and every
     * other copy is hidden, whatever its timestamp: a server cannot swap what
     * a person sees, or the warning beside it, by replaying a ciphertext under
     * a new id with an earlier time. Only when the first copy is not loaded
     * (a reload that kept only the other copy) is a replayed copy shown, with
     * its own caution and a shield derived from its trust (never weaker); if
     * the first copy comes back later, it takes the place again.
     */
    #decrypted(roomId: string, e: StoredEvent, outcome: DecryptOutcome): void {
        const room = this.#rooms.get(roomId);
        const agentState = room !== undefined ? roomAgentState(room) : null;
        const state = outcomeState(outcome, this.#classify, { roomAgentState: agentState, ownOrigin: this.#ownOrigin });
        if (!("replay" in state)) {
            this.#states.set(e.eventId, state);
            if (outcome.kind === "decrypted") {
                if (outcome.replayCheck === "not-recorded") this.#log({ event: "not-recorded", code: null, count: null });
                const copyKey = `${outcome.sessionId}|${outcome.messageIndex}`;
                const shown = this.#firstCopy.get(copyKey);
                if (shown !== undefined && shown !== e.eventId && this.#isLoaded(roomId, shown)) {
                    const other = this.#states.get(shown);
                    if (other?.s === "decrypted" && other.caution === "replayed-copy") {
                        // The original is back: the replayed copy shown in its place is hidden.
                        this.#states.set(shown, { s: "replay-hidden" });
                    } else {
                        // Another copy already shows this message: this one is hidden.
                        this.#states.set(e.eventId, { s: "replay-hidden" });
                        return;
                    }
                }
                this.#firstCopy.set(copyKey, e.eventId);
            }
            return;
        }
        const replay = state.replay;
        const copyKey = `${replay.sessionId}|${replay.messageIndex}`;
        const shown = this.#firstCopy.get(copyKey);
        if ((shown !== undefined && shown !== e.eventId && this.#isLoaded(roomId, shown)) || replay.earlierCopy === null) {
            this.#states.set(e.eventId, { s: "replay-hidden" });
            return;
        }
        // The first copy is not loaded: this copy shows, marked. The port names no device for it: never a person's message (fail closed).
        const senderKind = this.#classify(e.sender, null, agentState);
        this.#states.set(e.eventId, {
            s: "decrypted",
            content: classify(replay.earlierCopy.type, replay.earlierCopy.content, senderKind, {
                sender: e.sender,
                ownOrigin: this.#ownOrigin,
                roomAgentState: agentState,
                trust: replay.earlierCopy.trust,
            }),
            senderKind,
            trust: replay.earlierCopy.trust,
            shield: shieldFor(replay.earlierCopy.trust),
            caution: "replayed-copy",
        });
        this.#firstCopy.set(copyKey, e.eventId);
        this.#emit({ type: "timeline", roomId });
    }

    /** Whether an event is in the room's window or its older pages now. */
    #isLoaded(roomId: string, eventId: string): boolean {
        const r = this.#rooms.get(roomId);
        return (r?.window.some((x) => x.eventId === eventId) ?? false) || (this.#older.get(roomId)?.events.some((x) => x.eventId === eventId) ?? false);
    }

    // ------------------------------------------------------------ reading

    rooms(): RoomSummary[] {
        return [...this.#rooms.values()].map((r) => this.#summary(r)).sort((a, b) => (b.lastActivityTs ?? 0) - (a.lastActivityTs ?? 0));
    }

    room(roomId: string): RoomSummary | null {
        const r = this.#rooms.get(roomId);
        return r === undefined ? null : this.#summary(r);
    }

    /** Current `m.direct` account-data map (`userId -> roomId[]`), for merging without clobbering. */
    directRooms(): Record<string, string[]> {
        const out: Record<string, string[]> = {};
        for (const [roomId, userId] of this.#direct) {
            (out[userId] ??= []).push(roomId);
        }
        return out;
    }

    #summary(r: RoomRecord): RoomSummary {
        const directWith = this.#direct.get(r.roomId) ?? null;
        let local = 0;
        let lastActivityTs: number | null = null;
        for (const e of r.window) {
            if (e.ts !== null) lastActivityTs = Math.max(lastActivityTs ?? 0, e.ts);
            if (e.eventId === r.fullyRead) local = 0;
            const s = this.#stateOf(e, r);
            if (e.sender !== this.#ownUserId && s.s === "decrypted" && s.content.kind === "text" && s.senderKind === "human" && e.eventId !== r.fullyRead) local += 1;
        }
        return {
            roomId: r.roomId,
            membership: r.membership,
            encryption: r.encryption.status === "unsupported" ? { status: "unsupported", algorithm: r.encryption.algorithm } : { status: r.encryption.status },
            name: directWith === null ? r.name : null,
            topic: directWith === null ? r.topic : null,
            directWith,
            heroes: r.heroes,
            joinedCount: r.joinedCount,
            invitedCount: r.invitedCount,
            invite: r.invite,
            unread: { serverHint: r.notifications, serverHighlightHint: r.highlights, local },
            lastActivityTs,
            historyVisibility: r.historyVisibility,
            agents: roomAgentState(r),
        };
    }

    /** Joined human recipients for `roomId`: always drops every user classified as an agent before and after custom filters (§C.4 Layer 1). */
    #recipientsFor(roomId: string, cached: Readonly<Record<string, StoredMember>>): string[] {
        const room = this.#rooms.get(roomId);
        /* v8 ignore next -- defensive: recipientCache entries are pruned when a room leaves #rooms */
        if (!room) return [];
        const agentState = roomAgentState(room);
        const joined = recipients(cached);
        const joinedSet = new Set(joined);
        const customFiltered = this.#filterRecipients(roomId, joined).filter((userId) => joinedSet.has(userId));
        return filterAgentRecipients(customFiltered, agentState).filter(
            (userId) => this.#classify(userId, "recipient-check", agentState) !== "agent",
        );
    }

    /** The members this client knows (lazy-loaded: those the sync named), with their power level. */
    members(roomId: string): MemberState[] {
        const r = this.#rooms.get(roomId);
        if (r === undefined) return [];
        return Object.entries(r.members).map(([userId, m]) => ({
            userId,
            membership: m.m,
            displayName: m.n,
            powerLevel: r.power === null ? 0 : (r.power.users[userId] ?? r.power.usersDefault),
        }));
    }

    timeline(roomId: string): TimelineView | null {
        const r = this.#rooms.get(roomId);
        if (r === undefined) return null;
        const older = this.#older.get(roomId);
        const stored = [...(older?.events ?? []), ...r.window];
        const entries: TimelineEntry[] = stored.map((e) => ({ key: e.eventId, eventId: e.eventId, txnId: e.txnId, sender: e.sender, ts: e.ts, state: this.#stateOf(e, r) }));
        for (const m of [...(this.#sent.get(roomId) ?? []), ...(this.#queues.get(roomId) ?? [])]) {
            if (!m.echoed) entries.push({ key: m.key, eventId: m.eventId, txnId: m.txnId, sender: this.#ownUserId, ts: null, state: m.state });
        }
        return { roomId, entries, hasOlder: this.#olderToken(r) !== null };
    }

    #stateOf(e: StoredEvent, room: RoomRecord): EventState {
        switch (e.k) {
            case "encrypted": {
                const state = this.#states.get(e.eventId);
                if (state === undefined) return { s: "encrypted" };
                if (state.s !== "decrypted") return state;
                const agentState = roomAgentState(room);
                if (state.content.kind === "embed") {
                    const principal = Object.hasOwn(agentState.principals, e.sender)
                        ? agentState.principals[e.sender]
                        : undefined;
                    if (
                        principal !== undefined &&
                        (principal.owner !== state.content.embed.agent_attribution.on_behalf_of ||
                            principal.runtime !== state.content.embed.agent_attribution.runtime)
                    ) {
                        return { ...state, content: { kind: "agent-refused", reason: "invalid-attribution" } };
                    }
                    const ownerConfirmed = isConfirmedAgentOwner(
                        agentState,
                        e.sender,
                        state.content.embed.agent_attribution.on_behalf_of,
                    );
                    return ownerConfirmed === state.content.ownerConfirmed
                        ? state
                        : { ...state, content: { ...state.content, ownerConfirmed } };
                }
                if (state.senderKind === "human" && isAgentUser(e.sender, agentState)) {
                    return { ...state, senderKind: "agent", content: { kind: "agent-refused", reason: "wrong-type" } };
                }
                return state;
            }
            case "plaintext":
                return { s: "hidden-plaintext" };
            case "member":
                return { s: "member", userId: e.userId, membership: e.membership };
            case "redacted":
                return { s: "redacted" };
            case "other":
                return { s: "unknown", type: e.type };
            /* v8 ignore next -- exhaustive: the compiler proves no other value reaches here */
            default: {
                const unhandled: never = e;
                return unhandled;
            }
        }
    }

    #olderToken(r: RoomRecord): string | null {
        const older = this.#older.get(r.roomId);
        if (older !== undefined) return older.token;
        return r.window.length > 0 ? r.window[0].before : r.emptyBefore;
    }

    /** Pages older events into memory (not stored), and decrypts them. */
    async loadOlder(roomId: string): Promise<{ ok: true; added: number } | { ok: false; code: "not-running" | "unknown-room" | "no-older" | "window-full" | "failed" }> {
        if (!this.#running) return { ok: false, code: "not-running" };
        const room = this.#rooms.get(roomId);
        if (room === undefined) return { ok: false, code: "unknown-room" };
        const token = this.#olderToken(room);
        if (token === null) return { ok: false, code: "no-older" };
        const current = this.#older.get(roomId)?.events ?? [];
        if (current.length >= this.#t.olderMax) return { ok: false, code: "window-full" };
        const gen = this.#gen;
        const epoch = this.#roomEpoch.get(roomId) ?? 0;
        const r = await this.#track(api.messages(this.#session, { roomId, from: token, dir: "b", limit: this.#t.pageLimit }, { signal: this.#abort.signal }));
        const now = this.#rooms.get(roomId);
        if (gen !== this.#gen || epoch !== (this.#roomEpoch.get(roomId) ?? 0) || now === undefined) return { ok: false, code: "failed" };
        if (!r.ok) return { ok: false, code: "failed" };
        const known = new Set([...current, ...now.window].map((e) => e.eventId));
        const page = readPage(r.value.chunk, r.value.end).filter((e) => !known.has(e.eventId));
        const token2 = r.value.chunk.length === 0 || r.value.end === null ? null : r.value.end;
        this.#older.set(roomId, { events: [...page, ...current], token: token2 });
        this.#emit({ type: "timeline", roomId });
        await this.#track(this.#decryptAll(gen));
        return { ok: true, added: page.length };
    }

    // ------------------------------------------------------------ sending

    /**
     * Queues a text message. Refused (nothing queued) when the client is not
     * running, the room is not joined, not encrypted with the hybrid room
     * algorithm, or storage is full, or the text is empty, too long or not
     * well-formed. The text stays in memory only. The content sent is
     * `m.text` with an empty `m.mentions`: `@` is plain text.
     */
    sendText(roomId: string, text: string, options?: SendTextOptions): { ok: true; key: string } | { ok: false; code: SendRefusal } {
        if (!this.#running) return { ok: false, code: "not-running" };
        const room = this.#rooms.get(roomId);
        if (room === undefined) return { ok: false, code: "unknown-room" };
        if (room.membership !== "join") return { ok: false, code: "not-joined" };
        switch (room.encryption.status) {
            case "none":
                return { ok: false, code: "room-not-encrypted" };
            case "pending":
                return { ok: false, code: "room-encryption-pending" };
            case "unsupported":
                return { ok: false, code: "room-unsupported" };
            case "hybrid":
                break;
        }
        if (this.#storageFull) return { ok: false, code: "storage-full" };
        if (typeof text !== "string" || text.trim().length === 0) return { ok: false, code: "empty" };
        if (!text.isWellFormed()) return { ok: false, code: "invalid-text" };
        if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES) return { ok: false, code: "too-long" };
        let replyTo: EmbedReplyRef | undefined;
        if (options?.replyTo !== undefined) {
            if (!isValidEmbedReplyRef(options.replyTo)) return { ok: false, code: "invalid-reply" };
            replyTo = {
                eventId: options.replyTo.eventId,
                pinnedVersion: options.replyTo.pinnedVersion,
            };
        }
        const txnId = api.newTxnId();
        const state: EventState = replyTo !== undefined ? { s: "pending", phase: "queued", text, replyTo } : { s: "pending", phase: "queued", text };
        const m: Outgoing = { key: `local:${txnId}`, roomId, txnId, seq: ++this.#seq, text, content: null, state, attempts: 0, eventId: null, echoed: false, refed: false, stored: false, recipients: null, replyTo };
        this.#queue(roomId).push(m);
        this.#updateUnsent();
        this.#emit({ type: "send-state", roomId, key: m.key });
        this.#emit({ type: "timeline", roomId });
        this.#pump(roomId, this.#gen);
        return { ok: true, key: m.key };
    }

    /** Retries a failed message (the same transaction id, and the same ciphertext unless the room's members changed while its text is in memory). */
    retrySend(roomId: string, key: string): boolean {
        const m = this.#queues.get(roomId)?.find((x) => x.key === key);
        if (m === undefined || m.state.s !== "failed") return false;
        m.attempts = 0;
        m.refed = false;
        this.#setSendState(m, { s: "pending", phase: "queued", text: m.text });
        this.#pump(roomId, this.#gen);
        return true;
    }

    /** Discards a failed message (and its ciphertext from the store). Later messages in the room then go. */
    discardSend(roomId: string, key: string): boolean {
        const queue = this.#queues.get(roomId);
        const i = queue?.findIndex((x) => x.key === key) ?? -1;
        if (queue === undefined || i < 0 || queue[i].state.s !== "failed") return false;
        const [m] = queue.splice(i, 1);
        this.#spawn(this.#gen, this.#store.deleteOutbox(m.txnId));
        this.#updateUnsent();
        this.#emit({ type: "timeline", roomId });
        this.#pump(roomId, this.#gen);
        return true;
    }

    #queue(roomId: string): Outgoing[] {
        let q = this.#queues.get(roomId);
        if (q === undefined) {
            q = [];
            this.#queues.set(roomId, q);
        }
        return q;
    }

    #restoreOutbox(records: readonly OutboxRecord[]): void {
        const echoed = new Set<string>();
        for (const r of this.#rooms.values()) for (const e of r.window) if (e.txnId !== null) echoed.add(e.txnId);
        const inMemory = new Map([...this.#queues.values()].flat().map((m) => [m.txnId, m]));
        for (const rec of [...records].sort((a, b) => a.seq - b.seq)) {
            if (echoed.has(rec.txnId)) {
                this.#spawn(this.#gen, this.#store.deleteOutbox(rec.txnId));
                continue;
            }
            const existing = inMemory.get(rec.txnId);
            if (existing !== undefined) {
                existing.stored = true;
                continue;
            }
            this.#seq = Math.max(this.#seq, rec.seq);
            // The text was not kept: the entry says "sending", without it.
            const replyTo = rec.replyTo !== undefined ? { eventId: rec.replyTo.eventId, pinnedVersion: rec.replyTo.pinnedVersion } : undefined;
            const state: EventState = replyTo !== undefined ? { s: "pending", phase: "queued", text: null, replyTo } : { s: "pending", phase: "queued", text: null };
            this.#queue(rec.roomId).unshift({ key: `local:${rec.txnId}`, roomId: rec.roomId, txnId: rec.txnId, seq: rec.seq, text: null, content: rec.content, state, attempts: 0, eventId: null, echoed: false, refed: false, stored: true, recipients: null, replyTo });
        }
        for (const q of this.#queues.values()) q.sort((a, b) => a.seq - b.seq);
        this.#updateUnsent();
    }

    #setSendState(m: Outgoing, state: Extract<EventState, { s: "pending" | "sent" | "failed" }>): void {
        m.state = m.replyTo !== undefined ? { ...state, replyTo: m.replyTo } : state;
        this.#emit({ type: "send-state", roomId: m.roomId, key: m.key });
        this.#emit({ type: "timeline", roomId: m.roomId });
    }

    /** The status's count of messages a reload would lose: queued, and not in the outbox (text, or ciphertext not stored yet). */
    #updateUnsent(): void {
        let n = 0;
        for (const q of this.#queues.values()) for (const m of q) if (!m.stored) n += 1;
        if (n !== this.#status.unsentAtRisk) this.#setStatus({ unsentAtRisk: n });
    }

    /**
     * The server's copy of a queued message came back (it was sent before a
     * reload, or its answer is still on the way): it leaves the queue now, or
     * when its request settles.
     */
    #echoed(m: Outgoing, queue: Outgoing[]): void {
        m.echoed = true;
        if (!(m.state.s === "pending" && m.state.phase === "sending")) queue.splice(queue.indexOf(m), 1);
        this.#spawn(this.#gen, this.#store.deleteOutbox(m.txnId));
    }

    /** Sends a room's queue in order, one message at a time. A failed message blocks the ones after it. */
    #pump(roomId: string, gen: number): void {
        if (this.#pumping.has(roomId) || !this.#running || gen !== this.#gen) return;
        this.#pumping.add(roomId);
        this.#spawn(
            gen,
            (async () => {
                try {
                    for (;;) {
                        const head = this.#queues.get(roomId)?.[0];
                        if (head === undefined || head.state.s === "failed" || this.#storageFull || gen !== this.#gen) return;
                        if (!(await this.#sendOne(head, gen))) return;
                    }
                } finally {
                    this.#pumping.delete(roomId);
                }
            })(),
        );
    }

    /**
     * The members a room's message is encrypted for: `/members` once per run
     * (and again after a gap), kept current from each sync's membership
     * changes. The request names the applied sync token (`at`), so its answer
     * is the membership as of that token, and exactly the changes of the
     * syncs applied after it (those arriving while it is out) go on top. A
     * server that refuses `at`: the answer's position is unknown, so it is
     * used only when no sync was applied while it was out; otherwise it is
     * asked again once the next sync has been applied. Every request counts
     * against the message's `rounds`: past `recipientRounds` it gives up
     * (`unsettled`), so a busy room never makes it ask forever.
     */
    async #roomMembers(roomId: string, gen: number, rounds: Rounds): Promise<{ ok: true; members: Record<string, StoredMember> } | { ok: false; failure: Failure } | "stop" | "unsettled" | "gone"> {
        for (;;) {
            // The room went (before, or while the list was out).
            if (!this.#rooms.has(roomId)) return "gone";
            const cached = this.#recipientCache.get(roomId);
            if (cached !== undefined) return { ok: true, members: cached };
            if (rounds.fetches++ >= this.#t.recipientRounds) return "unsettled";
            const pending: Array<Readonly<Record<string, StoredMember>>> = [];
            this.#membersFetching.set(roomId, pending);
            const at = this.#membersAt ? this.#meta.since : null;
            const applied = this.#applied;
            const listed = await api.members(this.#session, at === null ? { roomId } : { roomId, at }, { signal: this.#abort.signal });
            const seen = this.#membersFetching.get(roomId);
            this.#membersFetching.delete(roomId);
            if (gen !== this.#gen) return "stop";
            if (!listed.ok) {
                if (at === null || listed.code !== "refused") return { ok: false, failure: listed };
                this.#log({ event: "members-at-refused", code: listed.code, count: null });
                this.#membersAt = false;
                continue;
            }
            // A gap while it was out: what it says may be older than a change the gap hid.
            if (seen === null) continue;
            if (at === null && this.#applied !== applied) {
                if (!(await this.#nextSync(gen))) return "stop";
                continue;
            }
            const all: Record<string, StoredMember> = {};
            for (const x of listed.value.members) all[x.userId] = { m: x.membership, n: null };
            for (const changes of pending) Object.assign(all, changes);
            this.#recipientCache.set(roomId, all);
        }
    }

    /**
     * Encrypts a queued message: the room checked, the key shared with the
     * recipients, and the list checked again with no await before
     * `encryptRoomEvent` (a sync may have applied a leave or a join while
     * `prepareRoom` was out). Sets `m.content` and `m.recipients`, kept even
     * if a stop lands while the call is out (the only copy of that
     * ciphertext). Returns "ok", or what `#sendOne` returns.
     */
    async #encrypt(m: Outgoing, gen: number, rounds: Rounds): Promise<"ok" | boolean> {
        const room = this.#rooms.get(m.roomId);
        if (room === undefined) {
            this.#fail(m, { code: "room-gone" });
            return true;
        }
        if (room.encryption.status === "pending") {
            // The port has not taken the room's new settings yet: wait for the next sync, which pumps again.
            this.#setSendState(m, { s: "pending", phase: "waiting", text: m.text });
            return false;
        }
        if (room.encryption.status !== "hybrid") {
            this.#fail(m, room.encryption.status === "unsupported" ? { code: "room-unsupported" } : { code: "room-not-encrypted" });
            return true;
        }
        this.#setSendState(m, { s: "pending", phase: "encrypting", text: m.text });
        let members: string[] | null = null;
        // Each turn settles or spends a counted round (a fetch or a share); the bound only keeps a member-list answer
        // that settled nothing from spinning the loop (a microtask loop no test timeout can interrupt).
        for (let turn = 0; ; turn += 1) {
            /* v8 ignore next -- structural bound: unreachable while the counted rounds hold */
            if (turn > 4 * (this.#t.recipientRounds + 2)) return this.#unsettled(m);
            const cached = this.#recipientCache.get(m.roomId);
            if (cached === undefined) {
                const listed = await this.#roomMembers(m.roomId, gen, rounds);
                if (listed === "stop") return false;
                // Gone: the next turn fails the message (room-gone).
                if (listed === "gone") return true;
                if (listed === "unsettled") return this.#unsettled(m);
                if (!listed.ok) return this.#sendFailed(m, listed.failure, gen);
                continue;
            }
            const current = this.#recipientsFor(m.roomId, cached);
            if (members !== null && sameMembers(members, current)) break;
            if (rounds.shares++ >= this.#t.recipientRounds) return this.#unsettled(m);
            members = current;
            const prepared = await this.#crypto.prepareRoom(m.roomId, members);
            if (gen !== this.#gen) return false;
            if (!prepared.ok) return this.#cryptoSendFailed(m, prepared.error, gen);
        }
        // Encrypted for exactly the list just checked (no await since).
        const payload: JsonObject =
            m.replyTo !== undefined
                ? {
                      msgtype: "m.text",
                      body: m.text as string,
                      "m.mentions": {},
                      "m.relates_to": {
                          "m.in_reply_to": { event_id: m.replyTo.eventId },
                          ...(m.replyTo.pinnedVersion !== null ? { "x.artifact.pin": { n: m.replyTo.pinnedVersion } } : {}),
                      },
                  }
                : { msgtype: "m.text", body: m.text as string, "m.mentions": {} };
        const enc = await this.#crypto.encryptRoomEvent({ roomId: m.roomId, members, type: "m.room.message", content: payload });
        // Kept whatever happened meanwhile: the only copy of this ciphertext. A stop now sends it after the restart (checked again first), never encrypting it again unless the members changed.
        if (enc.ok) {
            m.content = enc.value.content as JsonObject;
            m.recipients = members;
            this.#updateUnsent();
        }
        if (gen !== this.#gen) return false;
        if (!enc.ok) return this.#cryptoSendFailed(m, enc.error, gen);
        return "ok";
    }

    /** The recipients kept changing under the message: it fails (retryable), never encrypted for a stale list. */
    #unsettled(m: Outgoing): boolean {
        this.#log({ event: "recipients-changing", code: null, count: null });
        this.#fail(m, { code: "recipients-changing" });
        return true;
    }

    /**
     * One step for the head of a queue. Returns whether the pump goes on.
     *
     * While the plaintext is in memory (`m.recipients` is known), the
     * recipients the ciphertext was made for are checked against the members
     * as they are now before EVERY attempt to send it: the first, an in-run
     * retry after a transport failure, a `retrySend` hours later, and once
     * more after `putOutbox` resolved. A changed list discards the ciphertext
     * (and its outbox record) and the message is encrypted again, under the
     * SAME transaction id, after the share dropped the leaver and rotated
     * the key. Matrix de-duplicates a PUT by transaction id per device: if an
     * earlier attempt already reached the server, the server answers with
     * that original event (that leak happened and cannot be undone);
     * otherwise the new ciphertext is stored. No duplicate either way.
     * A message restored from the outbox has only ciphertext (`recipients`
     * is null): it is sent as stored.
     */
    async #sendOne(m: Outgoing, gen: number): Promise<boolean> {
        const rounds: Rounds = { shares: 0, fetches: 0 };
        let content: JsonObject;
        // Each turn either settles, or spends a counted round (a share or a fetch); this bound only makes sure a
        // member-list answer that did not settle anything can never spin the loop without an await that yields.
        for (let turn = 0; ; turn += 1) {
            /* v8 ignore next -- structural bound: unreachable while the counted rounds hold */
            if (turn > 4 * (this.#t.recipientRounds + 2)) return this.#unsettled(m);
            if (m.content === null) {
                const made = await this.#encrypt(m, gen, rounds);
                if (made !== "ok") return made;
            }
            content = m.content as JsonObject;
            // The recipients the ciphertext was made for against the members as they are now, with no await
            // between this check and the decision to store or send it.
            let current = true;
            if (m.recipients !== null) {
                if (this.#rooms.has(m.roomId)) {
                    const cached = this.#recipientCache.get(m.roomId);
                    if (cached === undefined) {
                        // The list was dropped (a gap, or a new run): fetched again, then checked again.
                        const listed = await this.#roomMembers(m.roomId, gen, rounds);
                        if (listed === "stop") return false;
                        // Gone meanwhile: discarded below on the next turn, then room-gone.
                        if (listed === "gone") continue;
                        if (listed === "unsettled") return this.#unsettled(m);
                        if (!listed.ok) return this.#sendFailed(m, listed.failure, gen);
                        continue;
                    }
                    current = sameMembers(this.#recipientsFor(m.roomId, cached), m.recipients);
                } else {
                    current = false;
                }
            }
            if (!current) {
                // Changed, or the room is gone: this ciphertext is never stored or sent. Made again (the next share rotates the key), or failed (room-gone).
                this.#log({ event: "ciphertext-discarded", code: null, count: null });
                if (m.stored) {
                    // Its outbox record is the stale ciphertext: remove it before clearing in-memory state,
                    // so a failed delete pauses without losing track of the stale record on disk.
                    const deleted = await this.#store.deleteOutbox(m.txnId);
                    if (gen !== this.#gen) return false;
                    if (!deleted.ok) {
                        this.#log({ event: "outbox-write-failed", code: deleted.code, count: null });
                        if (deleted.code === "closed" || deleted.code === "unavailable" || deleted.code === "deleted") {
                            this.#halt(gen, { kind: "client-store-unavailable", code: deleted.code }, "client-store");
                            return false;
                        }
                        this.#pause(m);
                        return false;
                    }
                    m.stored = false;
                    this.#updateUnsent();
                }
                m.content = null;
                m.recipients = null;
                continue;
            }
            if (m.stored) break;
            // Before the request: a reload after it resends the same ciphertext under the same id.
            const outboxRecord: OutboxRecord =
                m.replyTo !== undefined
                    ? { txnId: m.txnId, roomId: m.roomId, seq: m.seq, content, replyTo: m.replyTo }
                    : { txnId: m.txnId, roomId: m.roomId, seq: m.seq, content };
            const kept = await this.#store.putOutbox(outboxRecord);
            if (gen !== this.#gen) return false;
            if (!kept.ok) {
                this.#log({ event: "outbox-write-failed", code: kept.code, count: null });
                if (kept.code === "closed" || kept.code === "unavailable" || kept.code === "deleted") {
                    this.#halt(gen, { kind: "client-store-unavailable", code: kept.code }, "client-store");
                    return false;
                }
                this.#pause(m);
                return false;
            }
            m.stored = true;
            this.#updateUnsent();
            // A leave may have been applied while the write was out: checked again before the request.
        }
        this.#setSendState(m, { s: "pending", phase: "sending", text: m.text });
        const sent = await api.sendEncrypted(this.#session, { roomId: m.roomId, txnId: m.txnId, content }, { signal: this.#abort.signal });
        if (gen !== this.#gen) return false;
        if (!sent.ok) return this.#sendFailed(m, sent, gen);
        m.eventId = sent.value.eventId;
        const q = this.#queues.get(m.roomId);
        if (q !== undefined && q.includes(m)) q.splice(q.indexOf(m), 1);
        const room = this.#rooms.get(m.roomId);
        // Sent; its room is gone (left, or forgotten by an initial sync): nothing to show it in. Done all the same.
        if (room === undefined || m.echoed || room.window.some((e) => e.eventId === m.eventId)) {
            this.#emit({ type: "timeline", roomId: m.roomId });
        } else {
            // Shown as sent until the server's copy comes back in a sync.
            this.#sentList(m.roomId).push(m);
            this.#setSendState(m, { s: "sent", text: m.text });
        }
        this.#spawn(gen, this.#store.deleteOutbox(m.txnId));
        return true;
    }

    #sentList(roomId: string): Outgoing[] {
        let list = this.#sent.get(roomId);
        if (list === undefined) {
            list = [];
            this.#sent.set(roomId, list);
        }
        return list;
    }

    #fail(m: Outgoing, failure: SendFailure): void {
        this.#setSendState(m, { s: "failed", failure, text: m.text });
    }

    #pause(m: Outgoing): void {
        this.#storageFull = true;
        this.#setStatus({ phase: "storage-full" });
        this.#setSendState(m, { s: "pending", phase: "waiting", text: m.text });
    }

    async #cryptoSendFailed(m: Outgoing, e: CryptoError, gen: number): Promise<boolean> {
        this.#log({ event: "send-crypto-failed", code: e.code, count: null });
        const action = sendErrorAction(e);
        switch (action.a) {
            case "fail":
                if (action.failure.code === "room-unsupported") this.#markUnsupported(m.roomId);
                this.#fail(m, action.failure);
                return true;
            case "retry":
                return this.#retryLater(m, null, gen);
            case "pause":
                this.#pause(m);
                return false;
            case "refeed-encryption": {
                const content = this.#rooms.get(m.roomId)?.encryption.content ?? null;
                if (m.refed || content === null) {
                    this.#fail(m, this.#rooms.has(m.roomId) ? { code: "room-not-encrypted" } : { code: "room-gone" });
                    return true;
                }
                m.refed = true;
                const r = await this.#crypto.setRoomEncryption(m.roomId, content);
                if (gen !== this.#gen) return false;
                if (!r.ok || r.value.status === "unsupported") {
                    if (r.ok) this.#markUnsupported(m.roomId);
                    this.#fail(m, r.ok ? { code: "room-unsupported" } : { code: "room-not-encrypted" });
                }
                return true;
            }
            case "crypto-stop":
                this.#setSendState(m, { s: "pending", phase: "waiting", text: m.text });
                this.#haltCrypto(gen, e.code);
                return false;
            /* v8 ignore next -- exhaustive: the compiler proves no other value reaches here */
            default: {
                const unhandled: never = action;
                return unhandled;
            }
        }
    }

    #markUnsupported(roomId: string): void {
        const room = this.#rooms.get(roomId);
        if (room === undefined) return;
        this.#rooms.set(roomId, { ...room, encryption: { ...room.encryption, status: "unsupported" } });
        this.#emit({ type: "rooms" });
    }

    async #sendFailed(m: Outgoing, f: Failure, gen: number): Promise<boolean> {
        this.#log({ event: "send-request-failed", code: f.code, count: null });
        const action = sendTransportAction(f);
        switch (action.a) {
            case "retry":
                return this.#retryLater(m, action.afterMs, gen);
            case "fail":
                this.#fail(m, action.failure);
                return true;
            case "session":
                this.#setSendState(m, { s: "pending", phase: "waiting", text: m.text });
                this.#halt(gen, action.signal, "session");
                return false;
            /* v8 ignore next -- exhaustive: the compiler proves no other value reaches here */
            default: {
                const unhandled: never = action;
                return unhandled;
            }
        }
    }

    /** Backoff for one message; after `sendRetries` the message is marked failed (retryable by the person). */
    async #retryLater(m: Outgoing, afterMs: number | null, gen: number): Promise<boolean> {
        m.attempts += 1;
        if (m.attempts > this.#t.sendRetries) {
            this.#fail(m, { code: "not-sent", retryable: true });
            return true;
        }
        this.#setSendState(m, { s: "pending", phase: "waiting", text: m.text });
        const base = Math.min(this.#t.backoffMaxMs, this.#t.backoffBaseMs * 2 ** (m.attempts - 1));
        await sleep(this.#clock, afterMs ?? Math.round(base / 2 + (this.#random() * base) / 2), this.#abort.signal);
        return gen === this.#gen;
    }
}

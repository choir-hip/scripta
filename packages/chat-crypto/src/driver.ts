// The driver: `CryptoPort` over a `CryptoCore`, keeping every caller rule of
// the hybrid build (packages/matrix-crypto/README.md, "Rules for anyone
// building with the feature" and "The browser binding"). Each rule is
// enforced at one named method below, and each has a test that fails when
// that method is replaced by one without the rule (test/rules.test.ts).
//
// Rules and where they live:
// - one sync at a time; the sync position released only after the sync's
//   crypto processing succeeded; a failed sync must be fed again before a
//   newer one (`syncGate`, `syncFailed`);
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
//   replays caught by the per-room map (`replayCheck`);
// - kept to-device events handed out once (`dedupeToDevice`);
// - prekey health read after every sync, problems surfaced, retirement only
//   when health asks or after a named restore (`checkHealth`,
//   `retirementAllowed`);
// - a share stopped by an identity change reported with the users
//   (`shareFailure`);
// - a verification request from a device not known yet fed again once its
//   keys are fetched (`refeedVerificationRequests`);
// - a module that stopped is dead for good: every call answers
//   `module-stopped` until `recreate()` (`run`, `markDead`).

import { CoreError, type CoreFactory, type CoreToDevice, type CoreVerification, type CryptoCore } from "./core.ts";
import { ToDeviceDedupe, toDeviceId } from "./dedupe.ts";
import {
    err,
    ok,
    type AcknowledgeOutcome,
    type ClientToDeviceEvent,
    type CrossSigningState,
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
    type OpenParams,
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
import { ReplayGuard, type ReplayVerdict } from "./replay.ts";
import type { DriverStorage, DriverStorageFactory } from "./storage.ts";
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
}

export const DEFAULT_LIMITS: DriverLimits = { claimRounds: 8, flushPasses: 8, uploadStuckReports: 3, eventQueue: 1_000, retryQueue: 256 };

export interface DriverOptions {
    /** Opens the machine. A second call (recreate) must give an instance sharing nothing in memory with the first. */
    readonly core: CoreFactory;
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
}

/** Store names with a machine open in this realm: one machine per store. */
const OPEN_STORES = new Set<string>();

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
    protected core: CryptoCore | null = null;
    protected params: OpenParams | null = null;
    protected storage: DriverStorage | null = null;
    protected replay: ReplayGuard | null = null;
    protected dedupe: ToDeviceDedupe | null = null;
    protected dead: Dead | null = null;

    // The sync pump.
    protected syncing = false;
    /** The `since` of a sync that failed: it must be fed again before any other. */
    protected failedSince: { readonly since: string | null } | null = null;
    /** The latest one-time key counts (from a sync or a key upload's answer), for re-feeding an event. */
    protected lastCounts: Record<string, number> | null = null;

    // The request loop.
    protected uploadInFlight = false;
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
    }

    // ------------------------------------------------------------ plumbing

    /** Runs an operation: refused once dead or before open; any failure becomes a typed error. */
    protected async run<T>(needsOpen: boolean, fn: (core: CryptoCore) => Promise<Result<T>>): Promise<Result<T>> {
        if (this.dead) return err(this.stoppedError());
        if (needsOpen && !this.core) return err({ code: "not-open", message: "open the crypto store first" });
        try {
            return await fn(this.core as CryptoCore);
        } catch (e) {
            return err(this.failure(e));
        }
    }

    protected stoppedError(): CryptoError {
        const d = this.dead ?? { reason: "stopped", restartRealm: !this.options.recreateAfterStop };
        return { code: "module-stopped", message: `the crypto module stopped (${d.reason}): recreate it`, restartRealm: d.restartRealm };
    }

    /** Maps anything thrown to a typed error; a stopped module makes this instance dead. */
    protected failure(e: unknown): CryptoError {
        if (e instanceof v.InvalidArgument) return e.toError();
        if (e instanceof CoreError && e.code === "module-stopped") {
            this.markDead(e.message);
            return this.stoppedError();
        }
        if (this.core && !this.core.healthy()) {
            this.markDead(this.core.stopReason() ?? "the module reported itself stopped");
            return this.stoppedError();
        }
        if (e instanceof CoreError && e.code === "invalid-argument") return { code: "invalid-argument", message: e.message, argument: "(core)" };
        return { code: "internal", message: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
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
        if (this.dead) return err(this.stoppedError());
        if (this.core) return err({ code: "already-open", message: "this instance already has a store open" });
        let checked: OpenParams;
        try {
            const storeName = v.storeName(params?.storeName);
            checked = {
                userId: v.userId(params?.userId),
                deviceId: v.deviceId(params?.deviceId),
                storeName,
                passphrase: v.passphrase(params?.passphrase, storeName),
            };
        } catch (e) {
            return err(this.failure(e));
        }
        if (checked.storeName !== null && OPEN_STORES.has(checked.storeName)) {
            return err({ code: "store-in-use", message: "a machine in this realm already has this store open (one machine per store)" });
        }
        if (checked.storeName !== null) OPEN_STORES.add(checked.storeName);
        try {
            const core = await this.options.core(checked);
            this.core = core;
            this.params = checked;
            this.storage = await this.options.storage(checked.storeName);
            this.replay = new ReplayGuard(this.storage, this.now);
            this.dedupe = new ToDeviceDedupe(this.storage);
            const keys = await core.identityKeys();
            // Our own identity, so that cross-signing status can be read; best effort.
            await core.updateTrackedUsers([checked.userId]);
            await this.flush().catch(() => undefined);
            return ok({ userId: checked.userId, deviceId: checked.deviceId, identityKeys: keys });
        } catch (e) {
            const error = this.failure(e);
            await this.dropInstance();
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
        this.dedupe = null;
        if (this.params?.storeName) OPEN_STORES.delete(this.params.storeName);
        this.inFlight.clear();
        this.retryQueue.clear();
        this.uploadInFlight = false;
        this.flushRun = null;
        this.flushQueued = null;
        this.syncing = false;
    }

    async close(): Promise<Result<void>> {
        if (!this.core && !this.dead) return err({ code: "not-open", message: "nothing is open" });
        await this.dropInstance();
        this.params = null;
        this.failedSince = null;
        return ok(undefined);
    }

    async health(): Promise<Result<HealthReport>> {
        const base = { open: this.core !== null, moduleStopped: this.dead !== null, restartRealm: this.dead?.restartRealm ?? false, stopReason: this.dead?.reason ?? null };
        if (this.dead || !this.core) return ok({ ...base, prekeys: null });
        const prekeys = await this.run(true, async () => ok(await this.prekeyHealthNow()));
        if (!prekeys.ok) return prekeys.error.code === "module-stopped" ? this.health() : prekeys;
        return ok({ ...base, prekeys: prekeys.value });
    }

    async recreate(): Promise<Result<OpenInfo>> {
        const params = this.params;
        if (!params) return err({ code: "not-open", message: "nothing was open to recreate" });
        if (this.dead && !this.options.recreateAfterStop) return err(this.stoppedError());
        await this.dropInstance();
        this.dead = null;
        // The failed sync (if any) must still be fed again: the client still holds the old position.
        return this.open(params);
    }

    // ------------------------------------------------------------ the sync pump

    /** Single flight, and a failed sync seen again before a newer one. Returns the refusal, or null. */
    protected syncGate(sync: SyncInput): CryptoError | null {
        if (this.syncing) return { code: "sync-in-flight", message: "a sync is being processed" };
        if (this.failedSince && this.failedSince.since !== sync.since) {
            return {
                code: "sync-out-of-order",
                message: "the last sync's crypto processing failed: feed that sync again (from the same position) first",
                expectedSince: this.failedSince.since,
            };
        }
        return null;
    }

    /** A sync whose crypto processing failed: no position is released, and the same sync must come again. */
    protected syncFailed(sync: SyncInput, error: CryptoError): Result<SyncOutput> {
        this.failedSince = { since: sync.since };
        return err(error.code === "module-stopped" ? error : { code: "sync-failed", message: `the sync's crypto processing failed: ${error.message}` });
    }

    async receiveSync(sync: SyncInput): Promise<Result<SyncOutput>> {
        return this.run(true, async (core) => {
            const input = checkSync(sync);
            const refused = this.syncGate(input);
            if (refused) return err(refused);
            this.syncing = true;
            try {
                let processed: readonly CoreToDevice[];
                try {
                    processed = await core.receiveSyncChanges({
                        toDevice: input.toDevice,
                        changed: input.deviceLists.changed,
                        left: input.deviceLists.left,
                        // A sync without counts must not read as "zero keys": the last known counts stand in.
                        counts: input.oneTimeKeyCounts ?? this.lastCounts ?? {},
                        unusedFallback: input.unusedFallbackKeyTypes,
                    });
                } catch (e) {
                    return this.syncFailed(input, this.failure(e));
                }
                // Stored: from here on the position is released, whatever follows fails.
                this.failedSince = null;
                if (input.oneTimeKeyCounts) this.lastCounts = { ...input.oneTimeKeyCounts };
                const out = await this.afterSync(core, processed);
                return ok({ nextBatch: input.nextBatch, ...out });
            } finally {
                this.syncing = false;
            }
        });
    }

    /** Everything after a stored sync. Failures are reported, never withhold the position. */
    protected async afterSync(core: CryptoCore, processed: readonly CoreToDevice[]): Promise<Omit<SyncOutput, "nextBatch">> {
        const roomKeys: RoomKeyArrival[] = [];
        const candidates: ClientToDeviceEvent[] = [];
        const verificationRequests: Readonly<Record<string, unknown>>[] = [];
        let undecryptable = 0;
        for (const p of processed) {
            if (p.kind === "undecryptable" || p.kind === "invalid") {
                undecryptable += 1;
                continue;
            }
            const event = p.event;
            const type = typeof event.type === "string" ? event.type : "";
            const content = v.isPlainObject(event.content) ? event.content : {};
            const sender = p.kind === "decrypted" ? p.sender : typeof event.sender === "string" ? event.sender : "";
            if (type === "m.room_key" && p.kind === "decrypted") {
                if (typeof content.room_id === "string" && typeof content.session_id === "string") {
                    roomKeys.push({ roomId: content.room_id, sessionId: content.session_id, sender });
                }
                continue;
            }
            if (INTERNAL_TO_DEVICE.has(type)) continue;
            if (type.startsWith("m.key.verification.")) {
                if (typeof content.transaction_id === "string" && sender) this.flows.set(content.transaction_id, sender);
                if (type === "m.key.verification.request" && p.kind === "plaintext") verificationRequests.push(event);
                continue;
            }
            candidates.push({
                id: await toDeviceId(sender, type, content),
                sender,
                senderDevice: p.kind === "decrypted" ? p.senderDevice : null,
                type,
                content,
                encrypted: p.kind === "decrypted",
            });
        }
        let followUpError: CryptoError | null = null;
        let toDevice: ClientToDeviceEvent[] = candidates;
        let requests: FlushReport = { sent: 0, failed: 0, failedKinds: [] };
        try {
            toDevice = await this.dedupeToDevice(candidates);
            requests = await this.flush();
            await this.serveClaims(core);
            await this.refeedVerificationRequests(core, verificationRequests);
            await this.pollVerifications(core);
            await this.checkIdentities(core);
            await this.checkHealth(core);
            await this.checkCrossSigning(core);
        } catch (e) {
            followUpError = this.failure(e);
        }
        return { toDevice, roomKeys, undecryptableToDevice: undecryptable, requests, followUpError };
    }

    /** Hands each to-device event to the client once, across restarts (the window is stored before they are returned). */
    protected async dedupeToDevice(events: readonly ClientToDeviceEvent[]): Promise<ClientToDeviceEvent[]> {
        if (!this.dedupe || events.length === 0) return [...events];
        const fresh = await this.dedupe.fresh(events.map((e) => e.id));
        const seen = new Set<string>();
        return events.filter((e) => fresh.has(e.id) && !seen.has(e.id) && seen.add(e.id));
    }

    // ------------------------------------------------------------ the request loop

    async flushRequests(): Promise<Result<FlushReport>> {
        return this.run(true, async () => ok(await this.flush()));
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
        if (!core) return { sent: 0, failed: 0, failedKinds: [] };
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
        if (r.kind === "keys-upload") {
            if (!this.mayStartUpload()) return { ok: false, retryable: true, message: "a key upload is in flight" };
            this.uploadInFlight = true;
        }
        if (r.id) this.inFlight.add(r.id);
        try {
            let res: TransportResponse;
            try {
                res = await this.options.transport.send(r);
            } catch (e) {
                res = { ok: false, retryable: true, message: e instanceof Error ? e.message : String(e) };
            }
            if (res.ok && !isJsonObjectText(res.body)) res = { ok: false, retryable: false, message: "the response body is not a JSON object" };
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
            if (r.kind === "keys-upload") this.uploadInFlight = false;
        }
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
            const room = v.roomId(roomId);
            if (!v.isPlainObject(content)) throw new v.InvalidArgument("content", "must be the m.room.encryption content object");
            const algorithm = typeof content.algorithm === "string" ? content.algorithm : "";
            const marked = await this.unsupportedMark(room);
            if (marked !== null) return ok({ status: "unsupported", algorithm: marked });
            if (algorithm !== HYBRID_ROOM_ALGORITHM) {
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
        await this.storage?.write([[`room:unsupported:${room}`, algorithm]]);
    }

    /** Settings are written once: with settings stored, the answer is the stored ones (null: write them). */
    protected settingsDecision(stored: RoomEncryptionSettings | null, wanted: RoomEncryptionSettings): RoomEncryptionOutcome | null {
        if (!stored) return null;
        if (stored.algorithm !== HYBRID_ROOM_ALGORITHM) return { status: "unsupported", algorithm: stored.algorithm };
        const same = stored.rotationPeriodMs === wanted.rotationPeriodMs && stored.rotationPeriodMessages === wanted.rotationPeriodMessages;
        // A change of options keeps the stored settings (reported, not re-set).
        return same ? { status: "unchanged" } : { status: "kept-stored", stored };
    }

    private async unsupportedMark(room: string): Promise<string | null> {
        const m = await this.storage?.get(`room:unsupported:${room}`);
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
        if (stored.algorithm !== HYBRID_ROOM_ALGORITHM) return { status: "unsupported", algorithm: stored.algorithm };
        return { status: "hybrid", settings: stored };
    }

    async prepareRoom(roomId: string, members: readonly string[]): Promise<Result<PrepareOutcome>> {
        return this.run(true, (core) => this.prepare(core, v.roomId(roomId), v.users(members)));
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
                requests = await core.shareRoomKey(room, members, support.settings);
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
            if (!v.isPlainObject(input)) throw new v.InvalidArgument("input", "must be an object");
            const room = v.roomId(input.roomId);
            const members = v.users(input.members);
            const type = v.eventType(input.type);
            const content = v.jsonObject(input.content, "content");
            for (let attempt = 0; attempt < 2; attempt++) {
                const prepared = await this.prepare(core, room, members);
                if (!prepared.ok) return prepared;
                try {
                    // The checked call only: it refuses where upstream's encrypt would trap.
                    const encrypted = await core.encryptRoomEvent(room, type, content);
                    return ok({ type: "m.room.encrypted", content: JSON.parse(encrypted) as Record<string, unknown> });
                } catch (e) {
                    if (!(e instanceof CoreError)) throw e;
                    if (e.code === "not-hybrid") return err({ code: "room-unsupported", message: e.message, algorithm: null });
                    if (e.code !== "room-key-not-shared" || !this.retryAfterNotShared()) {
                        if (e.code === "room-key-not-shared") return err({ code: "room-key-not-shared", message: e.message });
                        throw e;
                    }
                    // Share again (a new room key), then encrypt again: once.
                }
            }
            return err({ code: "room-key-not-shared", message: "the room key could not be shared and used after preparing again" });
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
            const verdict = await this.replayCheck(room, decrypted.sessionId, decrypted.messageIndex, eventId);
            if (verdict.verdict === "replay") {
                this.emit({ type: "replay-detected", roomId: room, eventId, firstEventId: verdict.firstEventId });
                return ok({ kind: "replay", eventId, firstEventId: verdict.firstEventId, sessionId: decrypted.sessionId, messageIndex: decrypted.messageIndex });
            }
            if (verdict.verdict === "window-passed") return undecryptable("replay-window-passed");
            const plain = decrypted.event;
            return ok({
                kind: "decrypted",
                eventId,
                sender: decrypted.sender,
                senderDevice: decrypted.senderDevice,
                type: typeof plain.type === "string" ? plain.type : "",
                content: v.isPlainObject(plain.content) ? plain.content : {},
                trust: decrypted.trust,
                shieldStrict: decrypted.shieldStrict,
                shieldLax: decrypted.shieldLax,
                sessionId: decrypted.sessionId,
                messageIndex: decrypted.messageIndex,
            });
        });
    }

    /** The checked decryption; a sender mismatch is tried once more after the sender's devices are fetched. */
    protected async decryptOnce(core: CryptoCore, room: string, text: string, sender: string) {
        try {
            return await core.decryptRoomEvent(room, text);
        } catch (e) {
            if (!(e instanceof CoreError) || e.code !== "sender-mismatch") throw e;
            const query = await core.queryKeysForUsers([sender]);
            const res = await this.sendAndMark(query);
            if (!res.ok) throw e;
            return core.decryptRoomEvent(room, text);
        }
    }

    /** The replay map: recorded before the plaintext is handed out. */
    protected replayCheck(room: string, sessionId: string, index: number, eventId: string): Promise<ReplayVerdict> {
        if (!this.replay) throw new Error("not open");
        return this.replay.check(room, sessionId, index, eventId);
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

    protected async identityNow(core: CryptoCore, user: string): Promise<IdentityState> {
        const id = await core.identity(user);
        if (!id) return { kind: "unknown", userId: user };
        if (id.own) return { kind: "own", userId: user, masterKey: id.masterKey, verified: id.verified };
        if (id.verificationViolation) return { kind: "changed", userId: user, masterKey: id.masterKey, was: "verified" };
        if (id.needsApproval) return { kind: "changed", userId: user, masterKey: id.masterKey, was: "pinned" };
        return { kind: id.verified ? "verified" : "pinned", userId: user, masterKey: id.masterKey };
    }

    async acknowledgeIdentityChange(userId: string): Promise<Result<AcknowledgeOutcome>> {
        return this.run(true, async (core) => {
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

    async withdrawVerification(userId: string): Promise<Result<void>> {
        return this.run(true, async (core) => {
            const user = v.userId(userId);
            if (!(await core.identity(user))) return err({ code: "unknown-identity", message: "no identity is known for this user" });
            await core.withdrawVerification(user);
            return ok(undefined);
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
        return { status, hasMaster: cs.hasMaster, hasSelfSigning: cs.hasSelfSigning, hasUserSigning: cs.hasUserSigning, ownIdentityVerified, thisDeviceSigned };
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
        return this.run(true, async (core) => {
            try {
                // What the server holds now, not what we last heard.
                await this.sendRequired(await core.queryKeysForUsers([core.userId]));
                const cs = await core.crossSigningStatus();
                if ((await core.identity(core.userId)) && !cs.hasMaster) {
                    return err({ code: "identity-exists", message: "an identity exists and this device holds none of its keys: verify this device from another one" });
                }
                // The device keys first, then the identity, then this device's signature.
                await this.flush();
                const b = await core.bootstrapCrossSigning();
                if (b.keysUpload) await this.sendUploadWaiting(b.keysUpload);
                const res = await this.options.transport.send(b.signingKeys).catch((e: unknown) => ({ ok: false as const, retryable: true, message: String(e) }));
                if (!res.ok) throw new TransportFailure(res.message, res.retryable);
                await this.sendRequired(b.signatures);
                await this.sendRequired(await core.queryKeysForUsers([core.userId]));
                await this.flush();
            } catch (e) {
                if (e instanceof TransportFailure) return err({ code: "transport-failed", message: e.message, retryable: e.retryable });
                throw e;
            }
            const state = await this.crossSigningNow(core);
            this.crossSigningSnapshot = JSON.stringify(state);
            return ok(state);
        });
    }

    /** A key upload an operation needs: waits for one in flight to finish instead of sending a second. */
    private async sendUploadWaiting(r: OutgoingRequest): Promise<void> {
        for (let i = 0; i < 600 && this.uploadInFlight; i++) await new Promise((resolve) => setTimeout(resolve, 50));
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
        return { ...before, phase: "cancelled", emoji: null, cancelReason: "the verification ended without finishing (it timed out or was replaced)" };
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
                throw e;
            }
            await this.pollVerifications(core);
            const after = await this.flowState(core, flow);
            return after ? ok(after) : err({ code: "unknown-verification", message: "the verification is gone" });
        });
    }

    async startVerification(userId: string, deviceId: string | null): Promise<Result<VerificationState>> {
        return this.run(true, async (core) => {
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
            ["requested", "incoming", "ready", "sas-incoming", "sas-started", "emoji", "confirmed"],
            async (core, user, flow) => nonNull(await core.cancelVerification(user, flow, null)),
        );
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

    async retireAfterRestore(options: { readonly afterKnownRestore: boolean }): Promise<Result<void>> {
        return this.run(true, async (core) => {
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

    private async retire(core: CryptoCore, restore: boolean): Promise<Result<void>> {
        if ((await core.prekeyHealth()).waitingForUpload) await this.flush();
        if ((await core.prekeyHealth()).waitingForUpload) {
            return err({ code: "keys-waiting-for-upload", message: "keys wait for upload and the upload could not be sent" });
        }
        try {
            await core.retireAfterRestore(restore);
        } catch (e) {
            if (e instanceof CoreError && e.code === "retirement-not-needed") return err({ code: "retirement-not-needed", message: e.message });
            if (e instanceof CoreError && e.code === "keys-waiting-for-upload") return err({ code: "keys-waiting-for-upload", message: e.message });
            throw e;
        }
        this.emit({ type: "prekeys-retired", reason: restore ? "restore" : "health" });
        await this.flush();
        return ok(undefined);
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

class ClaimsUnsettled extends Error {
    constructor() {
        super("getMissingSessions still asked for claims after the round limit");
    }
}

const nonNull = (r: OutgoingRequest | null): OutgoingRequest[] => (r ? [r] : []);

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

/** A sync's input, checked: every field the right shape before any of it reaches the core. */
function checkSync(sync: SyncInput): SyncInput {
    if (!v.isPlainObject(sync)) throw new v.InvalidArgument("sync", "must be an object");
    const since = sync.since === null ? null : v.syncToken(sync.since, "since");
    const nextBatch = v.syncToken(sync.nextBatch, "nextBatch");
    if (!Array.isArray(sync.toDevice)) throw new v.InvalidArgument("toDevice", "must be an array");
    if (sync.toDevice.length > v.MAX_TO_DEVICE_EVENTS) throw new v.InvalidArgument("toDevice", "has too many events");
    const toDevice = sync.toDevice.map((e, i) => {
        if (!v.isPlainObject(e) || typeof e.sender !== "string" || typeof e.type !== "string" || !v.isPlainObject(e.content)) {
            throw new v.InvalidArgument(`toDevice[${i}]`, "must be an event with sender, type and content");
        }
        v.jsonObject(e, `toDevice[${i}]`);
        return e as ToDeviceEventJson;
    });
    const lists = sync.deviceLists;
    if (!v.isPlainObject(lists)) throw new v.InvalidArgument("deviceLists", "must be { changed, left }");
    const counts = sync.oneTimeKeyCounts;
    if (counts !== null && !v.isPlainObject(counts)) throw new v.InvalidArgument("oneTimeKeyCounts", "must be an object or null");
    const checkedCounts = counts === null ? null : Object.fromEntries(Object.entries(counts).map(([k, n]) => [v.eventType(k, "oneTimeKeyCounts key"), v.count(n, `oneTimeKeyCounts.${k}`)]));
    const fallback = sync.unusedFallbackKeyTypes;
    if (fallback !== null && (!Array.isArray(fallback) || fallback.length > 64)) throw new v.InvalidArgument("unusedFallbackKeyTypes", "must be an array or null");
    return {
        since,
        nextBatch,
        toDevice,
        deviceLists: { changed: v.users(lists.changed, "deviceLists.changed"), left: v.users(lists.left, "deviceLists.left") },
        oneTimeKeyCounts: checkedCounts,
        unusedFallbackKeyTypes: fallback === null ? null : fallback.map((t, i) => v.eventType(t, `unusedFallbackKeyTypes[${i}]`)),
    };
}

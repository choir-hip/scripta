// `CryptoCore` over the built WebAssembly binding: the only code in this
// package that touches the binding. It calls only the binding's checked
// calls and the upstream exports listed in binding.ts; checks every
// argument before it crosses (the driver checks them too); turns every
// binding error into a `CoreError`; and treats a stopped module as fatal:
//
// - a `ModuleStoppedError`, any `RuntimeError`, `hybridModuleHealthy()`
//   false, or a call that does not settle within its timeout stops the
//   realm's module for good: every pending call is rejected with
//   `module-stopped`, and so is every later one, on every core of this
//   module instance (a trap leaves locks and borrows held, so nothing of it
//   can be trusted: packages/matrix-crypto/README.md, "Reload is required
//   after a stop");
// - nothing calls into a stopped module again, not even `close()`.

import {
    CoreError,
    type CoreBootstrap,
    type CoreCrossSigning,
    type CoreDecrypted,
    type CoreDevice,
    type CoreIdentity,
    type CoreOpenParams,
    type CorePrekeyHealth,
    type CoreSyncInput,
    type CoreToDevice,
    type CoreVerification,
    type CryptoCore,
} from "../core.ts";
import type { RoomEncryptionSettings, SenderTrust, Shield, VerificationPhase } from "../port.ts";
import type { OutgoingRequest, RequestKind } from "../transport.ts";
import * as v from "../validate.ts";
import type { BindingMachine, BindingQr, BindingRequest, BindingSas, BindingVerificationRequest, HybridBinding } from "./binding.ts";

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

const realClock: Clock = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

// Guards against a hung module, not performance budgets: a call past them
// stops the module, so they sit far above the slowest healthy call.
// Measured on the release binding (test/measure/timeouts.ts, Node 22, an
// Apple M1; README, "Timeouts"): the longest single call of a first share
// to 1,000 members took 3.4 s; a sync's processing grows faster than its
// to-device events (500: 0.33 s, 1,000: 3.3 s, 2,500: up to 16.5 s, 4,000:
// 12.2 s, with about 30% between runs), and a sync past about 4,700 of
// them is refused by size before it reaches the module. A phone may be
// several times slower, hence 300 s for a sync.
export const DEFAULT_WASM_OPTIONS: WasmCoreOptions = { callTimeoutMs: 60_000, syncTimeoutMs: 300_000, openTimeoutMs: 20_000 };

interface Realm {
    stopped: string | null;
    /** The machine and call that stopped the module (its trap or its guard), when one did. */
    stoppedBy: { readonly owner: object; readonly call: string } | null;
    readonly pending: Set<(e: CoreError) => void>;
}

/** One per module instance: a stop anywhere in it stops every machine on it. */
const realms = new WeakMap<HybridBinding, Realm>();

function realmOf(b: HybridBinding): Realm {
    let r = realms.get(b);
    if (!r) {
        r = { stopped: null, stoppedBy: null, pending: new Set() };
        realms.set(b, r);
    }
    return r;
}

function healthy(b: HybridBinding): boolean {
    try {
        return b.hybridModuleHealthy() === true;
    } catch {
        return false;
    }
}

/** Stops the realm's module: every pending call rejects now, every later call at once. */
export function stopModule(b: HybridBinding, reason: string, by: { readonly owner: object; readonly call: string } | null = null): void {
    const realm = realmOf(b);
    if (realm.stopped) return;
    realm.stopped = reason;
    realm.stoppedBy = by;
    const error = new CoreError("module-stopped", reason);
    for (const reject of realm.pending) reject(error);
    realm.pending.clear();
}

export function moduleStopped(b: HybridBinding): string | null {
    const realm = realmOf(b);
    if (!realm.stopped && !healthy(b)) stopModule(b, "the module reports a panic");
    return realm.stopped;
}

function isRuntimeError(e: unknown): boolean {
    const g = globalThis as { WebAssembly?: { RuntimeError?: new () => Error } };
    if (g.WebAssembly?.RuntimeError && e instanceof g.WebAssembly.RuntimeError) return true;
    return typeof e === "object" && e !== null && (e as { name?: unknown }).name === "RuntimeError";
}

export class WasmCore implements CryptoCore {
    readonly userId: string;
    readonly deviceId: string;
    private readonly b: HybridBinding;
    private readonly m: BindingMachine;
    private readonly options: WasmCoreOptions;

    private constructor(b: HybridBinding, m: BindingMachine, params: CoreOpenParams, options: WasmCoreOptions) {
        this.b = b;
        this.m = m;
        this.userId = params.userId;
        this.deviceId = params.deviceId;
        this.options = options;
    }

    static async open(b: HybridBinding, params: CoreOpenParams, options: WasmCoreOptions = DEFAULT_WASM_OPTIONS): Promise<WasmCore> {
        const user = v.userId(params.userId);
        const device = v.deviceId(params.deviceId);
        const store = v.storeName(params.storeName);
        const pass = v.passphrase(params.passphrase, store);
        const stopped = moduleStopped(b);
        if (stopped) throw new CoreError("module-stopped", stopped);
        let late = false;
        const opening = Promise.resolve().then(() => b.OlmMachine.initialize(new b.UserId(user), new b.DeviceId(device), store ?? undefined, pass ?? undefined));
        const clock = options.clock ?? realClock;
        const machine = await new Promise<BindingMachine>((resolve, reject) => {
            const timer = clock.setTimeout(() => {
                late = true;
                if (!healthy(b)) {
                    stopModule(b, "initialize: the module stopped while opening the store");
                    reject(new CoreError("module-stopped", "initialize: the module stopped while opening the store"));
                } else {
                    reject(new CoreError("store-unavailable", `the store did not open within ${options.openTimeoutMs} ms`));
                }
            }, options.openTimeoutMs);
            opening.then(
                (m) => {
                    clock.clearTimeout(timer);
                    if (late) {
                        // Opened after we gave up: release it, so the store is free for the next attempt.
                        try {
                            m.close();
                        } catch {
                            // A machine that cannot close leaves nothing we can do here.
                        }
                    } else resolve(m);
                },
                (e: unknown) => {
                    clock.clearTimeout(timer);
                    if (!late) reject(convert(b, "initialize", e));
                },
            );
        });
        return new WasmCore(b, machine, params, options);
    }

    private call<T>(name: string, fn: () => T | Promise<T>, timeoutMs = this.options.callTimeoutMs): Promise<T> {
        return guard(this.b, name, timeoutMs, fn, this.options.clock ?? realClock, this);
    }

    /** The call of this machine whose trap or guard stopped the module, or null (another machine's, a panic found later, or none). */
    stoppedIn(): string | null {
        const by = realmOf(this.b).stoppedBy;
        return moduleStopped(this.b) && by && by.owner === this ? by.call : null;
    }

    healthy(): boolean {
        return moduleStopped(this.b) === null;
    }

    stopReason(): string | null {
        return moduleStopped(this.b);
    }

    private user(id: string) {
        return new this.b.UserId(v.userId(id));
    }

    async identityKeys() {
        return this.call("identityKeys", () => ({ ed25519: this.m.identityKeys.ed25519.toBase64(), curve25519: this.m.identityKeys.curve25519.toBase64() }));
    }

    async close(): Promise<void> {
        if (moduleStopped(this.b)) return;
        await this.call("close", () => this.m.close());
    }

    // ------------------------------------------------------------ requests

    private kindOf(r: BindingRequest): RequestKind | null {
        const T = this.b.RequestType;
        switch (r.type) {
            case T.KeysUpload:
                return "keys-upload";
            case T.KeysQuery:
                return "keys-query";
            case T.KeysClaim:
                return "keys-claim";
            case T.ToDevice:
                return "to-device";
            case T.SignatureUpload:
                return "signature-upload";
            case T.RoomMessage:
                return "room-message";
            default:
                // KeysBackup: key backup is refused in this build and never offered.
                return null;
        }
    }

    private request(r: BindingRequest): OutgoingRequest | null {
        const kind = this.kindOf(r);
        const id = typeof r.id === "string" ? r.id : null;
        switch (kind) {
            case "keys-upload":
            case "keys-query":
            case "keys-claim":
                return id ? { kind, id, body: r.body } : null;
            case "to-device":
                return id ? { kind, id, eventType: String(r.event_type), txnId: String(r.txn_id), body: r.body } : null;
            case "room-message":
                return id ? { kind, id, roomId: String(r.room_id), eventType: String(r.event_type), txnId: String(r.txn_id), body: r.body } : null;
            case "signature-upload":
                return { kind, id, body: r.body };
            default:
                return null;
        }
    }

    private requests(rs: readonly BindingRequest[]): OutgoingRequest[] {
        return rs.map((r) => this.request(r)).filter((r): r is OutgoingRequest => r !== null);
    }

    private required(r: BindingRequest | undefined | null, what: string): OutgoingRequest {
        const out = r ? this.request(r) : null;
        if (!out) throw new CoreError("failed", `the binding gave no ${what} request`);
        return out;
    }

    async outgoingRequests(): Promise<readonly OutgoingRequest[]> {
        return this.requests(await this.call("outgoingRequests", () => this.m.outgoingRequests()));
    }

    async markRequestAsSent(id: string, kind: RequestKind, responseBody: string): Promise<void> {
        const T = this.b.RequestType;
        const types: Partial<Record<RequestKind, number | string | undefined>> = {
            "keys-upload": T.KeysUpload,
            "keys-query": T.KeysQuery,
            "keys-claim": T.KeysClaim,
            "to-device": T.ToDevice,
            "signature-upload": T.SignatureUpload,
            "room-message": T.RoomMessage,
        };
        const type = types[kind];
        if (typeof type !== "number") return;
        v.text(id, "id");
        v.jsonObject(JSON.parse(responseBody) as unknown, "response", v.MAX_RESPONSE);
        await this.call("markRequestAsSent", () => this.m.markRequestAsSent(id, type, responseBody));
    }

    async updateTrackedUsers(users: readonly string[]): Promise<void> {
        const ids = v.users(users, "users").map((u) => this.user(u));
        await this.call("updateTrackedUsers", () => this.m.updateTrackedUsers(ids));
    }

    async queryKeysForUsers(users: readonly string[]): Promise<OutgoingRequest> {
        const ids = v.users(users, "users").map((u) => this.user(u));
        return this.required(await this.call("queryKeysForUsers", () => this.m.queryKeysForUsers(ids)), "key query");
    }

    async getMissingSessions(users: readonly string[]): Promise<OutgoingRequest | null> {
        const ids = v.users(users, "users").map((u) => this.user(u));
        const r = await this.call("getMissingSessions", () => this.m.getMissingSessions(ids));
        return r ? this.request(r) : null;
    }

    // ------------------------------------------------------------ sync

    async receiveSyncChanges(input: CoreSyncInput): Promise<readonly CoreToDevice[]> {
        const events = JSON.stringify(input.toDevice);
        if (events.length > 16 * v.MAX_JSON) throw new CoreError("invalid-argument", "the to-device events are too large");
        // DeviceLists takes only the binding's own UserId objects, which this.user() makes (binding.ts, DeviceLists).
        // The narrowing stays because checking it would need WasmCrypto and WasmCore generic over the binding's
        // UserId; test/consumer pins the real constructor's parameters instead, so a change there fails verify.sh.
        const lists = new this.b.DeviceLists(
            v.users(input.changed, "changed").map((u) => this.user(u)) as never[],
            v.users(input.left, "left").map((u) => this.user(u)) as never[],
        );
        const counts = new Map<string, number>();
        for (const [k, n] of Object.entries(input.counts)) counts.set(v.eventType(k, "counts key"), v.count(n, "count"));
        const fallback = input.unusedFallback === null ? undefined : new Set(input.unusedFallback.map((t) => v.eventType(t, "fallback type")));
        const processed = await this.call("receiveSyncChanges", () => this.m.receiveSyncChanges(events, lists, counts, fallback), this.options.syncTimeoutMs);
        const P = this.b.ProcessedToDeviceEventType;
        return processed.map((p): CoreToDevice => {
            const event = scrub(JSON.parse(p.rawEvent) as Record<string, unknown>);
            if (p.type === P.Decrypted) {
                return {
                    kind: "decrypted",
                    event,
                    sender: p.encryptionInfo ? p.encryptionInfo.sender.toString() : String(event.sender),
                    senderDevice: p.encryptionInfo?.senderDevice ? p.encryptionInfo.senderDevice.toString() : null,
                };
            }
            if (p.type === P.PlainText) return { kind: "plaintext", event };
            if (p.type === P.UnableToDecrypt) return { kind: "undecryptable", event };
            return { kind: "invalid", event };
        });
    }

    // ------------------------------------------------------------ rooms

    async setRoomEncryption(roomId: string, settings: RoomEncryptionSettings): Promise<void> {
        const room = v.roomId(roomId);
        const options: { sessionRotationPeriodMs?: number; sessionRotationPeriodMessages?: number } = {};
        if (settings.rotationPeriodMs !== null) options.sessionRotationPeriodMs = v.count(settings.rotationPeriodMs, "rotationPeriodMs");
        if (settings.rotationPeriodMessages !== null) options.sessionRotationPeriodMessages = v.count(settings.rotationPeriodMessages, "rotationPeriodMessages");
        // The only way room settings are written: always under the hybrid room algorithm.
        await this.call("hybridSetRoomEncryption", () => this.b.hybridSetRoomEncryption(this.m, room, options));
    }

    async getRoomEncryption(roomId: string): Promise<RoomEncryptionSettings | null> {
        const room = v.roomId(roomId);
        const s = await this.call("hybridGetRoomEncryption", () => this.b.hybridGetRoomEncryption(this.m, room));
        return s ? { algorithm: s.algorithm, rotationPeriodMs: s.sessionRotationPeriodMs, rotationPeriodMessages: s.sessionRotationPeriodMessages } : null;
    }

    async shareRoomKey(roomId: string, users: readonly string[], settings: RoomEncryptionSettings): Promise<readonly OutgoingRequest[]> {
        const room = new this.b.RoomId(v.roomId(roomId));
        const ids = v.users(users, "users").map((u) => this.user(u));
        // The share's settings come from the room's stored settings, under the hybrid algorithm the binding names.
        const es = new this.b.EncryptionSettings();
        es.algorithm = this.b.hybridEncryptionAlgorithm();
        if (settings.rotationPeriodMs !== null) es.rotationPeriod = BigInt(v.count(settings.rotationPeriodMs, "rotationPeriodMs")) * 1000n;
        if (settings.rotationPeriodMessages !== null) es.rotationPeriodMessages = BigInt(v.count(settings.rotationPeriodMessages, "rotationPeriodMessages"));
        return this.requests(await this.call("shareRoomKey", () => this.m.shareRoomKey(room, ids, es)));
    }

    async encryptRoomEvent(roomId: string, type: string, content: string): Promise<string> {
        const room = v.roomId(roomId);
        const t = v.eventType(type);
        v.jsonObject(JSON.parse(content) as unknown, "content");
        // The checked call only: upstream's encryptRoomEvent traps where this one rejects.
        return this.call("encryptRoomEventChecked", () => this.b.encryptRoomEventChecked(this.m, room, t, content));
    }

    async discardRoomKey(roomId: string): Promise<void> {
        const id = v.roomId(roomId);
        await this.call("invalidateGroupSession", async () => {
            const room = new this.b.RoomId(id);
            let stopped = false;
            try {
                await this.m.invalidateGroupSession(room);
            } catch (e) {
                const name = typeof e === "object" && e !== null ? String((e as { name?: unknown }).name ?? "") : "";
                if (name === "ModuleStoppedError" || isRuntimeError(e)) stopped = true;
                throw e;
            } finally {
                if (!stopped && !moduleStopped(this.b)) room.free?.();
            }
        });
    }

    async decryptRoomEvent(roomId: string, event: string): Promise<CoreDecrypted> {
        const room = v.roomId(roomId);
        v.jsonObject(JSON.parse(event) as unknown, "event");
        const settings = new this.b.DecryptionSettings(this.b.TrustRequirement.Untrusted);
        // The checked call only: it labels nothing hybrid that did not decrypt, and refuses a spoofed sender.
        const r = await this.call("decryptRoomEventChecked", () => this.b.decryptRoomEventChecked(this.m, event, room, settings));
        if (r.algorithm !== this.b.hybridRoomAlgorithm()) throw new CoreError("not-hybrid", `decrypted under ${r.algorithm}`);
        return {
            event: JSON.parse(r.decrypted.event) as Record<string, unknown>,
            sender: r.decrypted.sender.toString(),
            senderDevice: r.decrypted.senderDevice ? r.decrypted.senderDevice.toString() : null,
            algorithm: r.algorithm,
            trust: senderTrust(r.trust),
            shieldStrict: shield(r.shieldStrict),
            shieldLax: shield(r.shieldLax),
            sessionId: r.sessionId,
            messageIndex: r.messageIndex,
        };
    }

    // ------------------------------------------------------------ identities and devices

    async identity(userId: string): Promise<CoreIdentity | null> {
        const user = v.userId(userId);
        const id = await this.call("getIdentity", () => this.m.getIdentity(this.user(user)));
        if (!id) return null;
        return this.call("identity", () => ({
            own: user === this.userId,
            masterKey: masterKeyOf(id.masterKey),
            verified: id.isVerified(),
            needsApproval: typeof id.identityNeedsUserApproval === "function" ? id.identityNeedsUserApproval() : false,
            verificationViolation: id.hasVerificationViolation(),
        }));
    }

    async pinIdentity(userId: string): Promise<void> {
        const id = await this.call("getIdentity", () => this.m.getIdentity(this.user(userId)));
        if (!id || typeof id.pinCurrentMasterKey !== "function") throw new CoreError("failed", "no other user's identity to pin");
        await this.call("pinCurrentMasterKey", () => (id.pinCurrentMasterKey as () => Promise<void>).call(id));
    }

    async withdrawVerification(userId: string): Promise<void> {
        const id = await this.call("getIdentity", () => this.m.getIdentity(this.user(userId)));
        if (!id) throw new CoreError("failed", "no identity to withdraw the verification of");
        await this.call("withdrawVerification", () => id.withdrawVerification());
    }

    async devices(userId: string): Promise<readonly CoreDevice[]> {
        // No timeout argument: upstream traps on a negative, NaN or infinite one.
        const devices = await this.call("getUserDevices", () => this.m.getUserDevices(this.user(userId)));
        return this.call("devices", () =>
            devices
                .devices()
                .filter((d) => !d.isDeleted())
                .map((d) => ({
                    deviceId: d.deviceId.toString(),
                    displayName: d.displayName ?? null,
                    signedByOwner: d.isCrossSignedByOwner(),
                    verified: d.isVerified(),
                    blacklisted: d.isBlacklisted(),
                })),
        );
    }

    async crossSigningStatus(): Promise<CoreCrossSigning> {
        const s = await this.call("crossSigningStatus", () => this.m.crossSigningStatus());
        return { hasMaster: s.hasMaster, hasSelfSigning: s.hasSelfSigning, hasUserSigning: s.hasUserSigning };
    }

    async bootstrapCrossSigning(): Promise<CoreBootstrap> {
        // Never a reset: keys this device already holds are reused, so a bootstrap whose upload failed sends the same keys.
        const b = await this.call("bootstrapCrossSigning", () => this.m.bootstrapCrossSigning(false));
        return {
            keysUpload: b.uploadKeysRequest ? this.request(b.uploadKeysRequest) : null,
            signingKeys: { kind: "signing-keys-upload", id: null, body: b.uploadSigningKeysRequest.body },
            signatures: this.required(b.uploadSignaturesRequest, "signature upload"),
        };
    }

    async requestMissingSecrets(): Promise<boolean> {
        return this.call("requestMissingSecretsIfNeeded", () => this.m.requestMissingSecretsIfNeeded());
    }

    // ------------------------------------------------------------ verification

    /** The methods offered and accepted: emoji comparison, and QR codes both ways. */
    private methods(): number[] {
        const M = this.b.VerificationMethod;
        return [M.SasV1, M.QrCodeShowV1, M.QrCodeScanV1, M.ReciprocateV1];
    }

    private lookup(userId: string, flowId: string): { req: BindingVerificationRequest | undefined; sas: BindingSas | undefined; qr: BindingQr | undefined } {
        const user = this.user(userId);
        const flow = v.flowId(flowId);
        const req = this.m.getVerificationRequest(user, flow);
        const fromReq = req?.getVerification();
        const verification = fromReq ?? this.m.getVerification(user, flow);
        const sas = verification && typeof (verification as BindingSas).emoji === "function" ? (verification as BindingSas) : undefined;
        const qr = verification && typeof (verification as BindingQr).toBytes === "function" ? (verification as BindingQr) : undefined;
        return { req, sas, qr };
    }

    async requestVerification(userId: string, deviceId: string): Promise<{ readonly flowId: string; readonly request: OutgoingRequest }> {
        const user = v.userId(userId);
        let pair: [BindingVerificationRequest, BindingRequest];
        if (deviceId === "") {
            if (user !== this.userId) throw new CoreError("invalid-argument", "a device is needed to verify another user");
            const own = await this.call("getIdentity", () => this.m.getIdentity(this.user(user)));
            if (!own || typeof own.requestVerification !== "function") throw new CoreError("failed", "our own identity is not known yet");
            pair = (await this.call("requestVerification", () =>
                (own.requestVerification as (m: number[]) => Promise<[BindingVerificationRequest, BindingRequest]>).call(own, this.methods()),
            )) as [BindingVerificationRequest, BindingRequest];
        } else {
            const device = await this.call("getDevice", () => this.m.getDevice(this.user(user), new this.b.DeviceId(v.deviceId(deviceId))));
            if (!device) throw new CoreError("invalid-argument", "unknown device");
            pair = await this.call("requestVerification", () => device.requestVerification(this.methods()));
        }
        const [req, out] = pair;
        return { flowId: req.flowId, request: this.required(out, "verification") };
    }

    async verification(userId: string, flowId: string): Promise<CoreVerification | null> {
        return this.call("verification", () => {
            const { req, sas, qr } = this.lookup(userId, flowId);
            if (!req && !sas && !qr) return null;
            const phase = phaseOf(this.b, req, sas, qr);
            const cancel = req?.cancelInfo ?? sas?.cancelInfo() ?? qr?.cancelInfo();
            return {
                flowId,
                otherUserId: req ? req.otherUserId.toString() : userId,
                otherDeviceId: req?.otherDeviceId?.toString() ?? null,
                weStarted: req ? req.weStarted() : Boolean(sas?.weStarted() ?? qr?.weStarted()),
                phase,
                emoji: (phase === "emoji" || phase === "confirmed") && sas ? (sas.emoji() ?? []).map((e) => ({ symbol: e.symbol, description: e.description })) : null,
                qrCode: phase === "qr-shown" && qr ? v.base64url(new Uint8Array(qr.toBytes())) : null,
                cancelReason: cancel ? cancel.cancelCode() : null,
            };
        });
    }

    async acceptVerification(userId: string, flowId: string): Promise<OutgoingRequest | null> {
        const r = await this.call("acceptVerification", () => {
            const { req } = this.lookup(userId, flowId);
            if (!req) throw new CoreError("unknown-verification", "no verification request with this id");
            return req.acceptWithMethods(this.methods());
        });
        return r ? this.request(r) : null;
    }

    async startSas(userId: string, flowId: string): Promise<OutgoingRequest | null> {
        const { req } = await this.call("lookup", () => this.lookup(userId, flowId));
        if (!req) throw new CoreError("unknown-verification", "no verification request with this id");
        const started = await this.call("startSas", () => req.startSas());
        return started ? this.request(started[1]) : null;
    }

    async acceptSas(userId: string, flowId: string): Promise<OutgoingRequest | null> {
        const r = await this.call("acceptSas", () => {
            const { sas } = this.lookup(userId, flowId);
            if (!sas) throw new CoreError("unknown-verification", "no emoji comparison with this id");
            return sas.accept();
        });
        return r ? this.request(r) : null;
    }

    async confirmSas(userId: string, flowId: string): Promise<readonly OutgoingRequest[]> {
        const { sas } = await this.call("lookup", () => this.lookup(userId, flowId));
        if (!sas) throw new CoreError("unknown-verification", "no emoji comparison with this id");
        return this.requests(await this.call("confirm", () => sas.confirm()));
    }

    async cancelVerification(userId: string, flowId: string, code: string | null): Promise<OutgoingRequest | null> {
        const r = await this.call("cancel", () => {
            const { req, sas, qr } = this.lookup(userId, flowId);
            if (sas && !sas.isCancelled() && !sas.isDone()) return code ? sas.cancelWithCode(v.eventType(code, "code")) : sas.cancel();
            if (qr && !qr.isCancelled() && !qr.isDone()) return code ? qr.cancelWithCode(v.eventType(code, "code")) : qr.cancel();
            if (req) return req.cancel();
            throw new CoreError("unknown-verification", "no verification with this id");
        });
        return r ? this.request(r) : null;
    }

    async showQrCode(userId: string, flowId: string): Promise<boolean> {
        const { req } = await this.call("lookup", () => this.lookup(userId, flowId));
        if (!req) throw new CoreError("unknown-verification", "no verification request with this id");
        const qr = await this.call("generateQrCode", () => req.generateQrCode());
        return qr !== undefined;
    }

    async scanQrCode(userId: string, flowId: string, data: Uint8Array): Promise<OutgoingRequest | null> {
        const { req } = await this.call("lookup", () => this.lookup(userId, flowId));
        if (!req) throw new CoreError("unknown-verification", "no verification request with this id");
        if (!(data instanceof Uint8Array) || data.length === 0 || data.length > 4096) throw new CoreError("invalid-argument", "not a QR code's bytes");
        const scan = await this.call("QrCodeScan.fromBytes", () => this.b.QrCodeScan.fromBytes(new Uint8ClampedArray(data)));
        const qr = await this.call("scanQrCode", () => req.scanQrCode(scan));
        const r = await this.call("reciprocate", () => qr.reciprocate());
        return r ? this.request(r) : null;
    }

    async confirmQrScanned(userId: string, flowId: string): Promise<readonly OutgoingRequest[]> {
        const r = await this.call("confirmScanning", () => {
            const { qr } = this.lookup(userId, flowId);
            if (!qr) throw new CoreError("unknown-verification", "no QR verification with this id");
            return qr.confirmScanning();
        });
        return r ? this.requests([r]) : [];
    }

    // ------------------------------------------------------------ prekeys

    async prekeyHealth(): Promise<CorePrekeyHealth> {
        const h = await this.call("hybridPrekeyHealth", () => this.b.hybridPrekeyHealth(this.m));
        return {
            needsRetirement: h.needsRetirement === true,
            waitingForUpload: h.waitingForUpload === true,
            waitingReports: typeof h.waitingReports === "number" ? h.waitingReports : 0,
            rotationHeldBack: typeof h.rotationHeldBack === "string" ? h.rotationHeldBack : null,
            lastError: typeof h.lastError === "string" ? h.lastError : null,
        };
    }

    async retireAfterRestore(force: boolean): Promise<void> {
        // { force: true } only after a known restore (the driver decides); otherwise the binding checks health itself.
        await this.call("hybridRetireAfterRestore", () => this.b.hybridRetireAfterRestore(this.m, force ? { force: true } : undefined));
    }
}

/**
 * Runs one binding call: refused at once on a stopped module; rejected
 * with `module-stopped` if it does not settle in time (the module then
 * stops), and with a typed `CoreError` otherwise.
 */
async function guard<T>(b: HybridBinding, name: string, timeoutMs: number, fn: () => T | Promise<T>, clock: Clock, owner: object | null = null): Promise<T> {
    const stopped = moduleStopped(b);
    if (stopped) throw new CoreError("module-stopped", stopped);
    const realm = realmOf(b);
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const settle = (f: () => void) => {
            if (settled) return;
            settled = true;
            clock.clearTimeout(timer);
            realm.pending.delete(onStop);
            f();
        };
        const onStop = (e: CoreError) => settle(() => reject(e));
        realm.pending.add(onStop);
        const timer = clock.setTimeout(() => stopModule(b, `${name} did not settle within ${timeoutMs} ms`, owner && { owner, call: name }), timeoutMs);
        let p: Promise<T>;
        try {
            p = Promise.resolve(fn());
        } catch (e) {
            p = Promise.reject(e);
        }
        p.then(
            (value) => settle(() => (moduleStopped(b) ? reject(new CoreError("module-stopped", realm.stopped ?? "stopped")) : resolve(value))),
            (e: unknown) => settle(() => reject(convert(b, name, e, owner))),
        );
    });
}

/** A binding error as a `CoreError`; a fatal one stops the module. */
function convert(b: HybridBinding, name: string, e: unknown, owner: object | null = null): CoreError {
    if (e instanceof CoreError) return e;
    if (e instanceof v.InvalidArgument) return new CoreError("invalid-argument", e.message);
    const errorName = typeof e === "object" && e !== null ? String((e as { name?: unknown }).name ?? "") : "";
    const message = typeof e === "object" && e !== null ? String((e as { message?: unknown; description?: unknown }).message ?? (e as { description?: unknown }).description ?? "") : String(e);
    if (errorName === "ModuleStoppedError" || isRuntimeError(e) || !healthy(b)) {
        // The reason names the call and the error's class, not its text: a trap's message is not ours to hand on.
        stopModule(b, `${name}: ${errorName || "error"}`, owner && { owner, call: name });
        return new CoreError("module-stopped", realmOf(b).stopped ?? name);
    }
    // upstream's MegolmDecryptionError: a class with a numeric code, not an Error.
    if (typeof e === "object" && e !== null && typeof (e as { code?: unknown }).code === "number" && "description" in e) {
        const d = e as { code: number; description: string; withheldCode?: string; maybe_withheld?: string };
        const withheld = d.withheldCode ?? d.maybe_withheld ?? null;
        if (d.code === 0 || d.code === 1) return new CoreError("missing-key", d.description, withheld);
        if (d.code === 7) return new CoreError("sender-mismatch", d.description);
        return new CoreError("decryption-failed", d.description, withheld);
    }
    switch (errorName) {
        case "TypeError":
            return new CoreError("invalid-argument", message);
        case "RoomKeyNotSharedError":
            return new CoreError("room-key-not-shared", message);
        case "NotHybridError":
            return new CoreError("not-hybrid", message);
        case "SenderMismatchError":
            return new CoreError("sender-mismatch", message);
        case "RetirementNotNeededError":
            return new CoreError("retirement-not-needed", message);
    }
    if (/cross-signing is not set up/i.test(message)) return new CoreError("cross-signing-not-set-up", message);
    if (/your device is not verified/i.test(message)) return new CoreError("own-device-not-verified", message);
    if (/changed their identity/i.test(message)) return new CoreError("identity-changed", message);
    if (/downgrade of encryption/i.test(message)) return new CoreError("settings-written", message);
    if (name === "hybridRetireAfterRestore" && /upload/i.test(message)) return new CoreError("keys-waiting-for-upload", message);
    return new CoreError("failed", `${name}: ${errorName ? `${errorName}: ` : ""}${message}`);
}

function phaseOf(b: HybridBinding, req: BindingVerificationRequest | undefined, sas: BindingSas | undefined, qr: BindingQr | undefined): VerificationPhase {
    if (req?.isCancelled() || sas?.isCancelled() || qr?.isCancelled()) return "cancelled";
    if (sas?.isDone() || qr?.isDone() || req?.isDone()) return "done";
    if (qr) {
        const S = b.QrState;
        const state = qr.state();
        if (state === S.Scanned) return "qr-scanned-by-other";
        if (state === S.Confirmed) return "confirmed";
        if (state === S.Reciprocated || qr.reciprocated()) return "qr-reciprocated";
        return "qr-shown";
    }
    if (sas) {
        if (sas.haveWeConfirmed()) return "confirmed";
        if (sas.canBePresented()) return "emoji";
        if (!sas.weStarted() && !sas.hasBeenAccepted()) return "sas-incoming";
        return "sas-started";
    }
    const P = b.VerificationRequestPhase;
    const p = req ? req.phase() : -1;
    if (p === P.Ready) return "ready";
    if (p === P.Transitioned) return "sas-started";
    if (p === P.Done) return "done";
    if (p === P.Cancelled) return "cancelled";
    return req?.weStarted() ? "requested" : "incoming";
}

function senderTrust(t: string): SenderTrust {
    switch (t) {
        case "verified":
            return "verified";
        case "unverified-identity":
            return "unverified";
        case "identity-changed":
            return "identity-changed";
        case "unsigned-device":
            return "unsigned-device";
        case "unknown-device":
            return "unknown-device";
        default:
            // Anything a newer pin adds is reported as the least trusted state, never as trusted.
            return "insecure-source";
    }
}

function shield(s: { color: string; code: string | null; message: string | null }): Shield {
    // A colour this build does not know (a newer pin) reads as red: never as no warning.
    const color = s.color === "red" || s.color === "grey" || s.color === "none" ? s.color : "red";
    return { color, code: s.code ?? null, message: s.message ?? null };
}

function masterKeyOf(json: string): string {
    try {
        const keys = (JSON.parse(json) as { keys?: Record<string, string> }).keys ?? {};
        return Object.values(keys)[0] ?? json;
    } catch {
        return json;
    }
}

/** Key material never leaves the core: a room key's and a secret's contents are cut to what the driver reads. */
function scrub(event: Record<string, unknown>): Record<string, unknown> {
    const content = v.isPlainObject(event.content) ? event.content : {};
    if (event.type === "m.room_key" || event.type === "m.forwarded_room_key") {
        return { ...event, content: { algorithm: content.algorithm, room_id: content.room_id, session_id: content.session_id } };
    }
    if (event.type === "m.secret.send" || event.type === "io.element.msc4385.secret.push") {
        return { ...event, content: { request_id: content.request_id } };
    }
    return event;
}

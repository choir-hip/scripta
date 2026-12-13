// A scripted `CryptoCore` for the driver's rule tests: every call is
// recorded in order, and each behaviour is a field a test sets. It does no
// cryptography and is never exported from the package.

import { CoreError, type CoreBootstrap, type CoreDecrypted, type CoreDevice, type CoreVerification, type CoreIdentity, type CorePrekeyHealth, type CoreSyncInput, type CoreToDevice, type CryptoCore } from "../../src/core.ts";
import { HYBRID_ROOM_ALGORITHM } from "../../src/driver.ts";
import type { RoomEncryptionSettings } from "../../src/port.ts";
import type { OutgoingRequest, RequestKind } from "../../src/transport.ts";

export class ScriptedCore implements CryptoCore {
    readonly userId: string;
    readonly deviceId: string;
    /** Every call, in order: "name" or "name:detail". */
    readonly log: string[] = [];
    stopped: string | null = null;

    /** Handed out by `outgoingRequests` until marked as sent. */
    queue: OutgoingRequest[] = [];
    /** Called whenever a request is marked as sent (to hand out the next one). */
    onMarked: (id: string, kind: RequestKind) => void = () => undefined;
    /** Each call to `getMissingSessions` takes the next one (null: nothing missing). */
    claims: (OutgoingRequest | null)[] = [];
    /** Each sync takes the next one: an error to throw, or the events to return. */
    syncs: (CoreError | readonly CoreToDevice[])[] = [];
    /** Blocks the sync until resolved. */
    syncGate: Promise<void> | null = null;
    /** Every sync input, in order (to see how a sync was sliced). */
    readonly syncInputs: CoreSyncInput[] = [];
    /** Called before each sync (its number, from 0, and its input); may throw or wait. */
    beforeSync: ((n: number, input: CoreSyncInput) => Promise<void> | void) | null = null;
    /** Called after each sync's processing (the machine's write done), before its answer; may throw (a stop then). */
    afterSync: ((n: number, input: CoreSyncInput) => Promise<void> | void) | null = null;
    /**
     * When set, a sync with no scripted answer answers each event through
     * this (the machine's processing of it), instead of nothing.
     */
    echo: ((event: Record<string, unknown>) => CoreToDevice) | null = null;
    rooms = new Map<string, RoomEncryptionSettings>();
    shareRequests: OutgoingRequest[] = [];
    shareErrors: CoreError[] = [];
    encryptErrors: CoreError[] = [];
    decrypt: (room: string, event: string, attempt: number) => CoreDecrypted = () => {
        throw new CoreError("missing-key", "no key");
    };
    private decryptAttempts = 0;
    identities = new Map<string, CoreIdentity>();
    health: CorePrekeyHealth = { needsRetirement: false, waitingForUpload: false, waitingReports: 0, rotationHeldBack: null, lastError: null };
    bootstrap: CoreBootstrap | null = null;
    private ids = 0;

    constructor(userId = "@alice:test", deviceId = "ALICE") {
        this.userId = userId;
        this.deviceId = deviceId;
    }

    /** Logs the call (so a call reaching a stopped core is seen), then refuses it if stopped. */
    private alive(name: string): void {
        this.log.push(name);
        if (this.stopped) throw new CoreError("module-stopped", this.stopped);
    }

    request(kind: "keys-upload" | "keys-query" | "keys-claim", body: unknown = {}): OutgoingRequest {
        return { kind, id: `${kind}-${this.ids++}`, body: JSON.stringify(body) };
    }

    toDevice(eventType = "m.room.encrypted"): OutgoingRequest {
        const id = `to-device-${this.ids++}`;
        return { kind: "to-device", id, eventType, txnId: id, body: JSON.stringify({ messages: {} }) };
    }

    healthy(): boolean {
        return this.stopped === null;
    }
    stopReason(): string | null {
        return this.stopped;
    }
    /** The call a stop is attributed to (`stoppedIn`), set by whoever stops it. */
    stoppedCall: string | null = null;
    stoppedIn(): string | null {
        return this.stopped ? this.stoppedCall : null;
    }
    async identityKeys() {
        this.alive("identityKeys");
        return { ed25519: "ed", curve25519: "curve" };
    }
    async close(): Promise<void> {
        this.alive("close");
    }
    async receiveSyncChanges(input: CoreSyncInput): Promise<readonly CoreToDevice[]> {
        this.alive(`receiveSyncChanges:${input.toDevice.length}`);
        this.syncInputs.push(input);
        if (this.beforeSync) await this.beforeSync(this.syncInputs.length - 1, input);
        if (this.syncGate) await this.syncGate;
        const echo = this.echo;
        const next = this.syncs.shift() ?? (echo ? input.toDevice.map((e) => echo(e as Record<string, unknown>)) : []);
        if (next instanceof CoreError) throw next;
        if (this.afterSync) await this.afterSync(this.syncInputs.length - 1, input);
        return next;
    }
    async outgoingRequests(): Promise<readonly OutgoingRequest[]> {
        this.alive("outgoingRequests");
        return [...this.queue];
    }
    async markRequestAsSent(id: string, kind: RequestKind): Promise<void> {
        this.alive(`markRequestAsSent:${id}`);
        this.queue = this.queue.filter((r) => r.id !== id);
        // As the release binding: an answer to a query of our own keys that shows another identity than the
        // one whose keys are held makes the machine let go of them (opt-in: `ownAnswerDiscards`).
        if (this.ownAnswerDiscards && this.ownQueries.delete(id)) {
            const server = this.identities.get(this.userId);
            if (this.heldMaster !== null && server?.masterKey !== this.heldMaster) this.heldMaster = null;
        }
        this.onMarked(id, kind);
    }
    /** Model the machine discarding held keys on an own-keys answer that shows another identity. */
    ownAnswerDiscards = false;
    private readonly ownQueries = new Set<string>();
    /** Called when users are tracked (to queue their key query, as the machine does). */
    onTrack: (users: readonly string[]) => void = () => undefined;
    async updateTrackedUsers(users: readonly string[]): Promise<void> {
        this.alive(`updateTrackedUsers:${users.join(",")}`);
        this.onTrack(users);
    }
    async queryKeysForUsers(users: readonly string[]): Promise<OutgoingRequest> {
        this.alive(`queryKeysForUsers:${users.join(",")}`);
        const r = this.request("keys-query", { device_keys: Object.fromEntries(users.map((u) => [u, []])) });
        if (users.includes(this.userId) && r.id) this.ownQueries.add(r.id);
        return r;
    }
    async getMissingSessions(): Promise<OutgoingRequest | null> {
        this.alive("getMissingSessions");
        return this.claims.shift() ?? null;
    }
    async setRoomEncryption(roomId: string, settings: RoomEncryptionSettings): Promise<void> {
        this.alive(`setRoomEncryption:${roomId}`);
        if (this.rooms.has(roomId)) throw new CoreError("settings-written", "the new settings would cause a downgrade of encryption security");
        this.rooms.set(roomId, { ...settings, algorithm: HYBRID_ROOM_ALGORITHM });
    }
    async getRoomEncryption(roomId: string): Promise<RoomEncryptionSettings | null> {
        this.alive(`getRoomEncryption:${roomId}`);
        return this.rooms.get(roomId) ?? null;
    }
    /** The settings each share was given. */
    readonly shareSettings: RoomEncryptionSettings[] = [];
    /** Blocks each share until resolved (to hold one in flight). */
    shareGate: (() => Promise<void>) | null = null;
    async shareRoomKey(roomId: string, _users: readonly string[], settings: RoomEncryptionSettings): Promise<readonly OutgoingRequest[]> {
        this.alive(`shareRoomKey:${roomId}`);
        this.shareSettings.push(settings);
        if (this.shareGate) await this.shareGate();
        const e = this.shareErrors.shift();
        if (e) throw e;
        return this.shareRequests.map((r) => ({ ...r, id: `${r.id}-${this.ids++}` }) as OutgoingRequest);
    }
    async encryptRoomEvent(roomId: string, type: string, content: string): Promise<string> {
        this.alive(`encryptRoomEvent:${roomId}`);
        const e = this.encryptErrors.shift();
        if (e) throw e;
        return JSON.stringify({ algorithm: HYBRID_ROOM_ALGORITHM, scripted: { type, content } });
    }
    async discardRoomKey(roomId: string): Promise<void> {
        this.alive(`discardRoomKey:${roomId}`);
    }
    async decryptRoomEvent(roomId: string, event: string): Promise<CoreDecrypted> {
        this.alive(`decryptRoomEvent:${roomId}`);
        return this.decrypt(roomId, event, this.decryptAttempts++);
    }
    async identity(userId: string): Promise<CoreIdentity | null> {
        this.alive(`identity:${userId}`);
        return this.identities.get(userId) ?? null;
    }
    async pinIdentity(userId: string): Promise<void> {
        this.alive(`pinIdentity:${userId}`);
        const id = this.identities.get(userId);
        if (id) this.identities.set(userId, { ...id, needsApproval: false });
    }
    async withdrawVerification(userId: string): Promise<void> {
        this.alive(`withdrawVerification:${userId}`);
        const id = this.identities.get(userId);
        if (id) this.identities.set(userId, { ...id, verificationViolation: false, verified: false });
    }
    /** Whether this device's keys carry its owner's signature (as the server reports them). */
    deviceSigned = false;
    async devices(userId: string): Promise<CoreDevice[]> {
        this.alive(`devices:${userId}`);
        if (userId !== this.userId || !this.deviceSigned) return [];
        return [{ deviceId: this.deviceId, displayName: null, signedByOwner: true, verified: true, blacklisted: false }];
    }
    /** The master key whose private keys this machine holds (all three), as the machine stores them; null: none. */
    heldMaster: string | null = null;
    async crossSigningStatus() {
        this.alive("crossSigningStatus");
        const held = this.heldMaster !== null;
        return { hasMaster: held, hasSelfSigning: held, hasUserSigning: held };
    }
    /** Called while the identity is made (to start something else meanwhile). */
    beforeBootstrap: (() => Promise<void>) | null = null;
    /** As the machine: keys held are reused; otherwise the scripted bootstrap's keys are made (and held). */
    async bootstrapCrossSigning(): Promise<CoreBootstrap> {
        this.alive("bootstrapCrossSigning");
        if (this.beforeBootstrap) await this.beforeBootstrap();
        if (!this.bootstrap) throw new CoreError("failed", "no bootstrap scripted");
        if (this.heldMaster !== null) return { ...this.bootstrap, signingKeys: { ...this.bootstrap.signingKeys, body: signingKeysBody(this.heldMaster) } };
        const made = masterIn(this.bootstrap.signingKeys.body);
        if (made !== null) this.heldMaster = made;
        return this.bootstrap;
    }
    async requestMissingSecrets(): Promise<boolean> {
        this.alive("requestMissingSecrets");
        return false;
    }
    async requestVerification(userId: string, deviceId: string): Promise<{ readonly flowId: string; readonly request: OutgoingRequest }> {
        this.alive("requestVerification");
        const flowId = `flow-${this.ids++}`;
        this.flowStates.set(flowId, { flowId, otherUserId: userId, otherDeviceId: deviceId || null, weStarted: true, phase: "requested", emoji: null, qrCode: null, cancelReason: null });
        return { flowId, request: this.toDevice("m.key.verification.request") };
    }
    /** Flows the machine reports (by flow id); none unless a test scripts one. */
    readonly flowStates = new Map<string, CoreVerification>();
    async verification(_userId: string, flowId: string): Promise<CoreVerification | null> {
        this.alive("verification");
        return this.flowStates.get(flowId) ?? null;
    }
    async acceptVerification() {
        this.alive("acceptVerification");
        return null;
    }
    async startSas() {
        this.alive("startSas");
        return null;
    }
    async acceptSas() {
        this.alive("acceptSas");
        return null;
    }
    async confirmSas() {
        this.alive("confirmSas");
        return [];
    }
    async cancelVerification(_userId: string, flowId: string): Promise<OutgoingRequest | null> {
        this.alive(`cancelVerification:${flowId}`);
        const flow = this.flowStates.get(flowId);
        if (!flow) return null;
        this.flowStates.set(flowId, { ...flow, phase: "cancelled", cancelReason: "m.user" });
        return this.toDevice("m.key.verification.cancel");
    }
    async showQrCode() {
        this.alive("showQrCode");
        return false;
    }
    async scanQrCode() {
        this.alive("scanQrCode");
        return null;
    }
    async confirmQrScanned() {
        this.alive("confirmQrScanned");
        return [];
    }
    async prekeyHealth(): Promise<CorePrekeyHealth> {
        this.alive("prekeyHealth");
        return this.health;
    }
    async retireAfterRestore(force: boolean): Promise<void> {
        this.alive(`retireAfterRestore:${force}`);
        this.health = { ...this.health, needsRetirement: false };
    }

    calls(prefix: string): number {
        return this.log.filter((l) => l === prefix || l.startsWith(`${prefix}:`)).length;
    }
}

/** A decryption result for the scripted core. */
export function decrypted(sessionId: string, messageIndex: number, sender = "@bob:test"): CoreDecrypted {
    const none = { color: "none" as const, code: null, message: null };
    return {
        event: { type: "m.room.message", content: { body: `message ${messageIndex}` } },
        sender,
        senderDevice: "BOB",
        algorithm: HYBRID_ROOM_ALGORITHM,
        trust: "unverified",
        shieldStrict: none,
        shieldLax: none,
        sessionId,
        messageIndex,
    };
}

/** A promise and its resolver. */
export function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve = () => undefined as void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
}

/** A signing-keys upload's body naming this master key (as the machine's does). */
export function signingKeysBody(master: string): string {
    return JSON.stringify({ master_key: { user_id: "@alice:test", usage: ["master"], keys: { [`ed25519:${master}`]: master } } });
}

function masterIn(body: string): string | null {
    try {
        const keys = (JSON.parse(body) as { master_key?: { keys?: Record<string, string> } }).master_key?.keys ?? {};
        return Object.values(keys)[0] ?? null;
    } catch {
        return null;
    }
}

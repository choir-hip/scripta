// A TEST DOUBLE. NOT ENCRYPTION. `FakeCore` implements `CryptoCore` with no
// cryptography at all: every "ciphertext" it writes is the plaintext in a
// field named NOT_ENCRYPTED_FIELD, every "key" and "signature" a labelled
// random string. It exists so the chat client (S5) can be built and tested
// before, and independently of, the WebAssembly build, against the same
// driver (`FakeCrypto` = the real driver over this core), so the port's
// contract is the real one: trust states, replay verdicts, unsupported
// rooms, identity changes blocking both ways, the 60-second hold,
// verification by emoji, cross-signing bootstrap, a module that stops.
//
// It speaks a plaintext imitation of the protocol over the client's own
// transport and syncs (key upload, query, signatures, to-device events), so
// two fakes talk through whatever homeserver (or fake of one) the client
// uses. It does not claim keys (there are no sessions to set up).

import { CoreError, type CoreBootstrap, type CoreDecrypted, type CoreDevice, type CoreIdentity, type CoreOpenParams, type CorePrekeyHealth, type CoreSyncInput, type CoreToDevice, type CoreVerification, type CryptoCore } from "../core.ts";
import { HOLD_MS } from "../driver.ts";
import type { RoomEncryptionSettings, SenderTrust, VerificationPhase } from "../port.ts";
import type { OutgoingRequest, RequestKind } from "../transport.ts";
import * as v from "../validate.ts";

/** The field that carries a "ciphertext"'s plaintext, named so nobody can mistake it for encryption. */
export const NOT_ENCRYPTED_FIELD = "chat_crypto_test_double_NOT_ENCRYPTED";
/**
 * The algorithm names the fake writes: its own, never the hybrid build's, so
 * nothing the fake writes can be taken for the real thing (and a fake and a
 * real client never share a room).
 */
export const FAKE_OLM_ALGORITHM = "x.test-double.not-encrypted.olm";
export const FAKE_ROOM_ALGORITHM = "x.test-double.not-encrypted.megolm";

const EMOJI: readonly [string, string][] = [
    ["🐶", "Dog"], ["🐱", "Cat"], ["🦁", "Lion"], ["🐎", "Horse"], ["🦄", "Unicorn"], ["🐷", "Pig"], ["🐘", "Elephant"], ["🐰", "Rabbit"],
    ["🐼", "Panda"], ["🐓", "Rooster"], ["🐧", "Penguin"], ["🐢", "Turtle"], ["🐟", "Fish"], ["🐙", "Octopus"], ["🦋", "Butterfly"], ["🌷", "Flower"],
];

interface Device {
    readonly deviceId: string;
    readonly key: string;
    readonly displayName: string | null;
    readonly signedBy: readonly string[];
}

interface Identity {
    master: string;
    selfSigning: string | null;
    /** What was pinned (first sight or acknowledged). */
    pinned: string;
    verified: boolean;
    /** Verified at some point, and changed since. */
    violation: boolean;
}

interface Inbound {
    readonly roomId: string;
    readonly sessionId: string;
    readonly sender: string;
    readonly senderDevice: string;
    /** Fixed at first use. */
    trust: SenderTrust | null;
}

interface Outbound {
    readonly sessionId: string;
    index: number;
    readonly sharedWith: Set<string>;
    shared: boolean;
    readonly pendingRequests: Set<string>;
    readonly createdAt: number;
}

interface Flow {
    readonly flowId: string;
    readonly otherUserId: string;
    otherDeviceId: string | null;
    readonly weStarted: boolean;
    phase: VerificationPhase;
    sasStartedByUs: boolean;
    weConfirmed: boolean;
    theyConfirmed: boolean;
    theirMaster: string | null;
    cancelReason: string | null;
}

interface Held {
    readonly event: Record<string, unknown>;
    readonly since: number;
}

/** Everything a fake "store" keeps: shared between opens of one store name in this realm, like a store on disk. */
export interface FakeStoreState {
    deviceKey: string;
    uploaded: boolean;
    tracked: Set<string>;
    dirty: Set<string>;
    devices: Map<string, Map<string, Device>>;
    identities: Map<string, Identity>;
    privateKeys: { master: string; selfSigning: string; userSigning: string } | null;
    rooms: Map<string, RoomEncryptionSettings>;
    outbound: Map<string, Outbound>;
    inbound: Map<string, Inbound>;
    held: Held[];
    seenToDevice: Set<string>;
    pending: Map<string, OutgoingRequest>;
    signedOurselves: boolean;
    health: CorePrekeyHealth;
}

/** What a test (or S5's tests) can make the fake do. */
export interface FakeControls {
    /** The next N syncs fail (as a refused store write would). */
    failSyncs: number;
    /** Makes the module stop at the next call (as a trap would). */
    stop(reason?: string): void;
    /** Overrides what prekey health reports. */
    setHealth(health: Partial<CorePrekeyHealth>): void;
    /** Moves the fake clock (for the 60-second hold). */
    advance(ms: number): void;
}

let counter = 0;
const fakeId = (label: string) => `${label}-${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function newFakeStore(): FakeStoreState {
    return {
        deviceKey: fakeId("fake-device-key"),
        uploaded: false,
        tracked: new Set(),
        dirty: new Set(),
        devices: new Map(),
        identities: new Map(),
        privateKeys: null,
        rooms: new Map(),
        outbound: new Map(),
        inbound: new Map(),
        held: [],
        seenToDevice: new Set(),
        pending: new Map(),
        signedOurselves: false,
        health: { needsRetirement: false, waitingForUpload: false, waitingReports: 0, rotationHeldBack: null, lastError: null },
    };
}

export class FakeCore implements CryptoCore {
    readonly userId: string;
    readonly deviceId: string;
    private readonly s: FakeStoreState;
    private readonly controls: { failSyncs: number; stopped: string | null; offset: number };
    private readonly flows = new Map<string, Flow>();
    private closed = false;

    constructor(params: CoreOpenParams, store: FakeStoreState, controls: { failSyncs: number; stopped: string | null; offset: number }) {
        this.userId = params.userId;
        this.deviceId = params.deviceId;
        this.s = store;
        this.controls = controls;
        this.s.tracked.add(this.userId);
    }

    private now(): number {
        return Date.now() + this.controls.offset;
    }

    private alive(): void {
        if (this.controls.stopped) throw new CoreError("module-stopped", this.controls.stopped);
        if (this.closed) throw new CoreError("failed", "closed");
    }

    healthy(): boolean {
        return this.controls.stopped === null;
    }

    stopReason(): string | null {
        return this.controls.stopped;
    }

    async identityKeys() {
        this.alive();
        return { ed25519: `${this.s.deviceKey}-ed25519`, curve25519: this.s.deviceKey };
    }

    async close(): Promise<void> {
        this.closed = true;
    }

    // ------------------------------------------------------------ requests

    private queue(r: OutgoingRequest): OutgoingRequest {
        if (r.id) this.s.pending.set(r.id, r);
        return r;
    }

    private toDevice(eventType: string, messages: Record<string, Record<string, unknown>>): OutgoingRequest {
        const id = fakeId("req");
        return { kind: "to-device", id, eventType, txnId: id, body: JSON.stringify({ messages }) };
    }

    private deviceKeys() {
        return {
            user_id: this.userId,
            device_id: this.deviceId,
            algorithms: [FAKE_OLM_ALGORITHM, FAKE_ROOM_ALGORITHM],
            keys: { [`ed25519:${this.deviceId}`]: `${this.s.deviceKey}-ed25519`, [`curve25519:${this.deviceId}`]: this.s.deviceKey },
            signatures: { [this.userId]: { [`ed25519:${this.deviceId}`]: "fake-signature-NOT-A-SIGNATURE" } },
            [NOT_ENCRYPTED_FIELD]: "test double: these are not keys",
        };
    }

    async outgoingRequests(): Promise<readonly OutgoingRequest[]> {
        this.alive();
        const out: OutgoingRequest[] = [...this.s.pending.values()].filter((r) => r.kind !== "keys-upload" && r.kind !== "keys-query");
        if (!this.s.uploaded) out.push(this.queue({ kind: "keys-upload", id: fakeId("upload"), body: JSON.stringify({ device_keys: this.deviceKeys(), one_time_keys: {} }) }));
        if (this.s.dirty.size > 0) {
            const device_keys = Object.fromEntries([...this.s.dirty].map((u) => [u, []]));
            out.push(this.queue({ kind: "keys-query", id: fakeId("query"), body: JSON.stringify({ device_keys }) }));
        }
        return out;
    }

    async markRequestAsSent(id: string, kind: RequestKind, responseBody: string): Promise<void> {
        this.alive();
        const r = this.s.pending.get(id);
        this.s.pending.delete(id);
        const body = JSON.parse(responseBody) as Record<string, unknown>;
        if (kind === "keys-upload") {
            this.s.uploaded = true;
            for (const r2 of [...this.s.pending.values()]) if (r2.kind === "keys-upload") this.s.pending.delete(r2.id);
        }
        if (kind === "keys-query" && r) {
            const asked = Object.keys((JSON.parse(r.body) as { device_keys: Record<string, unknown> }).device_keys);
            for (const u of asked) this.s.dirty.delete(u);
            this.learn(body);
        }
        if (kind === "to-device") {
            for (const o of this.s.outbound.values()) {
                if (o.pendingRequests.delete(id) && o.pendingRequests.size === 0) o.shared = true;
            }
        }
    }

    /** A key query's answer: devices, identities (pinned at first sight, changes flagged), signatures. */
    private learn(body: Record<string, unknown>): void {
        const deviceKeys = (body.device_keys ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
        const masters = (body.master_keys ?? {}) as Record<string, { keys?: Record<string, string> }>;
        const selfSigning = (body.self_signing_keys ?? {}) as Record<string, { keys?: Record<string, string> }>;
        for (const [user, devices] of Object.entries(deviceKeys)) {
            const master = masters[user] ? Object.values(masters[user].keys ?? {})[0] : undefined;
            const ssk = selfSigning[user] ? (Object.values(selfSigning[user].keys ?? {})[0] ?? null) : null;
            if (master) {
                const known = this.s.identities.get(user);
                if (!known) {
                    const own = user === this.userId && this.s.privateKeys?.master === master;
                    this.s.identities.set(user, { master, selfSigning: ssk, pinned: master, verified: own, violation: false });
                } else if (known.master !== master) {
                    known.violation = known.violation || known.verified;
                    known.verified = false;
                    known.master = master;
                    known.selfSigning = ssk;
                } else {
                    known.selfSigning = ssk;
                }
            }
            const map = new Map<string, Device>();
            for (const [deviceId, d] of Object.entries(devices)) {
                const keys = (d.keys ?? {}) as Record<string, string>;
                const sigs = ((d.signatures ?? {}) as Record<string, Record<string, string>>)[user] ?? {};
                map.set(deviceId, {
                    deviceId,
                    key: keys[`curve25519:${deviceId}`] ?? "",
                    displayName: typeof (d.unsigned as { device_display_name?: unknown } | undefined)?.device_display_name === "string" ? String((d.unsigned as { device_display_name: string }).device_display_name) : null,
                    signedBy: Object.keys(sigs).map((k) => k.replace(/^ed25519:/, "")),
                });
            }
            this.s.devices.set(user, map);
        }
    }

    async updateTrackedUsers(users: readonly string[]): Promise<void> {
        this.alive();
        for (const u of users) {
            if (!this.s.tracked.has(u)) this.s.dirty.add(u);
            this.s.tracked.add(u);
        }
    }

    async queryKeysForUsers(users: readonly string[]): Promise<OutgoingRequest> {
        this.alive();
        for (const u of users) this.s.dirty.add(u);
        return this.queue({ kind: "keys-query", id: fakeId("query"), body: JSON.stringify({ device_keys: Object.fromEntries(users.map((u) => [u, []])) }) });
    }

    async getMissingSessions(): Promise<OutgoingRequest | null> {
        this.alive();
        return null;
    }

    // ------------------------------------------------------------ trust

    private identityChanged(user: string): boolean {
        const id = this.s.identities.get(user);
        return Boolean(id && (id.violation || id.master !== id.pinned));
    }

    private ownVerified(): boolean {
        const own = this.s.identities.get(this.userId);
        return Boolean(own && own.verified && !this.identityChanged(this.userId));
    }

    /** The trust rule: signed by its owner's identity, and that identity ours and verified, or another's with no unacknowledged change. */
    private trusted(user: string, deviceId: string): boolean {
        const id = this.s.identities.get(user);
        const device = this.s.devices.get(user)?.get(deviceId);
        if (!id || !device || !id.selfSigning || !device.signedBy.includes(id.selfSigning)) return false;
        if (user === this.userId) return this.ownVerified();
        return !this.identityChanged(user);
    }

    // ------------------------------------------------------------ sync

    async receiveSyncChanges(input: CoreSyncInput): Promise<readonly CoreToDevice[]> {
        this.alive();
        if (this.controls.failSyncs > 0) {
            this.controls.failSyncs -= 1;
            throw new CoreError("failed", "the fake store refused the sync's write (test)");
        }
        for (const u of input.changed) if (this.s.tracked.has(u)) this.s.dirty.add(u);
        const out: CoreToDevice[] = [];
        // What the hold kept, first: taken once its sender passes the rule, dropped after 60 s.
        const held = this.s.held;
        this.s.held = [];
        for (const h of held) {
            const r = this.process(h.event, h.since);
            if (r) out.push(r);
        }
        for (const raw of input.toDevice) {
            const r = this.process(raw as Record<string, unknown>, this.now());
            if (r) out.push(r);
        }
        return out;
    }

    private process(event: Record<string, unknown>, since: number): CoreToDevice | null {
        const sender = String(event.sender);
        const type = String(event.type);
        const content = (v.isPlainObject(event.content) ? event.content : {}) as Record<string, unknown>;
        if (type !== "m.room.encrypted") {
            if (type.startsWith("m.key.verification.")) {
                // A request from a device we do not know is ignored, as the real machine does.
                if (type === "m.key.verification.request" && !this.s.devices.get(sender)?.has(String(content.from_device))) return { kind: "plaintext", event };
                this.onVerification(sender, type, content);
            }
            return { kind: "plaintext", event };
        }
        const payload = content[NOT_ENCRYPTED_FIELD] as { type?: string; content?: Record<string, unknown>; sender_device?: string; nonce?: string } | undefined;
        if (content.algorithm !== FAKE_OLM_ALGORITHM || !payload || typeof payload.sender_device !== "string") return { kind: "undecryptable", event };
        const nonce = String(payload.nonce);
        if (this.s.seenToDevice.has(nonce)) return { kind: "undecryptable", event };
        if (!this.trusted(sender, payload.sender_device)) {
            if (this.now() - since < HOLD_MS) {
                this.s.held.push({ event, since });
                this.s.dirty.add(sender);
                return null;
            }
            return { kind: "undecryptable", event };
        }
        this.s.seenToDevice.add(nonce);
        const inner = { sender, type: String(payload.type), content: payload.content ?? {} };
        if (inner.type === "m.room_key") {
            const c = inner.content;
            const key = `${String(c.room_id)}|${String(c.session_id)}`;
            if (!this.s.inbound.has(key)) {
                this.s.inbound.set(key, { roomId: String(c.room_id), sessionId: String(c.session_id), sender, senderDevice: payload.sender_device, trust: null });
            }
        }
        if (inner.type === "m.secret.request" && sender === this.userId && this.s.privateKeys) {
            const r = this.encryptedToDevice(sender, payload.sender_device, "m.secret.send", { request_id: inner.content.request_id, keys: this.s.privateKeys });
            this.queue(r);
        }
        if (inner.type === "m.secret.send" && sender === this.userId && !this.s.privateKeys) {
            const keys = inner.content.keys as { master: string; selfSigning: string; userSigning: string } | undefined;
            if (keys && keys.master === this.s.identities.get(this.userId)?.master) this.s.privateKeys = keys;
            return { kind: "decrypted", event: { ...inner, content: { request_id: inner.content.request_id } }, sender, senderDevice: payload.sender_device };
        }
        return { kind: "decrypted", event: inner, sender, senderDevice: payload.sender_device };
    }

    private encryptedToDevice(user: string, deviceId: string, type: string, content: Record<string, unknown>): OutgoingRequest {
        return this.toDevice("m.room.encrypted", {
            [user]: { [deviceId]: { algorithm: FAKE_OLM_ALGORITHM, [NOT_ENCRYPTED_FIELD]: { type, content, sender_device: this.deviceId, nonce: fakeId("nonce") } } },
        });
    }

    // ------------------------------------------------------------ rooms

    async setRoomEncryption(roomId: string, settings: RoomEncryptionSettings): Promise<void> {
        this.alive();
        const stored = this.s.rooms.get(roomId);
        if (stored && JSON.stringify(stored) !== JSON.stringify({ ...settings, algorithm: FAKE_ROOM_ALGORITHM })) {
            throw new CoreError("settings-written", "the new settings would cause a downgrade of encryption security");
        }
        this.s.rooms.set(roomId, { ...settings, algorithm: FAKE_ROOM_ALGORITHM });
    }

    async getRoomEncryption(roomId: string): Promise<RoomEncryptionSettings | null> {
        this.alive();
        return this.s.rooms.get(roomId) ?? null;
    }

    async shareRoomKey(roomId: string, users: readonly string[], settings: RoomEncryptionSettings): Promise<readonly OutgoingRequest[]> {
        this.alive();
        if (!this.s.privateKeys || !this.ownVerified()) throw new CoreError("cross-signing-not-set-up", "Encryption failed because cross-signing is not set up on your account");
        const changed = users.filter((u) => u !== this.userId && this.identityChanged(u));
        if (changed.length > 0) throw new CoreError("identity-changed", "one or more users that were verified have changed their identity");
        let o = this.s.outbound.get(roomId);
        const expired =
            o && ((settings.rotationPeriodMessages !== null && o.index >= settings.rotationPeriodMessages) || (settings.rotationPeriodMs !== null && this.now() - o.createdAt >= settings.rotationPeriodMs));
        const recipients: [string, string][] = [];
        for (const u of new Set([...users, this.userId])) {
            for (const d of this.s.devices.get(u)?.values() ?? []) {
                if (u === this.userId && d.deviceId === this.deviceId) continue;
                if (this.trusted(u, d.deviceId)) recipients.push([u, d.deviceId]);
            }
        }
        // A recipient gone (left, or no longer trusted) rotates the session, as upstream does.
        const gone = o && [...o.sharedWith].some((k) => !recipients.some(([u, d]) => `${u}|${d}` === k));
        if (!o || expired || gone) {
            o = { sessionId: fakeId("fake-session"), index: 0, sharedWith: new Set(), shared: false, pendingRequests: new Set(), createdAt: this.now() };
            this.s.outbound.set(roomId, o);
            this.s.inbound.set(`${roomId}|${o.sessionId}`, { roomId, sessionId: o.sessionId, sender: this.userId, senderDevice: this.deviceId, trust: null });
        }
        const requests: OutgoingRequest[] = [];
        for (const [u, d] of recipients) {
            const k = `${u}|${d}`;
            if (o.sharedWith.has(k)) continue;
            o.sharedWith.add(k);
            const r = this.encryptedToDevice(u, d, "m.room_key", { algorithm: FAKE_ROOM_ALGORITHM, room_id: roomId, session_id: o.sessionId, index: o.index });
            o.pendingRequests.add(r.id as string);
            requests.push(r);
        }
        if (o.pendingRequests.size === 0) o.shared = true;
        return requests;
    }

    async encryptRoomEvent(roomId: string, type: string, content: string): Promise<string> {
        this.alive();
        const o = this.s.outbound.get(roomId);
        if (!o || !o.shared) throw new CoreError("room-key-not-shared", "no room key was shared in this room: share first");
        const index = o.index++;
        return JSON.stringify({
            algorithm: FAKE_ROOM_ALGORITHM,
            session_id: o.sessionId,
            device_id: this.deviceId,
            fake_message_index: index,
            [NOT_ENCRYPTED_FIELD]: { type, content: JSON.parse(content) as unknown, room_id: roomId },
        });
    }

    async discardRoomKey(roomId: string): Promise<void> {
        this.alive();
        this.s.outbound.delete(roomId);
    }

    async decryptRoomEvent(roomId: string, eventText: string): Promise<CoreDecrypted> {
        this.alive();
        const event = JSON.parse(eventText) as Record<string, unknown>;
        const content = (event.content ?? {}) as Record<string, unknown>;
        if (content.algorithm !== FAKE_ROOM_ALGORITHM || !v.isPlainObject(content[NOT_ENCRYPTED_FIELD])) throw new CoreError("not-hybrid", "not labelled with the test double's room algorithm");
        const inbound = this.s.inbound.get(`${roomId}|${String(content.session_id)}`);
        if (!inbound) throw new CoreError("missing-key", "the room key is not here");
        if (inbound.sender !== event.sender) throw new CoreError("sender-mismatch", "the event's sender does not own the device that sent its room key");
        const plain = content[NOT_ENCRYPTED_FIELD] as { type: string; content: Record<string, unknown>; room_id: string };
        if (plain.room_id !== roomId) throw new CoreError("decryption-failed", "the event belongs to another room");
        inbound.trust ??= this.trustOf(inbound.sender, inbound.senderDevice);
        const red = { color: "red" as const, code: "fake", message: "test double" };
        const none = { color: "none" as const, code: null, message: null };
        return {
            event: { type: plain.type, content: plain.content, room_id: roomId },
            sender: inbound.sender,
            senderDevice: inbound.senderDevice,
            algorithm: FAKE_ROOM_ALGORITHM,
            trust: inbound.trust,
            shieldStrict: inbound.trust === "verified" ? none : red,
            shieldLax: inbound.trust === "verified" || inbound.trust === "unverified" ? none : red,
            sessionId: inbound.sessionId,
            messageIndex: Number(content.fake_message_index),
        };
    }

    private trustOf(user: string, deviceId: string): SenderTrust {
        if (user === this.userId && deviceId === this.deviceId) return this.ownVerified() ? "verified" : "unverified";
        const id = this.s.identities.get(user);
        const device = this.s.devices.get(user)?.get(deviceId);
        if (!device) return "unknown-device";
        if (!id || !id.selfSigning || !device.signedBy.includes(id.selfSigning)) return "unsigned-device";
        if (id.violation) return "identity-changed";
        if (user === this.userId) return this.ownVerified() ? "verified" : "unverified";
        return id.verified ? "verified" : "unverified";
    }

    // ------------------------------------------------------------ identities

    async identity(userId: string): Promise<CoreIdentity | null> {
        this.alive();
        const id = this.s.identities.get(userId);
        if (!id) return null;
        const own = userId === this.userId;
        return { own, masterKey: id.master, verified: own ? this.ownVerified() : id.verified, needsApproval: !own && id.master !== id.pinned && !id.violation, verificationViolation: !own && id.violation };
    }

    async pinIdentity(userId: string): Promise<void> {
        this.alive();
        const id = this.s.identities.get(userId);
        if (!id) throw new CoreError("failed", "no identity to pin");
        if (!id.violation) id.pinned = id.master;
    }

    async withdrawVerification(userId: string): Promise<void> {
        this.alive();
        const id = this.s.identities.get(userId);
        if (!id) throw new CoreError("failed", "no identity");
        id.violation = false;
        id.verified = false;
        id.pinned = id.master;
    }

    async devices(userId: string): Promise<readonly CoreDevice[]> {
        this.alive();
        const id = this.s.identities.get(userId);
        return [...(this.s.devices.get(userId)?.values() ?? [])].map((d) => {
            const signed = Boolean(id?.selfSigning && d.signedBy.includes(id.selfSigning));
            return { deviceId: d.deviceId, displayName: d.displayName, signedByOwner: signed, verified: signed && (userId === this.userId ? this.ownVerified() : Boolean(id?.verified)), blacklisted: false };
        });
    }

    async crossSigningStatus() {
        this.alive();
        const k = this.s.privateKeys;
        return { hasMaster: Boolean(k), hasSelfSigning: Boolean(k), hasUserSigning: Boolean(k) };
    }

    async bootstrapCrossSigning(): Promise<CoreBootstrap> {
        this.alive();
        this.s.privateKeys ??= { master: fakeId("fake-master-NOT-A-KEY"), selfSigning: fakeId("fake-ssk-NOT-A-KEY"), userSigning: fakeId("fake-usk-NOT-A-KEY") };
        const k = this.s.privateKeys;
        const identity = this.s.identities.get(this.userId);
        if (!identity || identity.master !== k.master) this.s.identities.set(this.userId, { master: k.master, selfSigning: k.selfSigning, pinned: k.master, verified: true, violation: false });
        const signed = { ...this.deviceKeys(), signatures: { [this.userId]: { [`ed25519:${k.selfSigning}`]: "fake-signature-NOT-A-SIGNATURE" } } };
        const key = (usage: string, value: string) => ({ user_id: this.userId, usage: [usage], keys: { [`ed25519:${value}`]: value }, [NOT_ENCRYPTED_FIELD]: "test double: not a key" });
        return {
            keysUpload: this.s.uploaded ? null : this.queue({ kind: "keys-upload", id: fakeId("upload"), body: JSON.stringify({ device_keys: this.deviceKeys(), one_time_keys: {} }) }),
            signingKeys: { kind: "signing-keys-upload", id: null, body: JSON.stringify({ master_key: key("master", k.master), self_signing_key: key("self_signing", k.selfSigning), user_signing_key: key("user_signing", k.userSigning) }) },
            signatures: { kind: "signature-upload", id: fakeId("sig"), body: JSON.stringify({ [this.userId]: { [this.deviceId]: signed } }) },
        };
    }

    async requestMissingSecrets(): Promise<boolean> {
        this.alive();
        if (this.s.privateKeys || !this.ownVerified()) return false;
        for (const d of this.s.devices.get(this.userId)?.values() ?? []) {
            if (d.deviceId !== this.deviceId && this.trusted(this.userId, d.deviceId)) this.queue(this.encryptedToDevice(this.userId, d.deviceId, "m.secret.request", { request_id: fakeId("secret") }));
        }
        return true;
    }

    // ------------------------------------------------------------ verification

    private emojiFor(flowId: string): { symbol: string; description: string }[] {
        let h = 0;
        for (const c of flowId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
        return Array.from({ length: 7 }, (_, i) => {
            const [symbol, description] = EMOJI[(h >>> (i * 4)) % EMOJI.length] as [string, string];
            return { symbol, description };
        });
    }

    private sendVerification(flow: Flow, type: string, extra: Record<string, unknown>): OutgoingRequest {
        const target = flow.otherDeviceId ?? "*";
        return this.toDevice(type, { [flow.otherUserId]: { [target]: { transaction_id: flow.flowId, from_device: this.deviceId, ...extra } } });
    }

    private onVerification(sender: string, type: string, content: Record<string, unknown>): void {
        const flowId = String(content.transaction_id);
        const from = typeof content.from_device === "string" ? content.from_device : null;
        const flow = this.flows.get(flowId);
        if (type === "m.key.verification.request") {
            if (sender === this.userId && from === this.deviceId) return;
            if (!flow) this.flows.set(flowId, { flowId, otherUserId: sender, otherDeviceId: from, weStarted: false, phase: "incoming", sasStartedByUs: false, weConfirmed: false, theyConfirmed: false, theirMaster: null, cancelReason: null });
            return;
        }
        if (!flow || flow.phase === "cancelled" || flow.phase === "done") return;
        if (from && flow.otherDeviceId === null) flow.otherDeviceId = from;
        if (from && flow.otherDeviceId !== from) return;
        switch (type) {
            case "m.key.verification.ready":
                if (flow.phase === "requested") flow.phase = "ready";
                break;
            case "m.key.verification.start":
                if (flow.phase === "ready") flow.phase = "sas-incoming";
                break;
            case "m.key.verification.accept":
                if (flow.phase === "sas-started") flow.phase = "emoji";
                break;
            case "m.key.verification.mac":
                flow.theyConfirmed = true;
                flow.theirMaster = typeof content.master_key === "string" ? content.master_key : null;
                this.finish(flow);
                break;
            case "m.key.verification.cancel":
                flow.phase = "cancelled";
                flow.cancelReason = typeof content.code === "string" ? content.code : "m.unknown";
                break;
        }
    }

    private finish(flow: Flow): void {
        if (!flow.weConfirmed || !flow.theyConfirmed) return;
        flow.phase = "done";
        const id = this.s.identities.get(flow.otherUserId);
        if (!id || flow.theirMaster !== id.master) return;
        if (flow.otherUserId === this.userId) {
            // Our own identity, matched: verified here; with its keys, sign the other device.
            id.verified = true;
            if (this.s.privateKeys && flow.otherDeviceId) {
                const d = this.s.devices.get(this.userId)?.get(flow.otherDeviceId);
                if (d) {
                    this.queue({
                        kind: "signature-upload",
                        id: fakeId("sig"),
                        body: JSON.stringify({ [this.userId]: { [d.deviceId]: { user_id: this.userId, device_id: d.deviceId, signatures: { [this.userId]: { [`ed25519:${this.s.privateKeys.selfSigning}`]: "fake-signature-NOT-A-SIGNATURE" } } } } }),
                    });
                }
            }
        } else {
            id.verified = true;
            id.violation = false;
            id.pinned = id.master;
        }
    }

    async requestVerification(userId: string, deviceId: string): Promise<{ readonly flowId: string; readonly request: OutgoingRequest }> {
        this.alive();
        const flowId = fakeId("flow");
        const flow: Flow = { flowId, otherUserId: userId, otherDeviceId: deviceId === "" ? null : deviceId, weStarted: true, phase: "requested", sasStartedByUs: false, weConfirmed: false, theyConfirmed: false, theirMaster: null, cancelReason: null };
        this.flows.set(flowId, flow);
        return { flowId, request: this.sendVerification(flow, "m.key.verification.request", { methods: ["m.sas.v1"], timestamp: this.now() }) };
    }

    async verification(_userId: string, flowId: string): Promise<CoreVerification | null> {
        this.alive();
        const f = this.flows.get(flowId);
        if (!f) return null;
        return {
            flowId,
            otherUserId: f.otherUserId,
            otherDeviceId: f.otherDeviceId,
            weStarted: f.weStarted,
            phase: f.phase,
            emoji: f.phase === "emoji" || f.phase === "confirmed" ? this.emojiFor(flowId) : null,
            qrCode: null,
            cancelReason: f.cancelReason,
        };
    }

    private flow(flowId: string): Flow {
        const f = this.flows.get(flowId);
        if (!f) throw new CoreError("unknown-verification", "no verification with this id");
        return f;
    }

    async acceptVerification(_userId: string, flowId: string): Promise<OutgoingRequest | null> {
        this.alive();
        const f = this.flow(flowId);
        f.phase = "ready";
        return this.sendVerification(f, "m.key.verification.ready", { methods: ["m.sas.v1"] });
    }

    async startSas(_userId: string, flowId: string): Promise<OutgoingRequest | null> {
        this.alive();
        const f = this.flow(flowId);
        f.phase = "sas-started";
        f.sasStartedByUs = true;
        return this.sendVerification(f, "m.key.verification.start", { method: "m.sas.v1" });
    }

    async acceptSas(_userId: string, flowId: string): Promise<OutgoingRequest | null> {
        this.alive();
        const f = this.flow(flowId);
        f.phase = "emoji";
        return this.sendVerification(f, "m.key.verification.accept", {});
    }

    async confirmSas(_userId: string, flowId: string): Promise<readonly OutgoingRequest[]> {
        this.alive();
        const f = this.flow(flowId);
        f.weConfirmed = true;
        f.phase = "confirmed";
        const ours = this.s.identities.get(this.userId)?.master ?? null;
        const r = this.sendVerification(f, "m.key.verification.mac", { master_key: ours });
        this.finish(f);
        return [r];
    }

    async cancelVerification(_userId: string, flowId: string, code: string | null): Promise<OutgoingRequest | null> {
        this.alive();
        const f = this.flow(flowId);
        f.phase = "cancelled";
        f.cancelReason = code ?? "m.user";
        return this.sendVerification(f, "m.key.verification.cancel", { code: code ?? "m.user", reason: "cancelled" });
    }

    // The fake has no QR codes: it offers emoji comparison only, so a ready flow cannot show one.
    async showQrCode(): Promise<boolean> {
        this.alive();
        return false;
    }

    async scanQrCode(): Promise<OutgoingRequest | null> {
        this.alive();
        throw new CoreError("unknown-verification", "the test double has no QR verification");
    }

    async confirmQrScanned(): Promise<readonly OutgoingRequest[]> {
        this.alive();
        throw new CoreError("unknown-verification", "the test double has no QR verification");
    }

    // ------------------------------------------------------------ prekeys

    async prekeyHealth(): Promise<CorePrekeyHealth> {
        this.alive();
        return { ...this.s.health, waitingForUpload: this.s.health.waitingForUpload || !this.s.uploaded };
    }

    async retireAfterRestore(force: boolean): Promise<void> {
        this.alive();
        if (!force && !this.s.health.needsRetirement) throw new CoreError("retirement-not-needed", "health does not report needsRetirement");
        if (!this.s.uploaded) throw new CoreError("keys-waiting-for-upload", "keys wait for upload");
        this.s.health = { ...this.s.health, needsRetirement: false };
        this.s.uploaded = false;
    }
}

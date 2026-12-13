// A test double of the crypto port's part the chat client calls
// (`ChatCryptoPort`), written to the port's documented contract
// (packages/chat-crypto/README.md and src/port.ts), with no cryptography.
// Its "ciphertext" is an opaque counter: the plaintext is kept in this
// object, never in what it hands out, so a test can scan every request body
// and the client's store for plaintext.
//
// What it keeps of the contract:
// - Sync position: one released position; a sync whose `since` is not it
//   answers `sync-out-of-order` (with `expectedSince`), except the same sync
//   again (same since, same contents), which answers the stored result with
//   `fromStore: true` (an initial sync too). An initial sync (`since: null`)
//   is otherwise always accepted. A failed sync (`sync-failed`,
//   `storage-failed`, `module-stopped`, `sync-unprocessable`) must be fed
//   again (same since) or start over. Single flight: a second sync while one
//   runs answers `sync-in-flight` (and is recorded as a violation).
// - The identity gate: `prepareRoom` and `encryptRoomEvent` refuse with
//   `own-identity-not-ready` while `ownIdentity` names a reason, and with
//   `identity-needs-acknowledgement` while a member's changed identity is
//   not acknowledged (`changeIdentity`, `acknowledge`).
// - A ciphertext decrypts only in the room it was made for.
// - Room settings written once; another algorithm unsupported for good.
// - Replay records per (session, index): `same` for the same event,
//   `replay` for another, `earlierThanFirstSeen` by origin_server_ts.
// - `missing-key` until the session's key "arrives" (`deliverKey`), which
//   the next sync reports in `roomKeys`.

import type {
    ChatCryptoPort,
    CryptoError,
    CryptoErrorCode,
    OwnIdentityNotReadyReason,
    CryptoEvent,
    DecryptInput,
    DecryptOutcome,
    EncryptInput,
    EncryptedContent,
    PrepareOutcome,
    Result,
    RoomEncryptionContent,
    RoomEncryptionOutcome,
    RoomKeyArrival,
    SenderTrust,
    SyncInput,
    SyncOutput,
} from "@/app/lib/chat/cryptoPortTypes";

export const HYBRID = "x.test.hybrid-room";
export const OTHER_ALGORITHM = "m.megolm.v1.aes-sha2";

type Method = keyof ChatCryptoPort;

/** An error variant without its log message: every field the real one has, typed. */
export type PortErrorFields = CryptoError extends infer E ? (E extends CryptoError ? Omit<E, "message"> : never) : never;

/** A port error as the real port answers it (a log message added). */
export function portError(fields: PortErrorFields): CryptoError {
    return { ...fields, message: `${fields.code} (double)` };
}

/** One well-formed error of every code (for tables over all codes). */
export const SAMPLE_ERRORS: { readonly [C in CryptoErrorCode]: Extract<CryptoError, { code: C }> } = {
    "module-stopped": { code: "module-stopped", message: "m", restartRealm: true },
    "not-open": { code: "not-open", message: "m" },
    "already-open": { code: "already-open", message: "m" },
    "store-in-use": { code: "store-in-use", message: "m" },
    "invalid-argument": { code: "invalid-argument", message: "m", argument: "x" },
    "sync-in-flight": { code: "sync-in-flight", message: "m" },
    "sync-out-of-order": { code: "sync-out-of-order", message: "m", expectedSince: "x" },
    "sync-failed": { code: "sync-failed", message: "m" },
    "sync-unprocessable": { code: "sync-unprocessable", message: "m" },
    "transport-failed": { code: "transport-failed", message: "m", retryable: true, request: "keys-query" },
    "room-not-encrypted": { code: "room-not-encrypted", message: "m" },
    "room-unsupported": { code: "room-unsupported", message: "m", algorithm: null },
    "identity-needs-acknowledgement": { code: "identity-needs-acknowledgement", message: "m", users: ["@u:hs"] },
    "own-identity-not-ready": { code: "own-identity-not-ready", message: "m", reason: "device-not-verified" },
    "room-key-not-shared": { code: "room-key-not-shared", message: "m" },
    "claims-did-not-settle": { code: "claims-did-not-settle", message: "m" },
    "retirement-not-needed": { code: "retirement-not-needed", message: "m" },
    "keys-waiting-for-upload": { code: "keys-waiting-for-upload", message: "m" },
    "unknown-verification": { code: "unknown-verification", message: "m" },
    "verification-step-refused": { code: "verification-step-refused", message: "m", phase: "requested" },
    "identity-exists": { code: "identity-exists", message: "m" },
    "unknown-identity": { code: "unknown-identity", message: "m" },
    "recipient-refused": { code: "recipient-refused", message: "m" },
    "storage-failed": { code: "storage-failed", message: "m" },
    "store-deleted": { code: "store-deleted", message: "m" },
    "store-unavailable": { code: "store-unavailable", message: "m" },
    "store-incomplete": { code: "store-incomplete", message: "m" },
    "wrong-passphrase": { code: "wrong-passphrase", message: "m" },
    "read-only": { code: "read-only", message: "m" },
    "protocol-mismatch": { code: "protocol-mismatch", message: "m", expected: 1, received: null },
    internal: { code: "internal", message: "m" },
};

interface Plain {
    readonly roomId: string;
    readonly type: string;
    readonly content: Record<string, unknown>;
    readonly sessionId: string;
    readonly index: number;
    readonly sender: string;
    readonly deviceId: string | null;
}

interface Deferred {
    readonly promise: Promise<void>;
    release(): void;
}

function deferred(): Deferred {
    let release = () => undefined as void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, release };
}

function digest(input: SyncInput): string {
    return JSON.stringify(input);
}

export class PortDouble implements ChatCryptoPort {
    /** Every call, in order: the method and its arguments (deep-copied). */
    readonly calls: Array<{ method: Method; args: unknown[] }> = [];
    /** Errors to answer, per method, in order (then the normal behaviour). */
    readonly errors: Partial<Record<Method, CryptoError[]>> = {};
    /** setRoomEncryption on a known room answers kept-stored instead of unchanged. */
    keptStored = false;
    /** Decryptions answer that the replay record could not be written. */
    notRecorded = false;
    /** Why this device cannot send yet (null: it can). */
    ownIdentity: OwnIdentityNotReadyReason | null = null;
    readonly #unacknowledged = new Set<string>();
    /** Contract violations seen (a test asserts none). */
    readonly violations: string[] = [];

    released: string | null = null;
    #failedSince: string | null | undefined = undefined;
    #last: { since: string | null; digest: string; output: SyncOutput } | null = null;
    #inFlight = false;

    readonly rooms = new Map<string, { algorithm: string } | "unsupported">();
    readonly #plain = new Map<string, Plain>();
    readonly #sessions = new Map<string, { id: string; index: number }>();
    readonly #keysHere = new Set<string>();
    readonly #records = new Map<string, { eventId: string; ts: number | null; plain: Plain }>();
    #nextKeys: RoomKeyArrival[] = [];
    #counter = 0;
    /** What the next successful sync reports beside the room keys. */
    nextOutput: Partial<Pick<SyncOutput, "possiblyProcessedToDevice" | "droppedToDevice" | "followUpError" | "toDevice">> = {};
    readonly events: CryptoEvent[] = [];
    trust: SenderTrust = "unverified";
    /** Sessions whose index past this reads `unverifiable`. */
    unverifiableFrom = Number.MAX_SAFE_INTEGER;
    readonly #holds = new Map<Method, Deferred[]>();

    /** The next call of `method` waits until the returned function is called. */
    hold(method: Method): () => void {
        const d = deferred();
        this.#holds.set(method, [...(this.#holds.get(method) ?? []), d]);
        return () => d.release();
    }

    held(method: Method): boolean {
        return (this.#holds.get(method)?.length ?? 0) > 0;
    }

    async #enter(method: Method, args: unknown[]): Promise<CryptoError | null> {
        this.calls.push({ method, args: JSON.parse(JSON.stringify(args)) as unknown[] });
        const hold = this.#holds.get(method)?.shift();
        if (hold) await hold.promise;
        return this.errors[method]?.shift() ?? null;
    }

    callsOf(method: Method): unknown[][] {
        return this.calls.filter((c) => c.method === method).map((c) => c.args);
    }

    // ------------------------------------------------------------ sync

    async receiveSync(sync: SyncInput): Promise<Result<SyncOutput>> {
        if (this.#inFlight) {
            this.violations.push("two syncs at once");
            return { ok: false, error: portError({ code: "sync-in-flight" }) };
        }
        this.#inFlight = true;
        try {
            const scripted = await this.#enter("receiveSync", [sync]);
            if (scripted) {
                if (scripted.code === "sync-failed" || scripted.code === "storage-failed" || scripted.code === "module-stopped" || scripted.code === "sync-unprocessable") this.#failedSince = sync.since;
                return { ok: false, error: scripted };
            }
            // The same sync again (an initial one too): the stored result.
            if (this.#last !== null && this.#last.since === sync.since && this.#last.digest === digest(sync)) {
                return { ok: true, value: { ...this.#last.output, fromStore: true } };
            }
            if (sync.since !== null) {
                if (this.#failedSince !== undefined && this.#failedSince !== sync.since) return { ok: false, error: portError({ code: "sync-out-of-order", expectedSince: this.#failedSince }) };
                if (this.#failedSince === undefined && sync.since !== this.released) return { ok: false, error: portError({ code: "sync-out-of-order", expectedSince: this.released }) };
            }
            for (const u of [...sync.deviceLists.changed, ...sync.deviceLists.left]) if (!/^@[^:]+:.+$/.test(u)) this.violations.push("a malformed user id reached the port");
            const output: SyncOutput = {
                nextBatch: sync.nextBatch,
                toDevice: this.nextOutput.toDevice ?? [],
                roomKeys: this.#nextKeys,
                undecryptableToDevice: 0,
                possiblyProcessedToDevice: this.nextOutput.possiblyProcessedToDevice ?? 0,
                droppedToDevice: this.nextOutput.droppedToDevice ?? { tooLarge: 0, malformed: 0, refused: 0, trapped: 0, details: [] },
                requests: { sent: 0, failed: 0, failedKinds: [], refusedRoomEvents: 0 },
                fromStore: false,
                followUpError: this.nextOutput.followUpError ?? null,
            };
            this.nextOutput = {};
            this.#nextKeys = [];
            this.released = sync.nextBatch;
            this.#failedSince = undefined;
            this.#last = { since: sync.since, digest: digest(sync), output };
            return { ok: true, value: output };
        } finally {
            this.#inFlight = false;
        }
    }

    // ------------------------------------------------------------ rooms

    async setRoomEncryption(roomId: string, content: RoomEncryptionContent): Promise<Result<RoomEncryptionOutcome>> {
        const scripted = await this.#enter("setRoomEncryption", [roomId, content]);
        if (scripted) return { ok: false, error: scripted };
        const current = this.rooms.get(roomId);
        if (current === "unsupported") return { ok: true, value: { status: "unsupported", algorithm: content.algorithm } };
        if (content.algorithm !== HYBRID || (current !== undefined && current.algorithm !== content.algorithm)) {
            this.rooms.set(roomId, "unsupported");
            return { ok: true, value: { status: "unsupported", algorithm: content.algorithm } };
        }
        if (current !== undefined) return { ok: true, value: this.keptStored ? { status: "kept-stored", stored: { algorithm: current.algorithm, rotationPeriodMs: null, rotationPeriodMessages: null } } : { status: "unchanged" } };
        this.rooms.set(roomId, { algorithm: content.algorithm });
        return { ok: true, value: { status: "stored" } };
    }

    #roomCheck(roomId: string): CryptoError | null {
        const room = this.rooms.get(roomId);
        if (room === undefined) return portError({ code: "room-not-encrypted" });
        if (room === "unsupported") return portError({ code: "room-unsupported", algorithm: null });
        return null;
    }

    /** The identity gate of the real driver, before a room key is shared. */
    #identityGate(members: readonly string[]): CryptoError | null {
        if (this.ownIdentity !== null) return portError({ code: "own-identity-not-ready", reason: this.ownIdentity });
        const changed = members.filter((u) => this.#unacknowledged.has(u));
        return changed.length > 0 ? portError({ code: "identity-needs-acknowledgement", users: changed }) : null;
    }

    /** A member's identity changed: sending to a room with them waits for `acknowledge`. */
    changeIdentity(userId: string): void {
        this.#unacknowledged.add(userId);
    }

    acknowledge(userId: string): void {
        this.#unacknowledged.delete(userId);
    }

    // ------------------------------------------------------------ room keys, as the real port shares them

    /** Each room's outbound room key and the users holding it. */
    readonly #outbound = new Map<string, { id: string; holders: Set<string> }>();
    readonly #left = new Set<string>();
    /** Every message encrypted: its room key and who held that key when it was used. */
    readonly encrypted: Array<{ roomId: string; sessionId: string; holders: string[] }> = [];

    /** A test says this user has left the room: a key shared with them from now on is a violation. */
    markLeft(roomId: string, userId: string): void {
        this.#left.add(`${roomId}|${userId}`);
    }

    /**
     * Shares the room key with `members`, as the real port does for both
     * `prepareRoom` and `encryptRoomEvent`: a holder missing from the list
     * rotates the key (a new one, shared with the list only); otherwise the
     * new members are added to the current key's holders.
     */
    #share(roomId: string, members: readonly string[], leftAtCall: readonly string[]): { id: string; holders: Set<string> } {
        const current = this.#outbound.get(roomId);
        let session = current;
        if (current === undefined || [...current.holders].some((u) => !members.includes(u))) {
            session = { id: `out-${roomId}-${this.#outbound.size}-${++this.#counter}`, holders: new Set() };
            this.#outbound.set(roomId, session);
        }
        const s = session as { id: string; holders: Set<string> };
        for (const u of leftAtCall) this.violations.push(`a room key went to ${u}, who had left when the call was made`);
        for (const u of members) s.holders.add(u);
        return s;
    }

    /** The users holding the room key a message (its encrypted content) was encrypted with. */
    holdersOf(content: unknown): string[] {
        const id = (content as { session_id?: unknown }).session_id;
        return this.encrypted.find((e) => e.sessionId === id)?.holders ?? [];
    }

    /** The users in `members` a test had marked as left when the call was made (the list is fixed then). */
    #leftIn(roomId: string, members: readonly string[]): string[] {
        return members.filter((u) => this.#left.has(`${roomId}|${u}`));
    }

    async prepareRoom(roomId: string, members: readonly string[]): Promise<Result<PrepareOutcome>> {
        const leftAtCall = this.#leftIn(roomId, members);
        const scripted = (await this.#enter("prepareRoom", [roomId, members])) ?? this.#roomCheck(roomId) ?? this.#identityGate(members);
        if (scripted) return { ok: false, error: scripted };
        this.#share(roomId, members, leftAtCall);
        return { ok: true, value: { claimRounds: 0, sharedWith: members.length } };
    }

    async encryptRoomEvent(input: EncryptInput): Promise<Result<EncryptedContent>> {
        const leftAtCall = this.#leftIn(input.roomId, input.members);
        const scripted = (await this.#enter("encryptRoomEvent", [input])) ?? this.#roomCheck(input.roomId) ?? this.#identityGate(input.members);
        if (scripted) return { ok: false, error: scripted };
        const session = this.#share(input.roomId, input.members, leftAtCall);
        this.encrypted.push({ roomId: input.roomId, sessionId: session.id, holders: [...session.holders] });
        return { ok: true, value: { type: "m.room.encrypted", content: this.encryptAs(input.roomId, "@self", input.type, input.content, true, session.id) } };
    }

    /** Ciphertext content for a message (another member's when `own` is false; its key is not here until `deliverKey`). */
    encryptAs(roomId: string, sender: string, type: string, content: Record<string, unknown>, own = false, sessionId: string | null = null, deviceId: string | null = "D"): Record<string, unknown> {
        const key = sessionId === null ? `${roomId}|${sender}` : `${roomId}|${sender}|${sessionId}`;
        const session = this.#sessions.get(key) ?? { id: sessionId ?? `sess-${this.#sessions.size + 1}`, index: 0 };
        this.#sessions.set(key, { ...session, index: session.index + 1 });
        const ciphertext = `opaque-${++this.#counter}`;
        this.#plain.set(ciphertext, { roomId, type, content: JSON.parse(JSON.stringify(content)) as Record<string, unknown>, sessionId: session.id, index: session.index, sender, deviceId });
        if (own) this.#keysHere.add(session.id);
        return { algorithm: HYBRID, ciphertext, session_id: session.id, sender_key: "k", device_id: deviceId ?? "D" };
    }

    /** The room key of `sessionId` arrives: reported in the next sync's `roomKeys`, decryptable from then on. */
    deliverKey(roomId: string, sessionId: string, sender = "@bob:hs.example"): void {
        this.#keysHere.add(sessionId);
        this.#nextKeys.push({ roomId, sessionId, sender });
    }

    async decryptRoomEvent(input: DecryptInput): Promise<Result<DecryptOutcome>> {
        const scripted = await this.#enter("decryptRoomEvent", [input]);
        if (scripted) return { ok: false, error: scripted };
        const event = input.event as { event_id: string; content: { ciphertext?: unknown }; origin_server_ts?: number };
        const plain = this.#plain.get(String(event.content.ciphertext));
        if (plain === undefined) return { ok: true, value: { kind: "undecryptable", eventId: event.event_id, reason: "failed", withheldCode: null } };
        // A ciphertext moved to another room: that room has no such session.
        if (plain.roomId !== input.roomId) return { ok: true, value: { kind: "undecryptable", eventId: event.event_id, reason: "missing-key", withheldCode: null } };
        if (!this.#keysHere.has(plain.sessionId)) return { ok: true, value: { kind: "undecryptable", eventId: event.event_id, reason: "missing-key", withheldCode: null } };
        const recordKey = `${plain.sessionId}|${plain.index}`;
        const record = this.#records.get(recordKey);
        const ts = typeof event.origin_server_ts === "number" ? event.origin_server_ts : null;
        if (record !== undefined && record.eventId !== event.event_id) {
            const earlier = ts !== null && record.ts !== null && ts < record.ts;
            return {
                ok: true,
                value: {
                    kind: "replay",
                    eventId: event.event_id,
                    sessionId: plain.sessionId,
                    messageIndex: plain.index,
                    firstSeenOriginServerTs: record.ts,
                    earlierThanFirstSeen: earlier,
                    earlierCopy: earlier ? { type: plain.type, content: plain.content, trust: this.trust } : null,
                },
            };
        }
        if (record === undefined && plain.index < this.unverifiableFrom) this.#records.set(recordKey, { eventId: event.event_id, ts, plain });
        return {
            ok: true,
            value: {
                kind: "decrypted",
                eventId: event.event_id,
                sender: plain.sender === "@self" ? String((input.event as { sender: string }).sender) : plain.sender,
                senderDevice: plain.deviceId,
                type: plain.type,
                content: plain.content,
                trust: this.trust,
                // As the real port: no warning only for a verified sender.
                shieldStrict: this.trust === "verified" ? { color: "none", code: null, message: null } : { color: "red", code: "UnverifiedIdentity", message: "unverified (double)" },
                shieldLax: { color: "none", code: null, message: null },
                sessionId: plain.sessionId,
                messageIndex: plain.index,
                replayCheck: this.notRecorded ? "not-recorded" : plain.index >= this.unverifiableFrom ? "unverifiable" : record === undefined ? "recorded" : "same",
            },
        };
    }

    /** The plaintexts this double knows (for scans: none of them may appear in a request body or the store). */
    plaintexts(): string[] {
        return [...this.#plain.values()].map((p) => JSON.stringify(p.content));
    }

    async takeEvents(): Promise<Result<readonly CryptoEvent[]>> {
        const scripted = await this.#enter("takeEvents", []);
        if (scripted) return { ok: false, error: scripted };
        return { ok: true, value: this.events.splice(0) };
    }
}

// The chat client's own store: the sync position with the room data of the
// same sync (one transaction), the rooms' state and timeline windows as
// ciphertext events and metadata, the outbox of encrypted messages not yet
// acknowledged (with their transaction ids), the filter id and `m.direct`.
//
// Never stored: plaintext (decrypted content lives in memory only, in
// client.ts; an unencrypted message's content is never kept at all; an
// unsent message's text is kept in memory only, design D.5 and H7), and
// tokens (the transport keeps them in private fields).
//
// One interface, two implementations: IndexedDB in the browser (its own
// database, named per account without the product's name), and memory for
// tests. Every record read back is checked; a record that fails the check
// is dropped, and dropping any room record also drops the position, so the
// client starts over with an initial sync rather than resume with a room
// missing.

import { isValidEmbedReplyRef } from "./embeds/replyLabel";
import { own, type JsonObject } from "./matrix/http";
import { isCount, isEventId, isRoomId, isToken, isTxnId, isUserId } from "./matrix/validate";
import type { EmbedReplyRef, StoreErrorCode } from "./model";
import { isMembership, isObject, LIMITS, MAX_AGENT_GRANT_AGENTS, type RoomRecord, type StoredEvent } from "./roomState";

/** The record format. A store written in another version is read as empty (the client syncs from the start). */
export const STORE_SCHEMA_VERSION = 2;
/** The IndexedDB version: object stores only. Record formats change with `STORE_SCHEMA_VERSION`. */
const IDB_VERSION = 1;

export interface Meta {
    readonly schema: number;
    readonly since: string | null;
    readonly filterId: string | null;
    /** The timeline limit the stored filter was made with. */
    readonly filterLimit: number;
    /** `m.direct`, as `[roomId, userId]` pairs. */
    readonly direct: ReadonlyArray<readonly [string, string]>;
}

/** An encrypted message waiting for the server's acknowledgement: ciphertext only. */
export interface OutboxRecord {
    readonly txnId: string;
    readonly roomId: string;
    /** Order of sending within the device (messages leave in the order typed). */
    readonly seq: number;
    /** The `m.room.encrypted` content `encryptRoomEvent` returned: sent as it is, again, on every retry. */
    readonly content: JsonObject;
    /** Optional reply target and pinned version preserved for pending/retry display across reload. */
    readonly replyTo?: EmbedReplyRef;
}

export interface Snapshot {
    readonly meta: Meta;
    readonly rooms: readonly RoomRecord[];
    readonly outbox: readonly OutboxRecord[];
}

export interface SyncCommit {
    readonly meta: Meta;
    readonly put: readonly RoomRecord[];
    readonly remove: readonly string[];
    /** An initial sync: every room record not in `put` goes. */
    readonly replaceAll: boolean;
}

export type StoreResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: StoreErrorCode };

export interface ClientStore {
    load(): Promise<StoreResult<Snapshot>>;
    /** The position and the rooms of one sync, together or not at all. */
    commit(commit: SyncCommit): Promise<StoreResult<null>>;
    putOutbox(record: OutboxRecord): Promise<StoreResult<null>>;
    deleteOutbox(txnId: string): Promise<StoreResult<null>>;
    /** Deletes everything (sign-out). */
    destroy(): Promise<StoreResult<null>>;
    /** After `closed`: usable again (the same client's queues survive). After `deleted`: refused. */
    reopen(): Promise<StoreResult<null>>;
}

export const DEFAULT_FILTER_LIMIT = 20;

export const emptyMeta = (): Meta => ({ schema: STORE_SCHEMA_VERSION, since: null, filterId: null, filterLimit: DEFAULT_FILTER_LIMIT, direct: [] });

/** The database name for an account: no product name, the user id percent-encoded (design C.2). */
export function clientStoreName(userId: string): string {
    return `chat-client:${encodeURIComponent(userId)}`;
}

// ---------------------------------------------------------------- checks on what is read back

const KINDS = new Set(["encrypted", "plaintext", "member", "redacted", "other"]);

function checkEvent(raw: unknown): raw is StoredEvent {
    if (!isObject(raw)) return false;
    const r = raw as Record<string, unknown>;
    if (!KINDS.has(r.k as string) || !isEventId(r.eventId) || !isUserId(r.sender)) return false;
    if (r.ts !== null && !isCount(r.ts, Number.MAX_SAFE_INTEGER)) return false;
    if (r.txnId !== null && !isTxnId(r.txnId)) return false;
    if (r.before !== null && !isToken(r.before)) return false;
    if (r.k === "encrypted") return isObject(r.raw) && (r.sessionId === null || typeof r.sessionId === "string");
    if (r.k === "member") return isUserId(r.userId) && isMembership(r.membership);
    if (r.k === "other") return typeof r.type === "string";
    return true;
}

const ENCRYPTION_STATUSES = new Set(["none", "pending", "hybrid", "unsupported"]);

function checkGrantEntry([owner, list]: [string, unknown]): boolean {
    return (
        isUserId(owner) &&
        Array.isArray(list) &&
        list.length <= MAX_AGENT_GRANT_AGENTS &&
        list.every(isUserId) &&
        new Set(list).size === list.length
    );
}

function checkPrincipalEntry([agent, p]: [string, unknown]): boolean {
    if (!isUserId(agent) || !isObject(p)) return false;
    const runtime = own(p, "runtime");
    return isUserId(own(p, "owner")) && (runtime === "private-agent" || runtime === "computer");
}

/** A room record read back, or null when it is not one this version wrote. */
export function checkRoom(raw: unknown): RoomRecord | null {
    if (!isObject(raw)) return null;
    const r = raw as Record<string, unknown>;
    if (!isRoomId(r.roomId) || !isMembership(r.membership)) return null;
    const enc = r.encryption;
    if (!isObject(enc) || !ENCRYPTION_STATUSES.has((enc as Record<string, unknown>).status as string)) return null;
    const members = r.members;
    if (!isObject(members) || !Object.entries(members).every(([u, m]) => isUserId(u) && isObject(m) && isMembership((m as Record<string, unknown>).m))) return null;
    if (!isObject(r.agentGrants) || !Object.entries(r.agentGrants).every(checkGrantEntry)) return null;
    if (!isObject(r.agentPrincipals) || !Object.entries(r.agentPrincipals).every(checkPrincipalEntry)) return null;
    if (!Array.isArray(r.window) || r.window.length > LIMITS.window || !r.window.every(checkEvent)) return null;
    if (!Array.isArray(r.heroes) || !r.heroes.every(isUserId)) return null;
    const textOrNull = (v: unknown) => v === null || typeof v === "string";
    const countOrNull = (v: unknown) => v === null || isCount(v, Number.MAX_SAFE_INTEGER);
    if (![r.name, r.topic, r.historyVisibility, r.emptyBefore, r.fullyRead, r.readPrivate, (enc as Record<string, unknown>).algorithm].every(textOrNull)) return null;
    if (![r.joinedCount, r.invitedCount, r.notifications, r.highlights].every(countOrNull)) return null;
    const content = (enc as Record<string, unknown>).content;
    if (content !== null && !(isObject(content) && typeof own(content, "algorithm") === "string")) return null;
    const power = r.power;
    if (power !== null && !(isObject(power) && isObject(own(power, "users")) && Number.isSafeInteger(own(power, "usersDefault")) && Object.values(own(power, "users") as JsonObject).every((v) => Number.isSafeInteger(v)))) return null;
    if (r.invite !== null && !(isObject(r.invite) && (r.invite.inviter === null || isUserId(r.invite.inviter)) && textOrNull(r.invite.inviterDisplayName) && typeof r.invite.isDirect === "boolean")) return null;
    return raw as unknown as RoomRecord;
}

export function checkOutbox(raw: unknown): OutboxRecord | null {
    if (!isObject(raw)) return null;
    const r = raw as Record<string, unknown>;
    if (!isTxnId(r.txnId) || !isRoomId(r.roomId) || !isCount(r.seq, Number.MAX_SAFE_INTEGER) || !isObject(r.content)) {
        return null;
    }
    const replyTo = own(r, "replyTo");
    if (replyTo !== undefined && !isValidEmbedReplyRef(replyTo)) return null;
    return raw as unknown as OutboxRecord;
}

function checkMeta(raw: unknown): Meta | null {
    if (!isObject(raw)) return null;
    const r = raw as Record<string, unknown>;
    if (r.schema !== STORE_SCHEMA_VERSION) return null;
    if ((r.since !== null && !isToken(r.since)) || (r.filterId !== null && !isToken(r.filterId))) return null;
    if (!isCount(r.filterLimit, 100) || r.filterLimit === 0) return null;
    if (!Array.isArray(r.direct) || !r.direct.every((p) => Array.isArray(p) && p.length === 2 && isRoomId(p[0]) && isUserId(p[1]))) return null;
    return raw as unknown as Meta;
}

/**
 * What was read, checked. Anything this version did not write (another
 * schema, a damaged record) is dropped; a dropped room or meta record
 * means the position goes too: the next sync is an initial one.
 */
export function checkSnapshot(meta: unknown, rooms: readonly unknown[], outbox: readonly unknown[]): Snapshot {
    const m = checkMeta(meta);
    const checkedRooms = rooms.map(checkRoom);
    const roomsOk = checkedRooms.every((r) => r !== null);
    const keptOutbox = outbox.map(checkOutbox).filter((r): r is OutboxRecord => r !== null);
    if (m === null || !roomsOk) return { meta: { ...emptyMeta(), filterLimit: m?.filterLimit ?? DEFAULT_FILTER_LIMIT }, rooms: [], outbox: keptOutbox };
    return { meta: m, rooms: checkedRooms as RoomRecord[], outbox: keptOutbox };
}

// ---------------------------------------------------------------- memory

/** A store in memory, for tests and as the reference behaviour. Every value is copied in and out (as IndexedDB clones). */
export class MemoryClientStore implements ClientStore {
    meta: unknown = null;
    readonly rooms = new Map<string, unknown>();
    readonly outbox = new Map<string, unknown>();
    destroyed = false;

    async load(): Promise<StoreResult<Snapshot>> {
        return { ok: true, value: checkSnapshot(copy(this.meta), [...this.rooms.values()].map(copy), [...this.outbox.values()].map(copy)) };
    }

    async commit(c: SyncCommit): Promise<StoreResult<null>> {
        if (c.replaceAll) this.rooms.clear();
        for (const id of c.remove) this.rooms.delete(id);
        for (const r of c.put) this.rooms.set(r.roomId, copy(r));
        this.meta = copy(c.meta);
        return { ok: true, value: null };
    }

    async putOutbox(record: OutboxRecord): Promise<StoreResult<null>> {
        this.outbox.set(record.txnId, copy(record));
        return { ok: true, value: null };
    }

    async deleteOutbox(txnId: string): Promise<StoreResult<null>> {
        this.outbox.delete(txnId);
        return { ok: true, value: null };
    }

    async destroy(): Promise<StoreResult<null>> {
        this.meta = null;
        this.rooms.clear();
        this.outbox.clear();
        this.destroyed = true;
        return { ok: true, value: null };
    }

    async reopen(): Promise<StoreResult<null>> {
        return this.destroyed ? { ok: false, code: "deleted" } : { ok: true, value: null };
    }
}

const copy = <T>(value: T): T => (value === null || value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

// ---------------------------------------------------------------- IndexedDB

const META = "meta";
const ROOMS = "rooms";
const OUTBOX = "outbox";
const META_KEY = "meta";
/** This store's instance id, in `meta` beside the meta record: a replaced database has another one, or none. */
const INSTANCE_KEY = "instance";

function errorCode(error: unknown): StoreErrorCode {
    return error !== null && typeof error === "object" && (error as { name?: unknown }).name === "QuotaExceededError" ? "quota" : "failed";
}

/**
 * The store in IndexedDB, database `clientStoreName(userId)`, object stores
 * `meta`, `rooms` (by room id) and `outbox` (by transaction id). Opened at
 * the first call. Another tab's upgrade, or the browser closing the
 * connection, makes every later call answer `closed` until `reopen()`;
 * another tab deleting the database (a version change naming no version:
 * a sign-out there) makes every call answer `deleted`, for good.
 *
 * A deletion this connection did not see (it was already closed) is caught
 * by the instance id: a random id written at the first open and kept in
 * memory. Every later open compares it; a database without it, or with
 * another, was replaced: every call answers `deleted`, and nothing is
 * written to the new database.
 */
export class IndexedDbClientStore implements ClientStore {
    readonly #name: string;
    readonly #factory: IDBFactory;
    #db: Promise<IDBDatabase | StoreErrorCode> | null = null;
    #state: "open" | "closed" | "deleted" = "open";
    #instance: string | null = null;

    constructor(userId: string, factory: IDBFactory) {
        this.#name = clientStoreName(userId);
        this.#factory = factory;
    }

    /**
     * After `closed`: opens again, and checks the database is the one this
     * store opened first (else `deleted`). After `deleted`: refused.
     */
    async reopen(): Promise<StoreResult<null>> {
        if (this.#state === "deleted") return { ok: false, code: "deleted" };
        const old = this.#db === null ? null : await this.#db;
        if (old !== null && typeof old !== "string") old.close();
        this.#db = null;
        this.#state = "open";
        const db = await this.#open();
        return typeof db === "string" ? { ok: false, code: db } : { ok: true, value: null };
    }

    /**
     * The first open writes the instance id (or reads the one there); every
     * later open compares it. Resolves the connection, or the refusal.
     */
    #checkInstance(db: IDBDatabase): Promise<IDBDatabase | StoreErrorCode> {
        return new Promise((resolve) => {
            let tx: IDBTransaction;
            let replaced = false;
            let written: string | null = null;
            try {
                tx = db.transaction([META], "readwrite");
                const meta = tx.objectStore(META);
                const read = meta.get(INSTANCE_KEY);
                read.onsuccess = () => {
                    const found: unknown = read.result;
                    if (this.#instance !== null) {
                        replaced = found !== this.#instance;
                    } else if (typeof found === "string") {
                        written = found;
                    } else {
                        written = globalThis.crypto.randomUUID();
                        meta.put(written, INSTANCE_KEY);
                    }
                };
            } catch (e) {
                db.close();
                return resolve(this.#refusedCode() ?? errorCode(e));
            }
            tx.oncomplete = () => {
                if (replaced) {
                    this.#state = "deleted";
                    db.close();
                    return resolve("deleted");
                }
                if (written !== null) this.#instance = written;
                resolve(db);
            };
            tx.onabort = () => {
                db.close();
                resolve(this.#refusedCode() ?? errorCode(tx.error));
            };
        });
    }

    #open(): Promise<IDBDatabase | StoreErrorCode> {
        this.#db ??= new Promise((resolve) => {
            let request: IDBOpenDBRequest;
            try {
                request = this.#factory.open(this.#name, IDB_VERSION);
            } catch {
                return resolve("unavailable");
            }
            let gaveUp = false;
            const fail = () => {
                // The next call tries again; a connection that opens after this is closed at once (never leaked).
                gaveUp = true;
                this.#db = null;
                resolve("unavailable");
            };
            request.onupgradeneeded = () => {
                const db = request.result;
                for (const name of [META, ROOMS, OUTBOX]) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
            };
            request.onsuccess = () => {
                const db = request.result;
                if (gaveUp) {
                    db.close();
                    return;
                }
                db.onversionchange = (e: IDBVersionChangeEvent) => {
                    if (this.#state !== "deleted") this.#state = e.newVersion === null ? "deleted" : "closed";
                    db.close();
                };
                db.onclose = () => {
                    if (this.#state === "open") this.#state = "closed";
                };
                void this.#checkInstance(db).then((checked) => {
                    // A failed check: the next call opens again (a replaced store stays deleted).
                    if (typeof checked === "string" && checked !== "deleted") this.#db = null;
                    resolve(checked);
                });
            };
            request.onerror = fail;
            request.onblocked = fail;
        });
        return this.#db;
    }

    #refusedCode(): StoreErrorCode | null {
        return this.#state === "open" ? null : this.#state;
    }

    #refusal(): StoreResult<null> | null {
        return this.#state === "open" ? null : { ok: false, code: this.#state };
    }

    /** Runs `work` in one transaction; answers once it committed. */
    async #tx(mode: IDBTransactionMode, work: (tx: IDBTransaction) => void): Promise<StoreResult<null>> {
        const before = this.#refusal();
        if (before !== null) return before;
        const db = await this.#open();
        if (typeof db === "string") return { ok: false, code: db };
        const after = this.#refusal();
        if (after !== null) return after;
        return new Promise((resolve) => {
            let tx: IDBTransaction;
            try {
                tx = db.transaction([META, ROOMS, OUTBOX], mode);
                work(tx);
            } catch (e) {
                return resolve(this.#refusal() ?? { ok: false, code: errorCode(e) });
            }
            tx.oncomplete = () => resolve({ ok: true, value: null });
            tx.onabort = () => resolve(this.#refusal() ?? { ok: false, code: errorCode(tx.error) });
        });
    }

    async load(): Promise<StoreResult<Snapshot>> {
        let meta: unknown = null;
        let rooms: unknown[] = [];
        let outbox: unknown[] = [];
        const r = await this.#tx("readonly", (tx) => {
            const m = tx.objectStore(META).get(META_KEY);
            m.onsuccess = () => {
                meta = m.result;
            };
            const rs = tx.objectStore(ROOMS).getAll();
            rs.onsuccess = () => {
                rooms = rs.result;
            };
            const os = tx.objectStore(OUTBOX).getAll();
            os.onsuccess = () => {
                outbox = os.result;
            };
        });
        return r.ok ? { ok: true, value: checkSnapshot(meta ?? null, rooms, outbox) } : r;
    }

    commit(c: SyncCommit): Promise<StoreResult<null>> {
        return this.#tx("readwrite", (tx) => {
            const rooms = tx.objectStore(ROOMS);
            if (c.replaceAll) rooms.clear();
            for (const id of c.remove) rooms.delete(id);
            for (const r of c.put) rooms.put(r, r.roomId);
            tx.objectStore(META).put(c.meta, META_KEY);
        });
    }

    putOutbox(record: OutboxRecord): Promise<StoreResult<null>> {
        return this.#tx("readwrite", (tx) => {
            tx.objectStore(OUTBOX).put(record, record.txnId);
        });
    }

    deleteOutbox(txnId: string): Promise<StoreResult<null>> {
        return this.#tx("readwrite", (tx) => {
            tx.objectStore(OUTBOX).delete(txnId);
        });
    }

    async destroy(): Promise<StoreResult<null>> {
        const db = this.#db === null ? null : await this.#db;
        if (db !== null && typeof db !== "string") db.close();
        this.#state = "deleted";
        return new Promise((resolve) => {
            let request: IDBOpenDBRequest;
            try {
                request = this.#factory.deleteDatabase(this.#name);
            } catch {
                return resolve({ ok: false, code: "unavailable" });
            }
            request.onsuccess = () => resolve({ ok: true, value: null });
            request.onerror = () => resolve({ ok: false, code: "failed" });
            // Another connection holds it; the delete stays queued and finishes when it lets go.
            request.onblocked = () => resolve({ ok: false, code: "unavailable" });
        });
    }
}

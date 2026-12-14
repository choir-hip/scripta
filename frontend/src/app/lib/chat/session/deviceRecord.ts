// What this browser remembers about its chat device, on the page: which
// account and which device the crypto store belongs to, and the devices a
// sign-out left behind on the server. Not secret (ids only). The device's
// secret is another matter: it lives beside the crypto store and is read
// only inside the worker (deviceSecret.ts).
//
// One record per browser, because one app user is signed in at a time. It
// binds the store to the account AND the device: the store's name carries
// both, so a store is never opened for another account, and a device that
// is replaced starts a store of its own.

import { isDeviceId, isUserId } from "../matrix/validate";
import { transact as run, type IdbResult, type Kv } from "./idbTransact";

export const DEVICE_DB = "chat-device";
const KV = "kv";
const RECORD_KEY = "record";
const pendingKey = (userId: string) => `pending:${userId}`;
/** More than this many devices waiting to be removed is not a thing: the list stays small whatever is written. */
const MAX_PENDING = 64;

export interface DeviceRecord {
    readonly userId: string;
    readonly deviceId: string;
}

export type RecordResult<T> = IdbResult<T>;

const KV_DB: Kv = { db: DEVICE_DB, store: KV };

export interface DeviceRecords {
    /** `null`: no device yet on this browser. A failure to read is never "none": nothing is signed in on a guess. */
    read(): Promise<RecordResult<DeviceRecord | null>>;
    /** Writes the record only if there is none; answers the one that stands (another tab's, when it wrote first). */
    claim(record: DeviceRecord): Promise<RecordResult<DeviceRecord>>;
    clear(): Promise<RecordResult<null>>;
    /** Devices of this account that a sign-out or a reset left on the server and that are still to be removed. */
    pending(userId: string): Promise<RecordResult<readonly string[]>>;
    addPending(userId: string, deviceIds: readonly string[]): Promise<RecordResult<null>>;
    removePending(userId: string, deviceIds: readonly string[]): Promise<RecordResult<null>>;
}

function encodeStorePart(value: string): string {
    const bytes = new TextEncoder().encode(value);
    let out = "";
    for (const byte of bytes) {
        const ch = String.fromCharCode(byte);
        // Only [A-Za-z0-9.@!-] pass unescaped; ":" is reserved as the segment
        // separator and "_" is the escape prefix (matching chat-crypto's storeName
        // character allowlist /^[A-Za-z0-9._:@!-]+$/).
        if (/^[A-Za-z0-9.@!-]$/.test(ch)) {
            out += ch;
        } else {
            out += `_${byte.toString(16).padStart(2, "0")}`;
        }
    }
    return out;
}

function fnv64Hex(value: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x811c9dc5 ^ 0x9e3779b9;
    for (let i = 0; i < value.length; i += 1) {
        const c = value.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
    }
    return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/**
 * The crypto store's name for one account's one device.
 * Name-free, injective, bounded to chat-crypto's 128-char limit, and restricted
 * to `[A-Za-z0-9._:@!-]`.
 */
export function chatStoreName(userId: string, deviceId: string): string {
    const full = `chat:${encodeStorePart(userId)}:${encodeStorePart(deviceId)}`;
    if (full.length <= 128) return full;
    const digest = fnv64Hex(`${userId}\0${deviceId}`);
    return `chat:${encodeStorePart(userId).slice(0, 64)}:${encodeStorePart(deviceId).slice(0, 36)}:${digest}`;
}

function parseRecord(raw: unknown): DeviceRecord | null {
    if (typeof raw !== "object" || raw === null) return null;
    const { v, userId, deviceId } = raw as Record<string, unknown>;
    return v === 1 && isUserId(userId) && isDeviceId(deviceId) ? { userId, deviceId } : null;
}

function parsePending(raw: unknown, userId: string): string[] {
    if (typeof raw !== "object" || raw === null) return [];
    const { v, userId: owner, ids } = raw as Record<string, unknown>;
    if (v !== 1 || owner !== userId || !Array.isArray(ids)) return [];
    return ids.filter(isDeviceId).slice(0, MAX_PENDING);
}

export function indexedDbDeviceRecords(factory: IDBFactory): DeviceRecords {
    const rewritePending = (userId: string, change: (ids: string[]) => string[]) =>
        run<null>(factory, KV_DB, "readwrite", (store, done) => {
            const get = store.get(pendingKey(userId));
            get.onsuccess = () => {
                const ids = [...new Set(change(parsePending(get.result, userId)))].slice(0, MAX_PENDING);
                if (ids.length === 0) store.delete(pendingKey(userId));
                else store.put({ v: 1, userId, ids }, pendingKey(userId));
                done(null);
            };
        });
    return {
        read: () =>
            run<DeviceRecord | null>(factory, KV_DB, "readonly", (store, done) => {
                const get = store.get(RECORD_KEY);
                get.onsuccess = () => done(parseRecord(get.result));
            }),
        claim: (record) =>
            run<DeviceRecord>(factory, KV_DB, "readwrite", (store, done) => {
                // Read and write in one transaction: of two tabs, the first to write stands.
                const get = store.get(RECORD_KEY);
                get.onsuccess = () => {
                    const standing = parseRecord(get.result);
                    if (standing) return done(standing);
                    store.put({ v: 1, userId: record.userId, deviceId: record.deviceId }, RECORD_KEY);
                    done(record);
                };
            }),
        clear: () =>
            run<null>(factory, KV_DB, "readwrite", (store, done) => {
                store.delete(RECORD_KEY);
                done(null);
            }),
        pending: (userId) =>
            run<readonly string[]>(factory, KV_DB, "readonly", (store, done) => {
                const get = store.get(pendingKey(userId));
                get.onsuccess = () => done(parsePending(get.result, userId));
            }),
        addPending: (userId, deviceIds) => rewritePending(userId, (ids) => [...ids, ...deviceIds.filter(isDeviceId)]),
        removePending: (userId, deviceIds) => rewritePending(userId, (ids) => ids.filter((id) => !deviceIds.includes(id))),
    };
}

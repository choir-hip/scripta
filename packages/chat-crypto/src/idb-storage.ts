// The driver's storage on IndexedDB, in a database of its own next to the
// crypto store's (`<store name>::chat-crypto-driver`, object store `kv`).
// What it holds, and how it is sealed, is in the README ("What the driver
// stores"): with a store passphrase the driver seals every name and value
// before they reach this class (sealed-storage.ts).
//
// Opening is bounded: a database blocked by another connection (another
// tab still holding an older version) or a hung open answers
// `StorageUnavailable` after `openTimeoutMs`, instead of waiting forever.

import { StorageUnavailable, StoreDeleted, type DriverStorage, type DriverStorageFactory } from "./storage.ts";

export { StorageUnavailable, StoreDeleted } from "./storage.ts";

const STORE = "kv";

function request<T>(r: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
    });
}

function bounded<T>(p: Promise<T>, ms: number, what: string, onLate: (value: T) => void = () => undefined): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
            done = true;
            reject(new StorageUnavailable(`${what} did not finish within ${ms} ms (another tab may hold the database)`));
        }, ms);
        p.then(
            (v) => {
                clearTimeout(timer);
                if (done) onLate(v);
                else resolve(v);
            },
            (e: unknown) => {
                clearTimeout(timer);
                if (!done) reject(e);
            },
        );
    });
}

export class IndexedDbDriverStorage implements DriverStorage {
    private readonly db: IDBDatabase;
    private gone = false;

    private constructor(db: IDBDatabase) {
        this.db = db;
        // Another connection deleting (or upgrading) the database: give way
        // rather than block it, and stop for good. The only other version
        // this code asks for is none (a delete: `destroy()` in another tab).
        db.onversionchange = () => {
            this.gone = true;
            db.close();
        };
        // The browser closed it (the site's data cleared, the disk gone).
        db.onclose = () => {
            this.gone = true;
        };
    }

    get deleted(): boolean {
        return this.gone;
    }

    private alive(): void {
        if (this.gone) throw new StoreDeleted("the driver's database was deleted under this process");
    }

    static async open(name: string, openTimeoutMs = 10_000, factory: IDBFactory = indexedDB): Promise<IndexedDbDriverStorage> {
        const open = factory.open(name, 1);
        open.onupgradeneeded = () => {
            if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE);
        };
        const db = await bounded(request(open), openTimeoutMs, "opening the driver's database", (late) => late.close());
        return new IndexedDbDriverStorage(db);
    }

    async get(key: string): Promise<unknown> {
        this.alive();
        try {
            const tx = this.db.transaction(STORE, "readonly");
            return (await request(tx.objectStore(STORE).get(key))) as unknown;
        } catch (e) {
            this.alive();
            throw e;
        }
    }

    async write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
        this.alive();
        try {
            const tx = this.db.transaction(STORE, "readwrite", { durability: "strict" });
            const store = tx.objectStore(STORE);
            for (const [k, v] of entries) {
                if (v === undefined) store.delete(k);
                else store.put(v, k);
            }
            await new Promise<void>((resolve, reject) => {
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
                tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write aborted"));
            });
        } catch (e) {
            this.alive();
            throw e;
        }
    }

    async close(): Promise<void> {
        this.db.close();
    }
}

/** Deletes an IndexedDB database by name, bounded (a blocked delete waits for other connections to close). */
export async function deleteDatabase(name: string, timeoutMs = 10_000, factory: IDBFactory = indexedDB): Promise<void> {
    const r = factory.deleteDatabase(name);
    await bounded(
        new Promise<void>((resolve, reject) => {
            r.onsuccess = () => resolve();
            r.onerror = () => reject(r.error ?? new Error("IndexedDB delete failed"));
        }),
        timeoutMs,
        `deleting ${name}`,
    );
}

/** The driver's database name for a crypto store. */
export const driverDatabaseName = (storeName: string) => `${storeName}::chat-crypto-driver`;

/** The driver's storage for a crypto store on IndexedDB; a store in memory gets storage in memory. */
export function indexedDbStorageFactory(memory: DriverStorageFactory, openTimeoutMs = 10_000): DriverStorageFactory {
    return {
        open: async (storeName) => (storeName === null ? memory.open(null) : IndexedDbDriverStorage.open(driverDatabaseName(storeName), openTimeoutMs)),
        destroy: async (storeName) => (storeName === null ? memory.destroy(null) : deleteDatabase(driverDatabaseName(storeName))),
    };
}

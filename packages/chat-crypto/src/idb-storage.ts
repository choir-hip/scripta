// The driver's storage on IndexedDB, in a database of its own next to the
// crypto store's (`<store name>::chat-crypto-driver`). It holds no key and
// no plaintext: session ids, message indices, digests of event ids, room
// flags and a sync position (README, "What the driver stores").

import type { DriverStorage, DriverStorageFactory } from "./storage.ts";

const STORE = "kv";

function request<T>(r: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
    });
}

export class IndexedDbDriverStorage implements DriverStorage {
    private readonly db: IDBDatabase;

    private constructor(db: IDBDatabase) {
        this.db = db;
    }

    static async open(name: string, factory: IDBFactory = indexedDB): Promise<IndexedDbDriverStorage> {
        const open = factory.open(name, 1);
        open.onupgradeneeded = () => {
            if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE);
        };
        return new IndexedDbDriverStorage(await request(open));
    }

    async get(key: string): Promise<unknown> {
        const tx = this.db.transaction(STORE, "readonly");
        return (await request(tx.objectStore(STORE).get(key))) as unknown;
    }

    async write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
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
    }

    async keys(prefix: string): Promise<string[]> {
        const tx = this.db.transaction(STORE, "readonly");
        const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
        return ((await request(tx.objectStore(STORE).getAllKeys(range))) as IDBValidKey[]).map(String);
    }

    async close(): Promise<void> {
        this.db.close();
    }
}

/** The driver's storage for a crypto store on IndexedDB; a store in memory gets storage in memory. */
export function indexedDbStorageFactory(memory: DriverStorageFactory): DriverStorageFactory {
    return async (storeName) => (storeName === null ? memory(null) : IndexedDbDriverStorage.open(`${storeName}::chat-crypto-driver`));
}

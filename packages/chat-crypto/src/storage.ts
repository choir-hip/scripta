// The driver's own storage, beside the crypto store: the replay records,
// the to-device dedupe window, rooms marked unsupported, and the sync
// position with the last sync's client-facing result. Values are plain
// JSON. A browser uses IndexedDB (idb-storage.ts); a native app supplies
// its own; tests use memory. With a store passphrase, everything is sealed
// before it reaches the storage (sealed-storage.ts): names hashed, values
// encrypted.
//
// The contract for an implementation, including one shared by two
// processes (README, "Two processes on one store"):
// - `write` applies all of its entries or none (one transaction);
// - a `get` after a resolved `write` sees it, in this process and any
//   other on the same storage;
// - only one process writes (the main one); a decrypt-only process opens
//   it read-only and never calls `write`.

/** The storage could not be opened (or deleted) in time: blocked by another connection, or hung. */
export class StorageUnavailable extends Error {}

/**
 * The store was deleted under this process (another tab's `destroy()`, or
 * the browser clearing the site's data): nothing more can be read or
 * written. Permanent for this open; the driver answers `store-deleted`.
 */
export class StoreDeleted extends Error {}

/** A read or write of the driver's storage failed (a quota, a closed database, a broken record). */
export class StorageFailure extends Error {}

export interface DriverStorage {
    /**
     * True once the storage was deleted (or force-closed) under this
     * process. Optional: storage that cannot be deleted from outside
     * (memory) leaves it out.
     */
    readonly deleted?: boolean;
    get(key: string): Promise<unknown>;
    /** Writes every entry, all or none. A value of `undefined` deletes the key. */
    write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void>;
    close(): Promise<void>;
}

/** Opens (and deletes) the driver's storage for a crypto store, by the store's name (null: a store in memory). */
export interface DriverStorageFactory {
    open(storeName: string | null): Promise<DriverStorage>;
    /** Deletes everything stored for that store name. Idempotent. */
    destroy(storeName: string | null): Promise<void>;
}

/** Storage in memory. */
export class MemoryDriverStorage implements DriverStorage {
    readonly data = new Map<string, string>();
    /** Fails the next N writes (tests). */
    failWrites = 0;

    async get(key: string): Promise<unknown> {
        const v = this.data.get(key);
        return v === undefined ? undefined : (JSON.parse(v) as unknown);
    }

    async write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
        if (this.failWrites > 0) {
            this.failWrites -= 1;
            throw new Error("the driver storage refused the write (test)");
        }
        for (const [k, v] of entries) {
            if (v === undefined) this.data.delete(k);
            else this.data.set(k, JSON.stringify(v));
        }
    }

    async close(): Promise<void> {}
}

/** A factory that keeps one memory storage per store name, so a reopened driver finds what it wrote. */
export function memoryStorageFactory(): DriverStorageFactory & { readonly stores: Map<string, MemoryDriverStorage> } {
    const stores = new Map<string, MemoryDriverStorage>();
    const key = (name: string | null) => name ?? "(memory)";
    return {
        stores,
        async open(name) {
            let s = stores.get(key(name));
            if (!s) {
                s = new MemoryDriverStorage();
                stores.set(key(name), s);
            }
            return s;
        },
        async destroy(name) {
            stores.delete(key(name));
        },
    };
}

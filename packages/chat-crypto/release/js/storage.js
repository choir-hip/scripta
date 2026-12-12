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
/**
 * The storage is not available now, its data intact: it could not be
 * opened (or deleted) in time (blocked by another connection, or hung), or
 * its connection was closed under this process (another tab's upgrade of
 * the database, or the platform closing it, as WebKit does when an app is
 * backgrounded). Recoverable: the driver answers `store-unavailable`, and
 * `recreate()` reopens. Never report a closed connection as deleted.
 */
export class StorageUnavailable extends Error {
}
/**
 * The store was deleted under this process (another tab's `destroy()`, or
 * the browser clearing the site's data): nothing more can be read or
 * written. Permanent for this open; the driver answers `store-deleted`.
 */
export class StoreDeleted extends Error {
}
/** A read or write of the driver's storage failed (a quota, a closed database, a broken record). */
export class StorageFailure extends Error {
}
/** Storage in memory. */
export class MemoryDriverStorage {
    data = new Map();
    /** Fails the next N writes (tests). */
    failWrites = 0;
    async get(key) {
        const v = this.data.get(key);
        return v === undefined ? undefined : JSON.parse(v);
    }
    async write(entries) {
        if (this.failWrites > 0) {
            this.failWrites -= 1;
            throw new Error("the driver storage refused the write (test)");
        }
        for (const [k, v] of entries) {
            if (v === undefined)
                this.data.delete(k);
            else
                this.data.set(k, JSON.stringify(v));
        }
    }
    async close() { }
}
/** A factory that keeps one memory storage per store name, so a reopened driver finds what it wrote. */
export function memoryStorageFactory() {
    const stores = new Map();
    const key = (name) => name ?? "(memory)";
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

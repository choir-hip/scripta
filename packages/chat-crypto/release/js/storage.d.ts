/**
 * The storage is not available now, its data intact: it could not be
 * opened (or deleted) in time (blocked by another connection, or hung), or
 * its connection was closed under this process (another tab's upgrade of
 * the database, or the platform closing it, as WebKit does when an app is
 * backgrounded). Recoverable: the driver answers `store-unavailable`, and
 * `recreate()` reopens. Never report a closed connection as deleted.
 */
export declare class StorageUnavailable extends Error {
}
/**
 * The store was deleted under this process (another tab's `destroy()`, or
 * the browser clearing the site's data): nothing more can be read or
 * written. Permanent for this open; the driver answers `store-deleted`.
 */
export declare class StoreDeleted extends Error {
}
/** A read or write of the driver's storage failed (a quota, a closed database, a broken record). */
export declare class StorageFailure extends Error {
}
export interface DriverStorage {
    /**
     * True once the storage was deleted under this process (its database
     * removed: another tab's `destroy()`, the site's data cleared). Never
     * true for a connection that was only closed (an upgrade elsewhere, the
     * platform closing it): that is `StorageUnavailable`, recoverable, and
     * reporting it as deleted would make the app throw the device away.
     * Optional: storage that cannot be deleted from outside (memory) leaves
     * it out.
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
export declare class MemoryDriverStorage implements DriverStorage {
    readonly data: Map<string, string>;
    /** Fails the next N writes (tests). */
    failWrites: number;
    get(key: string): Promise<unknown>;
    write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void>;
    close(): Promise<void>;
}
/** A factory that keeps one memory storage per store name, so a reopened driver finds what it wrote. */
export declare function memoryStorageFactory(): DriverStorageFactory & {
    readonly stores: Map<string, MemoryDriverStorage>;
};

import { type DriverStorage, type DriverStorageFactory } from "./storage.ts";
export { StorageUnavailable, StoreDeleted } from "./storage.ts";
export declare class IndexedDbDriverStorage implements DriverStorage {
    private readonly db;
    private gone;
    private dropped;
    private constructor();
    get deleted(): boolean;
    private alive;
    static open(name: string, openTimeoutMs?: number, factory?: IDBFactory): Promise<IndexedDbDriverStorage>;
    get(key: string): Promise<unknown>;
    write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void>;
    close(): Promise<void>;
}
/** Deletes an IndexedDB database by name, bounded (a blocked delete waits for other connections to close). */
export declare function deleteDatabase(name: string, timeoutMs?: number, factory?: IDBFactory): Promise<void>;
/** The driver's database name for a crypto store. */
export declare const driverDatabaseName: (storeName: string) => string;
/** The driver's storage for a crypto store on IndexedDB; a store in memory gets storage in memory. Opening and deleting are bounded by `openTimeoutMs` (`WasmCrypto` gives its own, 20 s). */
export declare function indexedDbStorageFactory(memory: DriverStorageFactory, openTimeoutMs?: number, factory?: IDBFactory): DriverStorageFactory;
/** The name of the crypto store's main database (upstream's IndexedDB store names it so). */
export declare const coreDatabaseName: (storeName: string) => string;
/**
 * Whether a crypto store exists, read from the database list, for the
 * driver's `coreStoreExists`; undefined where the realm has no list (the
 * check is then skipped: a half-destroyed store is not told apart there).
 */
export declare function indexedDbCoreStoreExists(factory?: IDBFactory | undefined): ((storeName: string) => Promise<boolean>) | undefined;

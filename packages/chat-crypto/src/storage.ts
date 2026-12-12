// The driver's own storage, beside the crypto store: the replay records,
// the to-device dedupe window, rooms marked unsupported and the sync it
// waits to see again. Values are plain JSON. A browser uses IndexedDB
// (idb-storage.ts); a native plugin supplies its own; tests use memory.

export interface DriverStorage {
    get(key: string): Promise<unknown>;
    /** Writes every entry, all or none. A value of `undefined` deletes the key. */
    write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void>;
    /** The keys under a prefix, in no particular order. */
    keys(prefix: string): Promise<string[]>;
    close(): Promise<void>;
}

/** Opens the driver's storage for a crypto store (by its name; null for a store in memory). */
export type DriverStorageFactory = (storeName: string | null) => Promise<DriverStorage>;

/** Storage in memory. Shared between opens of the same name in this process, like a store would be. */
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

    async keys(prefix: string): Promise<string[]> {
        return [...this.data.keys()].filter((k) => k.startsWith(prefix));
    }

    async close(): Promise<void> {}
}

/** A factory that keeps one memory storage per store name, so a reopened driver finds what it wrote. */
export function memoryStorageFactory(): DriverStorageFactory & { stores: Map<string, MemoryDriverStorage> } {
    const stores = new Map<string, MemoryDriverStorage>();
    const factory = async (name: string | null) => {
        const key = name ?? "(memory)";
        let s = stores.get(key);
        if (!s) {
            s = new MemoryDriverStorage();
            stores.set(key, s);
        }
        return s;
    };
    return Object.assign(factory, { stores });
}

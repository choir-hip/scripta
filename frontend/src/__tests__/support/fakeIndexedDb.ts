// A small in-memory IndexedDB: just the parts the chat client store uses
// (open with an upgrade, three object stores with out-of-line keys, get,
// getAll, put, delete, clear, transactions that commit all or nothing, and
// deleteDatabase), with knobs for the failures a browser produces. Events
// are delivered on microtasks; no timers.

type Handler = ((this: unknown, ev: Event) => unknown) | null;

const later = (f: () => void) => queueMicrotask(f);
const domError = (name: string) => Object.assign(new Error(name), { name });

class FakeRequest<T> {
    result!: T;
    error: Error | null = null;
    onsuccess: Handler = null;
    onerror: Handler = null;
    onblocked: Handler = null;
    onupgradeneeded: Handler = null;
    succeed(value: T) {
        this.result = value;
        this.onsuccess?.call(this, new Event("success"));
    }
}

class FakeStore {
    constructor(private readonly data: Map<string, unknown>, private readonly tx: FakeTransaction) {}
    #request<T>(value: () => T): FakeRequest<T> {
        const r = new FakeRequest<T>();
        this.tx.pending += 1;
        later(() => {
            this.tx.pending -= 1;
            if (!this.tx.aborted) r.succeed(value());
            this.tx.settle();
        });
        return r;
    }
    get(key: string) {
        return this.#request(() => structuredClone(this.data.get(key)));
    }
    getAll() {
        return this.#request(() => [...this.data.values()].map((v) => structuredClone(v)));
    }
    put(value: unknown, key: string) {
        this.tx.write();
        this.data.set(key, structuredClone(value));
        return this.#request(() => key);
    }
    delete(key: string) {
        this.tx.write();
        this.data.delete(key);
        return this.#request(() => undefined);
    }
    clear() {
        this.tx.write();
        this.data.clear();
        return this.#request(() => undefined);
    }
}

class FakeTransaction {
    oncomplete: Handler = null;
    onabort: Handler = null;
    error: Error | null = null;
    pending = 0;
    aborted = false;
    #done = false;
    readonly #staged: Map<string, Map<string, unknown>>;
    constructor(private readonly db: FakeDatabase, private readonly mode: IDBTransactionMode) {
        this.#staged = new Map([...db.stores].map(([name, data]) => [name, new Map(data)]));
        later(() => this.settle());
    }
    objectStore(name: string) {
        const data = this.#staged.get(name);
        if (data === undefined) throw domError("NotFoundError");
        return new FakeStore(data, this);
    }
    write() {
        if (this.mode !== "readwrite") throw domError("ReadOnlyError");
    }
    settle() {
        if (this.#done || this.pending > 0) return;
        this.#done = true;
        const failure = this.db.server.failNextCommit;
        if (failure !== null) {
            this.db.server.failNextCommit = null;
            this.aborted = true;
            this.error = failure === "quota" ? domError("QuotaExceededError") : domError("UnknownError");
            this.onabort?.call(this, new Event("abort"));
            return;
        }
        if (this.mode === "readwrite") for (const [name, data] of this.#staged) this.db.stores.set(name, data);
        this.oncomplete?.call(this, new Event("complete"));
    }
}

class FakeDatabase {
    onversionchange: Handler = null;
    onclose: Handler = null;
    closed = false;
    constructor(readonly server: FakeIndexedDb, readonly stores: Map<string, Map<string, unknown>>) {}
    get objectStoreNames() {
        return { contains: (name: string) => this.stores.has(name) };
    }
    createObjectStore(name: string) {
        this.stores.set(name, new Map());
    }
    transaction(_names: string[], mode: IDBTransactionMode) {
        if (this.closed) throw domError("InvalidStateError");
        if (this.server.throwOnTransaction) throw domError(this.server.throwOnTransaction);
        return new FakeTransaction(this, mode);
    }
    close() {
        this.closed = true;
        this.server.connections.delete(this);
    }
}

export class FakeIndexedDb {
    readonly databases = new Map<string, { version: number; stores: Map<string, Map<string, unknown>> }>();
    readonly connections = new Set<FakeDatabase>();
    readonly opened: string[] = [];
    /** How the next open ends: normally, `throw` (no IndexedDB at all), `error`, or `blocked`. */
    openOutcome: "ok" | "throw" | "error" | "blocked" = "ok";
    deleteOutcome: "ok" | "throw" | "error" | "blocked" = "ok";
    failNextCommit: "quota" | "failed" | null = null;
    throwOnTransaction: string | null = null;

    open(name: string, version: number) {
        if (this.openOutcome === "throw") throw domError("SecurityError");
        this.opened.push(name);
        const r = new FakeRequest<FakeDatabase>();
        const outcome = this.openOutcome;
        later(() => {
            if (outcome === "error") {
                r.error = domError("UnknownError");
                r.onerror?.call(r, new Event("error"));
                return;
            }
            if (outcome === "blocked") {
                r.onblocked?.call(r, new Event("blocked"));
                return;
            }
            let entry = this.databases.get(name);
            const upgrade = entry === undefined || entry.version < version;
            entry ??= { version, stores: new Map() };
            entry.version = version;
            this.databases.set(name, entry);
            const db = new FakeDatabase(this, entry.stores);
            this.connections.add(db);
            r.result = db;
            if (upgrade) r.onupgradeneeded?.call(r, new Event("upgradeneeded"));
            r.succeed(db);
        });
        return r;
    }

    deleteDatabase(name: string) {
        if (this.deleteOutcome === "throw") throw domError("SecurityError");
        const r = new FakeRequest<undefined>();
        const outcome = this.deleteOutcome;
        later(() => {
            if (outcome === "error") return r.onerror?.call(r, new Event("error"));
            if (outcome === "blocked") return r.onblocked?.call(r, new Event("blocked"));
            this.databases.delete(name);
            r.succeed(undefined);
        });
        return r;
    }

    /** Another tab upgrades or deletes the database: every open connection is told. */
    versionChange() {
        for (const db of [...this.connections]) db.onversionchange?.call(db, new Event("versionchange"));
    }

    /** The browser closes the connections (storage cleared, for example). */
    closeAll() {
        for (const db of [...this.connections]) {
            db.closed = true;
            db.onclose?.call(db, new Event("close"));
        }
    }

    /** The stored records of one object store, for scans. */
    records(name: string, store: string): unknown[] {
        return [...(this.databases.get(name)?.stores.get(store)?.values() ?? [])];
    }

    asFactory(): IDBFactory {
        return this as unknown as IDBFactory;
    }
}

// A test double of the parts of IndexedDB the chat client store uses. NOT
// IndexedDB, but it keeps the rules a store could get wrong:
// - transactions are scheduled as IndexedDB schedules them: one whose scope
//   overlaps an earlier unfinished read-write transaction (or, for a
//   read-write one, any earlier unfinished transaction) waits for it, so
//   overlapping writes never revert each other;
// - requests run when their transaction starts, in order, and a transaction
//   commits all its writes or none;
// - a deletion elsewhere fires `versionchange` with `newVersion: null`, an
//   upgrade elsewhere with the new version; an open can be `blocked` and
//   still succeed later, when the other connections close;
// - a connection its owner closes (`close()`, as the store does on
//   `versionchange`) takes no new transaction, and the ones it already made
//   still finish; one the browser closes (`closeAll`) aborts them.
// Events are delivered on microtasks; no timers.

type Handler = ((this: unknown, ev: Event) => unknown) | null;

const later = (f: () => void) => queueMicrotask(f);
const domError = (name: string) => Object.assign(new Error(name), { name });
const versionEvent = (type: string, newVersion: number | null) => Object.assign(new Event(type), { oldVersion: 1, newVersion });

class FakeRequest<T> {
    result!: T;
    error: Error | null = null;
    onsuccess: Handler = null;
    onerror: Handler = null;
    onblocked: Handler = null;
    onupgradeneeded: Handler = null;
    fire(type: "success" | "error" | "blocked" | "upgradeneeded", event: Event = new Event(type)) {
        this[`on${type}`]?.call(this, event);
    }
}

type Op = (stores: Map<string, Map<string, unknown>>) => void;

class FakeStore {
    constructor(
        private readonly name: string,
        private readonly tx: FakeTransaction,
    ) {}
    #queue<T>(write: boolean, run: (data: Map<string, unknown>) => T): FakeRequest<T> {
        if (write && this.tx.mode !== "readwrite") throw domError("ReadOnlyError");
        if (this.tx.finished) throw domError("TransactionInactiveError");
        const r = new FakeRequest<T>();
        this.tx.enqueue((stores) => {
            r.result = run(stores.get(this.name) as Map<string, unknown>);
            r.fire("success");
        });
        return r;
    }
    get(key: string) {
        return this.#queue(false, (d) => structuredClone(d.get(key)));
    }
    getAll() {
        return this.#queue(false, (d) => [...d.values()].map((v) => structuredClone(v)));
    }
    put(value: unknown, key: string) {
        const copy = structuredClone(value);
        return this.#queue(true, (d) => (d.set(key, copy), key));
    }
    delete(key: string) {
        return this.#queue(true, (d) => void d.delete(key));
    }
    clear() {
        return this.#queue(true, (d) => d.clear());
    }
}

class FakeTransaction {
    oncomplete: Handler = null;
    onabort: Handler = null;
    error: Error | null = null;
    finished = false;
    #started = false;
    readonly #ops: Op[] = [];
    constructor(
        readonly db: FakeConnection,
        readonly scope: readonly string[],
        readonly mode: IDBTransactionMode,
    ) {}
    objectStore(name: string) {
        if (!this.scope.includes(name)) throw domError("NotFoundError");
        return new FakeStore(name, this);
    }
    enqueue(op: Op) {
        this.#ops.push(op);
    }
    conflictsWith(other: FakeTransaction): boolean {
        const overlap = this.scope.some((s) => other.scope.includes(s));
        return overlap && (this.mode === "readwrite" || other.mode === "readwrite");
    }
    /** Runs every request (including ones their callbacks add), then commits or aborts. */
    start(entry: DatabaseEntry, done: () => void) {
        if (this.#started) return;
        this.#started = true;
        const staged = new Map([...entry.stores].map(([name, data]) => [name, new Map(data)]));
        const step = () => {
            const op = this.#ops.shift();
            if (op !== undefined) {
                op(staged);
                return later(step);
            }
            this.finished = true;
            const failure = this.db.server.failNextCommit;
            // A connection closed by its owner (`close()`) lets the transactions it already made finish,
            // as IndexedDB does; one the browser closed (`closeAll`, storage cleared) aborts them.
            if (failure !== null || this.db.forced) {
                this.db.server.failNextCommit = null;
                this.error = failure === "quota" ? domError("QuotaExceededError") : domError(this.db.forced ? "AbortError" : "UnknownError");
                this.onabort?.call(this, new Event("abort"));
            } else {
                if (this.mode === "readwrite") for (const name of this.scope) entry.stores.set(name, staged.get(name) as Map<string, unknown>);
                this.oncomplete?.call(this, new Event("complete"));
            }
            done();
        };
        later(step);
    }
}

interface DatabaseEntry {
    version: number;
    stores: Map<string, Map<string, unknown>>;
    /** Transactions not finished, in creation order. */
    queue: FakeTransaction[];
}

class FakeConnection {
    onversionchange: Handler = null;
    onclose: Handler = null;
    /** No new transactions (closed by its owner or by the browser). */
    closed = false;
    /** Closed by the browser: transactions not finished abort. */
    forced = false;
    constructor(
        readonly server: FakeIndexedDb,
        readonly name: string,
    ) {}
    get #entry(): DatabaseEntry {
        return this.server.databases.get(this.name) as DatabaseEntry;
    }
    get objectStoreNames() {
        return { contains: (store: string) => this.#entry.stores.has(store) };
    }
    createObjectStore(store: string) {
        this.#entry.stores.set(store, new Map());
    }
    transaction(scope: string[], mode: IDBTransactionMode) {
        if (this.closed) throw domError("InvalidStateError");
        if (this.server.throwOnTransaction !== null) throw domError(this.server.throwOnTransaction);
        const tx = new FakeTransaction(this, [...scope], mode);
        const entry = this.#entry;
        entry.queue.push(tx);
        later(() => this.server.schedule(entry));
        return tx;
    }
    close() {
        if (this.closed) return;
        this.closed = true;
        this.server.connections.delete(this);
        later(() => this.server.retryWaiting());
    }
}

export class FakeIndexedDb {
    readonly databases = new Map<string, DatabaseEntry>();
    readonly connections = new Set<FakeConnection>();
    readonly opened: string[] = [];
    /** How the next opens end: normally, `throw` (no IndexedDB at all), `error`, or `blocked` (until the other connections close). */
    openOutcome: "ok" | "throw" | "error" | "blocked" = "ok";
    deleteOutcome: "ok" | "throw" | "error" | "blocked" = "ok";
    failNextCommit: "quota" | "failed" | null = null;
    throwOnTransaction: string | null = null;
    /** Blocked opens and deletes, waiting for connections to close. */
    readonly #waiting: Array<() => boolean> = [];

    schedule(entry: DatabaseEntry) {
        entry.queue.forEach((tx, i) => {
            if (entry.queue.slice(0, i).some((earlier) => tx.conflictsWith(earlier))) return;
            tx.start(entry, () => {
                entry.queue.splice(entry.queue.indexOf(tx), 1);
                this.schedule(entry);
            });
        });
    }

    retryWaiting() {
        for (const w of [...this.#waiting]) if (w()) this.#waiting.splice(this.#waiting.indexOf(w), 1);
    }

    #othersOpen(name: string, except: FakeConnection | null = null) {
        return [...this.connections].some((c) => c.name === name && c !== except);
    }

    open(name: string, version: number) {
        if (this.openOutcome === "throw") throw domError("SecurityError");
        this.opened.push(name);
        const r = new FakeRequest<FakeConnection>();
        const outcome = this.openOutcome;
        later(() => {
            if (outcome === "error") {
                r.error = domError("UnknownError");
                return r.fire("error");
            }
            const finish = () => {
                let entry = this.databases.get(name);
                const upgrade = entry === undefined || entry.version < version;
                entry ??= { version, stores: new Map(), queue: [] };
                entry.version = version;
                this.databases.set(name, entry);
                const db = new FakeConnection(this, name);
                this.connections.add(db);
                r.result = db;
                if (upgrade) r.fire("upgradeneeded", versionEvent("upgradeneeded", version));
                r.fire("success");
            };
            if (outcome === "blocked") {
                r.fire("blocked", versionEvent("blocked", version));
                // Succeeds once no other connection to the database is open.
                this.#waiting.push(() => {
                    if (this.#othersOpen(name)) return false;
                    finish();
                    return true;
                });
                return;
            }
            finish();
        });
        return r;
    }

    deleteDatabase(name: string) {
        if (this.deleteOutcome === "throw") throw domError("SecurityError");
        const r = new FakeRequest<undefined>();
        const outcome = this.deleteOutcome;
        later(() => {
            if (outcome === "error") return r.fire("error");
            for (const c of [...this.connections]) if (c.name === name) c.onversionchange?.call(c, versionEvent("versionchange", null));
            const finish = () => {
                this.databases.delete(name);
                r.fire("success");
            };
            if (outcome === "blocked" || this.#othersOpen(name)) {
                r.fire("blocked", versionEvent("blocked", null));
                this.#waiting.push(() => {
                    if (this.#othersOpen(name)) return false;
                    finish();
                    return true;
                });
                return;
            }
            finish();
        });
        return r;
    }

    /** Another tab opens the database at a higher version: every open connection is told the new version. */
    upgradeElsewhere(name: string) {
        for (const c of [...this.connections]) if (c.name === name) c.onversionchange?.call(c, versionEvent("versionchange", ((this.databases.get(name)?.version ?? 1) + 1) as number));
    }

    /** Another tab deletes the database (a sign-out there): `versionchange` with no new version, then the delete. */
    deleteElsewhere(name: string) {
        const saved = this.deleteOutcome;
        this.deleteOutcome = "ok";
        this.deleteDatabase(name);
        this.deleteOutcome = saved;
    }

    /** The browser closes the connections (storage cleared, for example). */
    closeAll() {
        for (const db of [...this.connections]) {
            db.closed = true;
            db.forced = true;
            this.connections.delete(db);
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

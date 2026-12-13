// One short IndexedDB transaction on a small key-value database of this
// session package's own (the page's device record, the worker's device
// secret). Every failure, whatever its cause, is `{ ok: false }`: the
// callers fail closed and never read a cause into a message.

export type IdbResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

export interface Kv {
    readonly db: string;
    readonly store: string;
}

/** Runs `work` in one transaction (open, work, close) and answers what `work` passed to `done`, once the transaction committed. */
export function transact<T>(factory: IDBFactory, kv: Kv, mode: IDBTransactionMode, work: (store: IDBObjectStore, done: (value: T) => void) => void): Promise<IdbResult<T>> {
    return new Promise((resolve) => {
        let settled = false;
        const settle = (r: IdbResult<T>) => {
            if (!settled) {
                settled = true;
                resolve(r);
            }
        };
        let request: IDBOpenDBRequest;
        try {
            request = factory.open(kv.db, 1);
        } catch {
            return settle({ ok: false });
        }
        request.onupgradeneeded = () => {
            if (!request.result.objectStoreNames.contains(kv.store)) request.result.createObjectStore(kv.store);
        };
        request.onblocked = () => settle({ ok: false });
        request.onerror = () => settle({ ok: false });
        request.onsuccess = () => {
            const db = request.result;
            if (settled) {
                db.close();
                return;
            }
            let hasValue = false;
            let value!: T;
            try {
                const tx = db.transaction([kv.store], mode);
                tx.oncomplete = () => {
                    db.close();
                    settle(hasValue ? { ok: true, value } : { ok: false });
                };
                tx.onabort = () => {
                    db.close();
                    settle({ ok: false });
                };
                work(tx.objectStore(kv.store), (v) => {
                    hasValue = true;
                    value = v;
                });
            } catch {
                db.close();
                settle({ ok: false });
            }
        };
    });
}

/** Deletes a database. A blocked delete answers unavailable rather than hanging. */
export function deleteDatabase(factory: IDBFactory, name: string): Promise<IdbResult<null>> {
    return new Promise((resolve) => {
        try {
            const request = factory.deleteDatabase(name);
            request.onsuccess = () => resolve({ ok: true, value: null });
            request.onerror = () => resolve({ ok: false });
            request.onblocked = () => resolve({ ok: false });
        } catch {
            resolve({ ok: false });
        }
    });
}

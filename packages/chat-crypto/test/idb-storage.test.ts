// The driver's IndexedDB storage, in Node, over a small double of IndexedDB
// (labelled: it models only open, get, put and delete, and lets the test
// fire `versionchange` and `close` on a connection). Chrome runs the real
// thing (test/chrome/page.mjs); these pin the rules a mutation could break
// without Chrome noticing first: a delete (no new version) is `store-deleted`
// for good; an upgrade elsewhere or a closed connection is `store-unavailable`,
// and `recreate()` reopens.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CryptoDriver } from "../src/driver.ts";
import { IndexedDbDriverStorage, indexedDbStorageFactory, StorageUnavailable, StoreDeleted } from "../src/idb-storage.ts";
import { memoryStorageFactory } from "../src/storage.ts";
import { ScriptedCore } from "./support/scripted-core.ts";

/** A test double of the parts of IndexedDB the storage uses. NOT IndexedDB. */
class FakeIndexedDb {
    readonly data = new Map<string, Map<string, unknown>>();
    readonly connections: FakeConnection[] = [];
    open(name: string): IDBOpenDBRequest {
        const r = { result: null as unknown, error: null, onsuccess: null as (() => void) | null, onerror: null, onupgradeneeded: null as (() => void) | null };
        setTimeout(() => {
            if (!this.data.has(name)) this.data.set(name, new Map());
            const c = new FakeConnection(this.data.get(name) as Map<string, unknown>);
            this.connections.push(c);
            r.result = c;
            r.onsuccess?.();
        }, 0);
        return r as unknown as IDBOpenDBRequest;
    }
    deleteDatabase(name: string): IDBOpenDBRequest {
        const r = { onsuccess: null as (() => void) | null, onerror: null };
        setTimeout(() => {
            this.data.delete(name);
            r.onsuccess?.();
        }, 0);
        return r as unknown as IDBOpenDBRequest;
    }
}

class FakeConnection {
    onversionchange: ((e: { newVersion: number | null }) => void) | null = null;
    onclose: (() => void) | null = null;
    closed = false;
    readonly objectStoreNames = { contains: () => true };
    private readonly kv: Map<string, unknown>;
    constructor(kv: Map<string, unknown>) {
        this.kv = kv;
    }
    close(): void {
        this.closed = true;
    }
    transaction() {
        const kv = this.kv;
        const closed = this.closed;
        const tx = { oncomplete: null as (() => void) | null, onerror: null, onabort: null, error: null };
        const later = <T>(f: () => T) => {
            const r = { result: undefined as T | undefined, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null, error: null as unknown };
            setTimeout(() => {
                if (closed) {
                    r.error = new Error("the connection is closed (test)");
                    r.onerror?.();
                    return;
                }
                r.result = f();
                r.onsuccess?.();
            }, 0);
            return r;
        };
        if (closed) throw new Error("InvalidStateError: the connection is closed (test)");
        setTimeout(() => tx.oncomplete?.(), 1);
        return Object.assign(tx, {
            objectStore: () => ({
                get: (k: string) => later(() => kv.get(k)),
                put: (v: unknown, k: string) => later(() => kv.set(k, v)),
                delete: (k: string) => later(() => kv.delete(k)),
            }),
        });
    }
}

const rejects = async (p: Promise<unknown>, kind: new (...a: never[]) => Error) => {
    const e = await p.then(
        () => assert.fail(`expected ${kind.name}`),
        (x: unknown) => x,
    );
    assert.ok(e instanceof kind, `expected ${kind.name}, got ${String(e)}`);
};

describe("the driver's IndexedDB storage (on a double of IndexedDB)", () => {
    test("a version change that names no version (a delete) is store-deleted, for good", async () => {
        const idb = new FakeIndexedDb();
        const s = await IndexedDbDriverStorage.open("x::chat-crypto-driver", 1_000, idb as unknown as IDBFactory);
        await s.write([["k", 1]]);
        (idb.connections[0] as FakeConnection).onversionchange?.({ newVersion: null });
        assert.equal(s.deleted, true);
        await rejects(s.get("k"), StoreDeleted);
        await rejects(s.write([["k", 2]]), StoreDeleted);
    });

    test("an upgrade elsewhere (a new version) is store-unavailable, never deleted; the data is intact", async () => {
        const idb = new FakeIndexedDb();
        const s = await IndexedDbDriverStorage.open("x::chat-crypto-driver", 1_000, idb as unknown as IDBFactory);
        await s.write([["k", 1]]);
        (idb.connections[0] as FakeConnection).onversionchange?.({ newVersion: 2 });
        assert.equal(s.deleted, false, "an upgrade is not a delete");
        await rejects(s.get("k"), StorageUnavailable);
        const again = await IndexedDbDriverStorage.open("x::chat-crypto-driver", 1_000, idb as unknown as IDBFactory);
        assert.equal(await again.get("k"), 1, "reopened: the data is intact");
    });

    test("a connection the platform closed is store-unavailable, never deleted", async () => {
        const idb = new FakeIndexedDb();
        const s = await IndexedDbDriverStorage.open("x::chat-crypto-driver", 1_000, idb as unknown as IDBFactory);
        const c = idb.connections[0] as FakeConnection;
        c.closed = true;
        c.onclose?.();
        assert.equal(s.deleted, false, "a closed connection is not a delete");
        await rejects(s.get("k"), StorageUnavailable);
    });

    test("through the driver: an upgrade answers store-unavailable and recreate() reopens; a delete answers store-deleted, and recreate() too", async () => {
        const idb = new FakeIndexedDb();
        const d = new CryptoDriver({
            core: async () => new ScriptedCore(),
            transport: { send: async () => ({ ok: true, body: "{}" }) },
            storage: indexedDbStorageFactory(memoryStorageFactory(), 1_000, idb as unknown as IDBFactory),
            recreateAfterStop: true,
        });
        const opened = await d.open({ userId: "@alice:test", deviceId: "ALICE", storeName: "x", passphrase: "p" });
        assert.ok(opened.ok);
        (idb.connections.at(-1) as FakeConnection).onversionchange?.({ newVersion: 2 });
        const upgraded = await d.crossSigningStatus();
        assert.equal(!upgraded.ok && upgraded.error.code, "store-unavailable");
        assert.ok((await d.recreate()).ok, "recreate() reopens");
        assert.ok((await d.crossSigningStatus()).ok);
        (idb.connections.at(-1) as FakeConnection).onversionchange?.({ newVersion: null });
        const deleted = await d.crossSigningStatus();
        assert.equal(!deleted.ok && deleted.error.code, "store-deleted");
        const recreated = await d.recreate();
        assert.equal(!recreated.ok && recreated.error.code, "store-deleted");
        assert.ok((await d.close()).ok);
    });
});

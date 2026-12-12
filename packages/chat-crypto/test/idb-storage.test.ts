// The driver's IndexedDB storage, in Node, over a small double of IndexedDB
// (labelled: it models only open, get, put and delete, and lets the test
// fire `versionchange` and `close` on a connection). Chrome runs the real
// thing (test/chrome/page.mjs); these pin the rules a mutation could break
// without Chrome noticing first: a delete (no new version) is `store-deleted`
// for good; an upgrade elsewhere or a closed connection is `store-unavailable`,
// and `recreate()` reopens.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CryptoDriver, type DriverOptions } from "../src/driver.ts";
import { coreDatabaseName, driverDatabaseName, IndexedDbDriverStorage, indexedDbCoreStoreExists, indexedDbStorageFactory, StorageUnavailable, StoreDeleted } from "../src/idb-storage.ts";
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
    async databases(): Promise<{ name: string; version: number }[]> {
        return [...this.data.keys()].map((name) => ({ name, version: 1 }));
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
        // A call that reads the driver's storage (a sync): the closed connection answers store-unavailable.
        const initial = { since: null, nextBatch: "s1", toDevice: [], deviceLists: { changed: [], left: [] }, oneTimeKeyCounts: {}, unusedFallbackKeyTypes: null };
        const upgraded = await d.receiveSync(initial);
        assert.equal(!upgraded.ok && upgraded.error.code, "store-unavailable");
        assert.ok((await d.recreate()).ok, "recreate() reopens");
        assert.ok((await d.receiveSync(initial)).ok);
        (idb.connections.at(-1) as FakeConnection).onversionchange?.({ newVersion: null });
        const deleted = await d.crossSigningStatus();
        assert.equal(!deleted.ok && deleted.error.code, "store-deleted");
        const recreated = await d.recreate();
        assert.equal(!recreated.ok && recreated.error.code, "store-deleted");
        assert.ok((await d.close()).ok);
    });
});

describe("telling a wrong passphrase, an interrupted first open and a half-destroyed store apart (on the double of IndexedDB)", () => {
    const ALICE = { userId: "@alice:test", deviceId: "ALICE", storeName: "w", passphrase: "right" };
    /** A driver whose machine makes its crypto store in the double (as the real one does in IndexedDB). */
    const driver = (idb: FakeIndexedDb, extra: Partial<DriverOptions> = {}) =>
        new CryptoDriver({
            core: async (p) => {
                if (p.storeName) idb.data.set(coreDatabaseName(p.storeName), idb.data.get(coreDatabaseName(p.storeName)) ?? new Map());
                return new ScriptedCore();
            },
            coreStoreExists: indexedDbCoreStoreExists(idb as unknown as IDBFactory),
            transport: { send: async () => ({ ok: true, body: "{}" }) },
            storage: indexedDbStorageFactory(memoryStorageFactory(), 1_000, idb as unknown as IDBFactory),
            recreateAfterStop: true,
            ...extra,
        });

    test("the database list is read by the crypto store's name; a realm without the list skips the check", async () => {
        const idb = new FakeIndexedDb();
        const exists = indexedDbCoreStoreExists(idb as unknown as IDBFactory);
        assert.ok(exists);
        assert.equal(await exists("w"), false);
        idb.data.set(coreDatabaseName("w"), new Map());
        idb.data.set(driverDatabaseName("v"), new Map());
        assert.deepEqual([await exists("w"), await exists("v")], [true, false], "only the crypto store's own database counts");
        assert.equal(indexedDbCoreStoreExists({} as IDBFactory), undefined);
    });

    test("a store opened before is reopened (never store-incomplete); a wrong passphrase answers wrong-passphrase and writes nothing", async () => {
        const idb = new FakeIndexedDb();
        const d = driver(idb);
        assert.ok((await d.open(ALICE)).ok);
        assert.ok((await d.close()).ok);
        const again = await d.open(ALICE);
        assert.ok(again.ok, `reopened: ${JSON.stringify(again)}`);
        assert.ok((await d.close()).ok);
        const before = JSON.stringify([...(idb.data.get(driverDatabaseName("w")) ?? new Map())]);
        const wrong = await d.open({ ...ALICE, passphrase: "wrong" });
        assert.equal(!wrong.ok && wrong.error.code, "wrong-passphrase");
        assert.equal(JSON.stringify([...(idb.data.get(driverDatabaseName("w")) ?? new Map())]), before, "nothing was written under the wrong passphrase");
        assert.ok((await d.open(ALICE)).ok, "the right passphrase still opens it");
        assert.ok((await d.close()).ok);
    });

    test("a first open stopped after the markers and before the machine finished is retried, never store-incomplete", async () => {
        const idb = new FakeIndexedDb();
        let stop = true;
        const d = driver(idb, {
            core: async (p) => {
                if (p.storeName) idb.data.set(coreDatabaseName(p.storeName), new Map());
                if (stop) throw new Error("the page closed while the machine made its store (test)");
                return new ScriptedCore();
            },
        });
        const first = await d.open(ALICE);
        assert.equal(first.ok, false);
        assert.ok(idb.data.has(coreDatabaseName("w")), "the crypto store was made part way");
        stop = false;
        const retried = await d.open(ALICE);
        assert.ok(retried.ok, `retried: ${JSON.stringify(retried)}`);
        assert.ok((await d.close()).ok);
    });

    test("a crypto store whose driver database is gone is still refused with store-incomplete", async () => {
        const idb = new FakeIndexedDb();
        const d = driver(idb);
        assert.ok((await d.open(ALICE)).ok);
        assert.ok((await d.close()).ok);
        idb.data.delete(driverDatabaseName("w"));
        const half = await d.open(ALICE);
        assert.equal(!half.ok && half.error.code, "store-incomplete");
    });
});

describe("lifecycle calls overlapping, on a double of IndexedDB: connections and machines counted", () => {
    const params = (store: string) => ({ userId: "@alice:test", deviceId: "ALICE", storeName: store, passphrase: "p" });
    /** The driver over the double; `bare` takes the lifecycle turn and the open's own number away (the control). */
    function rig(bare = false) {
        const idb = new FakeIndexedDb();
        const machines: ScriptedCore[] = [];
        const options: DriverOptions = {
            core: async () => {
                const c = new ScriptedCore();
                machines.push(c);
                return c;
            },
            transport: { send: async () => ({ ok: true, body: "{}" }) },
            storage: indexedDbStorageFactory(memoryStorageFactory(), 1_000, idb as unknown as IDBFactory),
            recreateAfterStop: true,
        };
        const d = bare
            ? new (class extends CryptoDriver {
                  protected override inLifecycle<T>(fn: () => Promise<T>): Promise<T> {
                      return fn();
                  }
                  protected override openAlive(): boolean {
                      return true;
                  }
              })(options)
            : new CryptoDriver(options);
        const live = () => ({ connections: idb.connections.filter((c) => !c.closed).length, machines: machines.filter((c) => c.calls("close") === 0).length });
        return { d, idb, live };
    }
    const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? "ok" : (r.error as { code: string }).code);

    async function openPlusRecreate(bare: boolean) {
        const { d, live } = rig(bare);
        const opening = d.open(params("r"));
        const recreating = d.recreate();
        const answers = [code(await opening), code(await recreating)];
        const open = live();
        await d.close();
        return { answers, open, closed: live() };
    }

    test("open + recreate: the open answers not-open, the recreate opens; one connection and one machine, none after close", async () => {
        const o = await openPlusRecreate(false);
        assert.deepEqual(o.answers, ["not-open", "ok"]);
        assert.deepEqual(o.open, { connections: 1, machines: 1 });
        assert.deepEqual(o.closed, { connections: 0, machines: 0 });
        const c = await openPlusRecreate(true);
        assert.notDeepEqual([c.answers, c.open, c.closed], [o.answers, o.open, o.closed], `control: ${JSON.stringify(c)}`);
    });

    async function openPlusDestroy(bare: boolean) {
        const { d, idb, live } = rig(bare);
        const opening = d.open(params("x"));
        const destroying = d.destroy("x");
        const answers = [code(await opening), code(await destroying)];
        return { answers, left: [...idb.data.keys()].filter((n) => n === driverDatabaseName("x")), live: live() };
    }

    test("open + destroy: the open answers not-open, the destroy deletes the store; nothing left open, no database left", async () => {
        const o = await openPlusDestroy(false);
        assert.deepEqual(o.answers, ["not-open", "ok"]);
        assert.deepEqual(o.left, []);
        assert.deepEqual(o.live, { connections: 0, machines: 0 });
        const c = await openPlusDestroy(true);
        assert.notDeepEqual([c.answers, c.left, c.live], [o.answers, o.left, o.live], `control: ${JSON.stringify(c)}`);
    });
});

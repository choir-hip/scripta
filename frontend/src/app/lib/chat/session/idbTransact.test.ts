// @vitest-environment node
import { describe, expect, it } from "vitest";
import { deleteDatabase, transact } from "./idbTransact";
import { FakeIndexedDb } from "@/__tests__/support/fakeIndexedDb";

const KV = { db: "test-db", store: "kv" };

describe("idbTransact", () => {
    it("creates the object store on upgrade, runs work, and returns the committed value", async () => {
        const idb = new FakeIndexedDb();
        const write = await transact<string>(idb.asFactory(), KV, "readwrite", (store, done) => {
            store.put({ v: 1 }, "k");
            done("written");
        });
        expect(write).toEqual({ ok: true, value: "written" });

        const read = await transact<unknown>(idb.asFactory(), KV, "readonly", (store, done) => {
            const get = store.get("k");
            get.onsuccess = () => done(get.result);
        });
        expect(read).toEqual({ ok: true, value: { v: 1 } });
        expect(idb.connections.size).toBe(0);
    });

    it("handles an existing object store on upgrade without failing", async () => {
        const idb = new FakeIndexedDb();
        idb.databases.set(KV.db, { version: 0, stores: new Map([[KV.store, new Map([["k", "kept"]])]]), queue: [] });
        const read = await transact<unknown>(idb.asFactory(), KV, "readonly", (store, done) => {
            const get = store.get("k");
            get.onsuccess = () => done(get.result);
        });
        expect(read).toEqual({ ok: true, value: "kept" });
    });

    it("fails closed when open throws, errors, or is blocked (closing any late connection)", async () => {
        const idb = new FakeIndexedDb();
        idb.openOutcome = "throw";
        expect(await transact(idb.asFactory(), KV, "readonly", (_s, done) => done(1))).toEqual({ ok: false });

        idb.openOutcome = "error";
        expect(await transact(idb.asFactory(), KV, "readonly", (_s, done) => done(1))).toEqual({ ok: false });

        // Another connection holds the DB; open is blocked, resolves false, and closes the late connection when unblocked.
        idb.openOutcome = "ok";
        const holder = idb.open(KV.db, 1);
        await new Promise<void>((resolve) => {
            holder.onsuccess = () => resolve();
        });
        idb.openOutcome = "blocked";
        const blocked = await transact(idb.asFactory(), KV, "readonly", (_s, done) => done(1));
        expect(blocked).toEqual({ ok: false });

        idb.openOutcome = "ok";
        holder.result.close();
        await Promise.resolve();
        await Promise.resolve();
        expect(idb.connections.size).toBe(0);
    });

    it("fails closed when transaction creation throws, commit aborts, work throws, or done is never called", async () => {
        const idb = new FakeIndexedDb();
        await transact(idb.asFactory(), KV, "readwrite", (s, done) => {
            s.put("a", "k");
            done(null);
        });

        idb.throwOnTransaction = "InvalidStateError";
        expect(await transact(idb.asFactory(), KV, "readonly", (_s, done) => done(1))).toEqual({ ok: false });
        idb.throwOnTransaction = null;

        idb.failNextCommit = "failed";
        expect(await transact(idb.asFactory(), KV, "readwrite", (s, done) => {
            s.put("b", "k");
            done(null);
        })).toEqual({ ok: false });

        expect(
            await transact(idb.asFactory(), KV, "readonly", () => {
                throw new Error("boom");
            }),
        ).toEqual({ ok: false });

        expect(
            await transact(idb.asFactory(), KV, "readonly", () => {
                // Intentionally never calls done().
            }),
        ).toEqual({ ok: false });
        expect(idb.connections.size).toBe(0);
    });

    it("deleteDatabase deletes when clear, and fails closed on throw, error, or blocked", async () => {
        const idb = new FakeIndexedDb();
        await transact(idb.asFactory(), KV, "readwrite", (s, done) => {
            s.put("a", "k");
            done(null);
        });
        expect(await deleteDatabase(idb.asFactory(), KV.db)).toEqual({ ok: true, value: null });
        expect(idb.databases.has(KV.db)).toBe(false);

        idb.deleteOutcome = "throw";
        expect(await deleteDatabase(idb.asFactory(), KV.db)).toEqual({ ok: false });

        idb.deleteOutcome = "error";
        expect(await deleteDatabase(idb.asFactory(), KV.db)).toEqual({ ok: false });

        idb.deleteOutcome = "blocked";
        expect(await deleteDatabase(idb.asFactory(), KV.db)).toEqual({ ok: false });
    });
});

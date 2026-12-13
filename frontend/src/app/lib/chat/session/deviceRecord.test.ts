// @vitest-environment node
import { describe, expect, it } from "vitest";
import { chatStoreName, DEVICE_DB, indexedDbDeviceRecords } from "./deviceRecord";
import { FakeIndexedDb } from "@/__tests__/support/fakeIndexedDb";

const ALICE = "@alice:hs.test";
const BOB = "@bob:hs.test";

describe("deviceRecord", () => {
    it("derives name-free, unambiguous store names bound to userId and deviceId", () => {
        const a = chatStoreName(ALICE, "DEV1");
        const b = chatStoreName(BOB, "DEV1");
        const a2 = chatStoreName(ALICE, "DEV2");
        expect(a).toBe("chat:%40alice%3Ahs.test:DEV1");
        expect(a).not.toBe(b);
        expect(a).not.toBe(a2);
        expect(a).not.toMatch(/mike|scripta/i);
    });

    it("reads null when empty or malformed, and claims atomically (first writer wins)", async () => {
        const idb = new FakeIndexedDb();
        const records = indexedDbDeviceRecords(idb.asFactory());

        expect(await records.read()).toEqual({ ok: true, value: null });

        expect(await records.claim({ userId: ALICE, deviceId: "DEV1" })).toEqual({
            ok: true,
            value: { userId: ALICE, deviceId: "DEV1" },
        });
        // A second tab claiming a different device gets the standing one without overwriting.
        expect(await records.claim({ userId: BOB, deviceId: "DEV2" })).toEqual({
            ok: true,
            value: { userId: ALICE, deviceId: "DEV1" },
        });
        expect(await records.read()).toEqual({
            ok: true,
            value: { userId: ALICE, deviceId: "DEV1" },
        });

        await records.clear();
        expect(await records.read()).toEqual({ ok: true, value: null });

        // Corrupt records read back as null rather than throwing or trusting bad ids.
        const store = idb.databases.get(DEVICE_DB)!.stores.get("kv")!;
        for (const bad of ["str", null, { v: 2, userId: ALICE, deviceId: "D" }, { v: 1, userId: "not-a-user", deviceId: "D" }]) {
            store.set("record", bad);
            expect(await records.read()).toEqual({ ok: true, value: null });
        }
    });

    it("stores pending device ids per user, filters invalid ids, deduplicates, and bounds at 64", async () => {
        const idb = new FakeIndexedDb();
        const records = indexedDbDeviceRecords(idb.asFactory());

        expect(await records.pending(ALICE)).toEqual({ ok: true, value: [] });
        await records.addPending(ALICE, ["DEV1", "bad\nid", "DEV1", "DEV2"]);
        await records.addPending(BOB, ["BOB1"]);
        expect(await records.pending(ALICE)).toEqual({ ok: true, value: ["DEV1", "DEV2"] });
        expect(await records.pending(BOB)).toEqual({ ok: true, value: ["BOB1"] });

        await records.removePending(ALICE, ["DEV1"]);
        expect(await records.pending(ALICE)).toEqual({ ok: true, value: ["DEV2"] });
        await records.removePending(ALICE, ["DEV2"]);
        expect(await records.pending(ALICE)).toEqual({ ok: true, value: [] });

        // Corrupt pending entry is ignored; capping keeps at most 64 entries.
        const store = idb.databases.get(DEVICE_DB)!.stores.get("kv")!;
        store.set(`pending:${ALICE}`, { v: 1, userId: BOB, ids: ["X"] });
        expect(await records.pending(ALICE)).toEqual({ ok: true, value: [] });
        store.set(`pending:${ALICE}`, "corrupt");
        expect(await records.pending(ALICE)).toEqual({ ok: true, value: [] });

        const many = Array.from({ length: 80 }, (_, i) => `D${i}`);
        await records.addPending(ALICE, many);
        const list = await records.pending(ALICE);
        expect(list.ok && list.value.length).toBe(64);
    });
});

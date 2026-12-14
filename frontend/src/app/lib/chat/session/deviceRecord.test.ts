// @vitest-environment node
import { describe, expect, it } from "vitest";
import { storeName as validateCryptoStoreName } from "../../../../../../packages/chat-crypto/src/validate";
import { chatStoreName, DEVICE_DB, indexedDbDeviceRecords } from "./deviceRecord";
import { FakeIndexedDb } from "@/__tests__/support/fakeIndexedDb";

const ALICE = "@alice:hs.test";
const BOB = "@bob:hs.test";

describe("deviceRecord", () => {
    it("derives name-free, unambiguous store names accepted by chat-crypto", () => {
        const a = chatStoreName(ALICE, "DEV1");
        const b = chatStoreName(BOB, "DEV1");
        const a2 = chatStoreName(ALICE, "DEV2");
        expect(a).toBe("chat:@alice_3ahs.test:DEV1");
        expect(validateCryptoStoreName(a)).toBe(a);
        expect(validateCryptoStoreName(b)).toBe(b);
        expect(validateCryptoStoreName(a2)).toBe(a2);
        expect(a).not.toBe(b);
        expect(a).not.toBe(a2);
        expect(a).not.toMatch(/mike|scripta/i);

        const longUser = `@${"a".repeat(200)}:hs.test`;
        const bounded = chatStoreName(longUser, "DEVICE12345");
        expect(bounded.length).toBeLessThanOrEqual(128);
        expect(validateCryptoStoreName(bounded)).toBe(bounded);

        // Escaping "_" as "_5f" and UTF-8 bytes as "_xx" prevents collisions across _, _5f, and non-ASCII UTF-8 bytes.
        const variantInputs: Array<[string, string]> = [
            ["@a_b:hs.test", "DEV_1"],
            ["@a_5fb:hs.test", "DEV_1"],
            ["@a_b:hs.test", "DEV_5f1"],
            ["@alíce:hs.test", "DEV_é"],
            ["@al_c3_adce:hs.test", "DEV_é"],
            ["@alíce:hs.test", "DEV_c3_a9"],
        ];
        const variantNames = variantInputs.map(([userId, deviceId]) => {
            const name = chatStoreName(userId, deviceId);
            expect(validateCryptoStoreName(name)).toBe(name);
            return name;
        });
        expect(new Set(variantNames).size).toBe(variantInputs.length);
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

// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { indexedDbDeviceRecords } from "./deviceRecord";
import { removeLeftovers } from "./leftovers";
import type { BridgeApi } from "./types";
import { FakeIndexedDb } from "@/__tests__/support/fakeIndexedDb";

const ALICE = "@alice:hs.test";

function make(removeDevice = vi.fn<(id: string) => Promise<void>>(async () => undefined)) {
    const idb = new FakeIndexedDb();
    const records = indexedDbDeviceRecords(idb.asFactory());
    const bridge = { account: vi.fn(), session: vi.fn(), removeDevice } as unknown as BridgeApi;
    return { records, removeDevice, bridge };
}

describe("removeLeftovers", () => {
    it("removes pending and extra device ids except ownDeviceId, and clears them from storage", async () => {
        const { records, removeDevice, bridge } = make();
        await records.addPending(ALICE, ["OLD1", "OWN"]);
        const state = await removeLeftovers({ bridge, records, userId: ALICE, ownDeviceId: "OWN", extra: ["OLD2", "OWN"] });
        expect(state).toBe("none");
        expect(removeDevice.mock.calls.map((c) => c[0])).toEqual(["OLD1", "OLD2"]);
        expect(await records.pending(ALICE)).toEqual({ ok: true, value: ["OWN"] });
    });

    it("treats 404 chat_device_not_found as already removed", async () => {
        const removeDevice = vi.fn().mockRejectedValueOnce(Object.assign(new Error("gone"), { status: 404, code: "chat_device_not_found" }));
        const { records, bridge } = make(removeDevice);
        await records.addPending(ALICE, ["GONE"]);
        expect(await removeLeftovers({ bridge, records, userId: ALICE, ownDeviceId: "OWN" })).toBe("none");
        expect(await records.pending(ALICE)).toEqual({ ok: true, value: [] });
    });

    it("stops on 403 recent_sign_in_required and 403 recent_credential_change, keeping remaining ids", async () => {
        const removeDevice = vi
            .fn()
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(Object.assign(new Error("sign in again"), { status: 403, code: "recent_sign_in_required" }));
        const { records, bridge } = make(removeDevice);
        await records.addPending(ALICE, ["D1", "D2", "D3"]);

        expect(await removeLeftovers({ bridge, records, userId: ALICE, ownDeviceId: "OWN" })).toBe("needs-fresh-sign-in");
        expect(removeDevice).toHaveBeenCalledTimes(2);
        expect(await records.pending(ALICE)).toEqual({ ok: true, value: ["D2", "D3"] });

        removeDevice.mockReset().mockRejectedValueOnce(Object.assign(new Error("wait"), { status: 403, code: "recent_credential_change" }));
        expect(await removeLeftovers({ bridge, records, userId: ALICE, ownDeviceId: "OWN" })).toBe("waiting-cooling-off");
        expect(await records.pending(ALICE)).toEqual({ ok: true, value: ["D2", "D3"] });
    });

    it("returns retry-later when removal fails unexpectedly or storage cannot be read", async () => {
        const removeDevice = vi.fn().mockRejectedValueOnce("network");
        const { records, bridge } = make(removeDevice);
        await records.addPending(ALICE, ["D1"]);
        expect(await removeLeftovers({ bridge, records, userId: ALICE, ownDeviceId: "OWN" })).toBe("retry-later");
        expect(await records.pending(ALICE)).toEqual({ ok: true, value: ["D1"] });

        records.pending = async () => ({ ok: false });
        expect(await removeLeftovers({ bridge, records, userId: ALICE, ownDeviceId: "OWN" })).toBe("retry-later");
    });
});

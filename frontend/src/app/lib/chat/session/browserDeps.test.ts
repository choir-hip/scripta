// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const { getMatrixAccount, createMatrixSession, removeMatrixDevice, clientInstances, storeInstances } = vi.hoisted(() => ({
    getMatrixAccount: vi.fn(),
    createMatrixSession: vi.fn(),
    removeMatrixDevice: vi.fn(),
    clientInstances: [] as Array<{ options: unknown }>,
    storeInstances: [] as Array<{ userId: string; reopen: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }>,
}));

vi.mock("@/app/lib/mikeApi", () => ({
    getMatrixAccount,
    createMatrixSession,
    removeMatrixDevice,
}));

vi.mock("../client", () => ({
    ChatClient: vi.fn(function ChatClient(this: { options: unknown }, options: unknown) {
        this.options = options;
        clientInstances.push(this);
    }),
}));

vi.mock("../store", () => ({
    IndexedDbClientStore: vi.fn(function IndexedDbClientStore(this: { userId: string; reopen: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }, userId: string) {
        this.userId = userId;
        this.reopen = vi.fn(async () => ({ ok: true, value: null }));
        this.destroy = vi.fn(async () => ({ ok: true, value: null }));
        storeInstances.push(this);
    }),
}));

import { browserMissingFeatures, browserSessionDeps, isLoopbackPageOrigin } from "./browserDeps";
import { MatrixSession } from "../matrix/session";

describe("isLoopbackPageOrigin", () => {
    it("allows loopback http only, never https or non-loopback hosts", () => {
        vi.stubGlobal("window", undefined);
        expect(isLoopbackPageOrigin()).toBe(false);

        vi.stubGlobal("window", { location: { protocol: "https:", hostname: "localhost" } });
        expect(isLoopbackPageOrigin()).toBe(false);

        vi.stubGlobal("window", { location: { protocol: "http:", hostname: "example.com" } });
        expect(isLoopbackPageOrigin()).toBe(false);

        vi.stubGlobal("window", { location: { protocol: "http:", hostname: "localhost.evil.com" } });
        expect(isLoopbackPageOrigin()).toBe(false);

        vi.stubGlobal("window", { location: { protocol: "http:", hostname: "127.0.0.1.evil.com" } });
        expect(isLoopbackPageOrigin()).toBe(false);

        vi.stubGlobal("window", { location: { protocol: "http:", hostname: "localhost" } });
        expect(isLoopbackPageOrigin()).toBe(true);

        vi.stubGlobal("window", { location: { protocol: "http:", hostname: "127.0.0.1" } });
        expect(isLoopbackPageOrigin()).toBe(true);

        vi.stubGlobal("window", { location: { protocol: "http:", hostname: "[::1]" } });
        expect(isLoopbackPageOrigin()).toBe(true);
    });
});

describe("browserMissingFeatures", () => {
    it("reports missing browser primitives and passes when present", () => {
        vi.stubGlobal("indexedDB", {});
        vi.stubGlobal("crypto", { subtle: {} });
        vi.stubGlobal("Worker", function Worker() {});
        expect(browserMissingFeatures()).toEqual([]);

        vi.stubGlobal("indexedDB", undefined);
        vi.stubGlobal("crypto", {});
        vi.stubGlobal("Worker", undefined);
        expect(browserMissingFeatures()).toEqual(["indexeddb", "web-crypto", "workers"]);

        vi.stubGlobal("crypto", undefined);
        expect(browserMissingFeatures()).toEqual(["indexeddb", "web-crypto", "workers"]);
    });
});

describe("browserSessionDeps", () => {
    beforeEach(() => {
        clientInstances.length = 0;
        storeInstances.length = 0;
        vi.stubGlobal("indexedDB", {});
    });

    it("wires bridge calls, MatrixSession, transport, client, reopenStore, and destroyClientStore", async () => {
        const ownership = { support: vi.fn(), openOwned: vi.fn(), destroyStore: vi.fn(), takeOverAndDestroy: vi.fn() };
        const makeCryptoClient = vi.fn();
        const deps = browserSessionDeps({ ownership, makeCryptoClient });

        expect(deps.ownership).toBe(ownership);
        expect(deps.makeCryptoClient).toBe(makeCryptoClient);

        await deps.bridge.account();
        expect(getMatrixAccount).toHaveBeenCalledTimes(1);
        const controller = new AbortController();
        await deps.bridge.session(controller.signal);
        expect(createMatrixSession).toHaveBeenCalledWith(controller.signal);
        await deps.bridge.removeDevice("DEV1");
        expect(removeMatrixDevice).toHaveBeenCalledWith("DEV1");

        const session = deps.createMatrixSession({ deviceId: "DEV7" });
        expect(session).toBeInstanceOf(MatrixSession);
        expect(session.deviceId).toBe("DEV7");

        const transport = deps.transportFor(session);
        expect(typeof transport.send).toBe("function");

        vi.stubGlobal("window", { location: { origin: "https://app.example.com" } });

        const handle = deps.createClient({ session, crypto: {} as never, userId: "@alice:hs.test" });
        expect(clientInstances).toHaveLength(1);
        expect(clientInstances[0].options).toMatchObject({ ownOrigin: "https://app.example.com" });
        expect(storeInstances).toHaveLength(1);
        expect(await handle.reopenStore()).toBe(true);
        storeInstances[0].reopen.mockResolvedValueOnce({ ok: false, code: "deleted" });
        expect(await handle.reopenStore()).toBe(false);

        vi.stubGlobal("window", undefined);
        deps.createClient({ session, crypto: {} as never, userId: "@alice:hs.test" });
        expect(clientInstances[1].options).toMatchObject({ ownOrigin: null });

        await deps.destroyClientStore("@alice:hs.test");
        expect(storeInstances[2].destroy).toHaveBeenCalledTimes(1);
    });
});

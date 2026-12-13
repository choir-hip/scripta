// The worker entry's wiring, with the release's modules replaced: the order
// (test doubles forbidden before anything else, the binding loaded before the
// worker listens) and what it serves. That the real modules load and answer in
// a browser is scripts/chat-crypto-smoke.mjs (docs/chat-client.md).
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const served: { endpoint: unknown; makePort: (transport: unknown) => unknown }[] = [];
let initDone!: () => void;

vi.mock("@/vendor/chat-crypto/binding/index", () => ({
    initAsync: vi.fn((...args: unknown[]) => {
        calls.push(`initAsync(${args.length})`);
        return new Promise<void>((resolve) => {
            initDone = () => {
                calls.push("initAsync resolved");
                resolve();
            };
        });
    }),
}));
vi.mock("@/vendor/chat-crypto/js/index.js", () => ({
    forbidTestDoubles: vi.fn(() => calls.push("forbidTestDoubles")),
}));
vi.mock("@/vendor/chat-crypto/js/wasm/index.js", () => ({
    WasmCrypto: vi.fn(function WasmCrypto(this: { options: unknown }, options: unknown) {
        this.options = options;
    }),
}));
vi.mock("./session/deviceSecret", () => ({
    withDeviceSecret: vi.fn((port: unknown, deps: unknown) => {
        calls.push("withDeviceSecret");
        return { secreted: port, deps };
    }),
}));
vi.mock("@/vendor/chat-crypto/js/worker-protocol/index.js", () => ({
    serveCryptoPort: vi.fn((endpoint: unknown, makePort: (transport: unknown) => unknown) => {
        calls.push("serveCryptoPort");
        served.push({ endpoint, makePort });
        return { close: () => {} };
    }),
    withStoreLocks: vi.fn((port: unknown) => {
        calls.push("withStoreLocks");
        return { locked: port };
    }),
}));

describe("crypto.worker", () => {
    beforeEach(() => {
        calls.length = 0;
        served.length = 0;
        vi.resetModules();
    });

    it("forbids test doubles first, loads the binding from its own URL, then serves WasmCrypto, wrapped in the store locks, on the worker's scope", async () => {
        const loading = import("./crypto.worker");
        await vi.waitFor(() => expect(calls).toContain("initAsync(0)"));
        // Nothing listens until the module is loaded.
        expect(calls).toEqual(["forbidTestDoubles", "initAsync(0)"]);
        expect(served).toEqual([]);

        initDone();
        await loading;
        expect(calls).toEqual(["forbidTestDoubles", "initAsync(0)", "initAsync resolved", "serveCryptoPort"]);
        expect(served).toHaveLength(1);
        expect(served[0].endpoint).toBe(self);

        const binding = await import("@/vendor/chat-crypto/binding/index");
        const { WasmCrypto } = await import("@/vendor/chat-crypto/js/wasm/index.js");
        const transport = { send: vi.fn() };
        // What is served is the driver wrapped in the device secret, inside the store's locks, never the bare driver.
        const wrapped = served[0].makePort(transport) as { locked: { secreted: { options: unknown }; deps: { indexedDB: unknown; getRandomValues: (b: Uint8Array) => Uint8Array } } };
        expect(calls.slice(-2)).toEqual(["withDeviceSecret", "withStoreLocks"]);
        expect(wrapped.locked.deps.indexedDB).toBe(self.indexedDB);
        expect(wrapped.locked.deps.getRandomValues(new Uint8Array(4))).toHaveLength(4);
        const port = wrapped.locked.secreted;
        expect(port).toBeInstanceOf(WasmCrypto);
        expect(WasmCrypto).toHaveBeenCalledTimes(1);
        expect(port.options).toEqual({ binding, transport });
        expect((port.options as { binding: unknown }).binding).toBe(binding);
    });
});

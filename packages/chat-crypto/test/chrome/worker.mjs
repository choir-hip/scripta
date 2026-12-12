// A dedicated worker running WasmCrypto over the worker protocol: what the
// web app's crypto worker does. The binding is the built package (served at
// /binding/), the port the built package (/dist/). One message outside the
// protocol, for this test only: { t: "test-trap" } makes the module trap
// (a synchronous panic in an upstream call on a throwaway machine).
import * as binding from "/binding/index.mjs";
import { WasmCrypto } from "/dist/wasm/index.js";
import { serveCryptoPort } from "/dist/worker-protocol/index.js";

await binding.initAsync();

self.addEventListener("message", async (e) => {
    if (e.data?.t !== "test-trap") return;
    const m = await binding.OlmMachine.initialize(new binding.UserId("@trap:test"), new binding.DeviceId("TRAP"));
    try {
        m.getUserDevices(new binding.UserId("@trap:test"), Number.NaN);
    } catch {
        // The RuntimeError: expected.
    }
    self.postMessage({ t: "test-trapped", healthy: binding.hybridModuleHealthy() });
});

serveCryptoPort(self, (transport) => new WasmCrypto({ binding, transport }));

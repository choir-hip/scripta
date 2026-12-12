// A Node worker thread serving `WasmCrypto` over the worker protocol: what
// a browser's dedicated worker does, with `worker_threads`. Each worker
// loads its own instance of the binding, so a trap stops only this one.
//
// One message outside the protocol, for the tests only: { t: "test-trap" }
// makes the module trap (a synchronous panic in an upstream call on a
// throwaway machine, the same one the binding's own trap test uses).

import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { serveCryptoPort, type Endpoint } from "../../src/worker-protocol/index.ts";
import { WasmCrypto } from "../../src/wasm/index.ts";
import type { HybridBinding } from "../../src/wasm/binding.ts";

const port = parentPort;
if (!port) throw new Error("run as a worker thread");

type Listener = (event: { readonly data: unknown }) => void;
const wrapped = new Map<Listener, (data: unknown) => void>();
const endpoint: Endpoint = {
    postMessage: (m) => port.postMessage(m),
    addEventListener: (_type, l) => {
        const f = (data: unknown) => l({ data });
        wrapped.set(l, f);
        port.on("message", f);
    },
    removeEventListener: (_type, l) => {
        const f = wrapped.get(l);
        if (f) port.off("message", f);
    },
};

const binding = (await import(pathToFileURL(`${(workerData as { pkg: string }).pkg}/node.mjs`).href)) as HybridBinding & { initAsync(): Promise<void> };
await binding.initAsync();
/** The upstream call the trap uses, with its timeout argument (the package itself never passes one). */
type Trappable = { getUserDevices(user: unknown, timeoutSecs: number): unknown };

port.on("message", (m: unknown) => {
    if ((m as { t?: unknown })?.t !== "test-trap") return;
    void (async () => {
        const m2 = (await binding.OlmMachine.initialize(new binding.UserId("@trap:test"), new binding.DeviceId("TRAP"))) as unknown as Trappable;
        try {
            // Duration::from_secs_f64(NaN) panics inside the call: a trap; the panic hook marks the module stopped.
            m2.getUserDevices(new binding.UserId("@trap:test"), Number.NaN);
        } catch {
            // The RuntimeError: expected.
        }
        port.postMessage({ t: "test-trapped", healthy: binding.hybridModuleHealthy() });
    })();
});

serveCryptoPort(endpoint, (transport) => new WasmCrypto({ binding, transport }));

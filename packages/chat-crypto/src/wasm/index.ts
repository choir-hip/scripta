// The port over the built WebAssembly binding. The binding module is handed
// in (`binding`): this package never imports it by path. S3.7f wires the
// checked-in build for the web app; tests pass the release build from the
// machine's shared build folder (binding.sh prints where).
//
// Run it in a dedicated worker (worker-protocol/): a stopped module cannot
// be unloaded from its realm, so after a stop `recreate()` here answers
// `module-stopped` with `restartRealm: true`, and the worker protocol's
// client starts a new worker and opens the store again there.

import { CryptoDriver, type DriverLimits } from "../driver.ts";
import { deleteDatabase, indexedDbStorageFactory } from "../idb-storage.ts";
import { memoryStorageFactory, type DriverStorageFactory } from "../storage.ts";
import type { CryptoTransport } from "../transport.ts";
import type { HybridBinding } from "./binding.ts";
import { DEFAULT_WASM_OPTIONS, WasmCore, type WasmCoreOptions } from "./core.ts";

export type { HybridBinding } from "./binding.ts";
export { WasmCore, DEFAULT_WASM_OPTIONS, type WasmCoreOptions } from "./core.ts";

export interface WasmCryptoOptions {
    /** The loaded `hybrid-crypto-wasm` module (its `initAsync` is called before the first open). */
    readonly binding: HybridBinding;
    readonly transport: CryptoTransport;
    /** The driver's storage. Default: IndexedDB where the realm has it, memory otherwise. */
    readonly storage?: DriverStorageFactory;
    readonly timeouts?: Partial<WasmCoreOptions>;
    readonly limits?: Partial<DriverLimits>;
}

export class WasmCrypto extends CryptoDriver {
    constructor(options: WasmCryptoOptions) {
        const binding = options.binding;
        const timeouts = { ...DEFAULT_WASM_OPTIONS, ...options.timeouts };
        const memory = memoryStorageFactory();
        const storage = options.storage ?? (typeof indexedDB === "undefined" ? memory : indexedDbStorageFactory(memory, timeouts.openTimeoutMs));
        super({
            core: async (params) => {
                await binding.initAsync?.();
                return WasmCore.open(binding, params, timeouts);
            },
            // The crypto store's two databases (upstream's IndexedDB store names them so).
            destroyCoreStore:
                typeof indexedDB === "undefined"
                    ? undefined
                    : async (name) => {
                          await deleteDatabase(`${name}::matrix-sdk-crypto`, timeouts.openTimeoutMs);
                          await deleteDatabase(`${name}::matrix-sdk-crypto-meta`, timeouts.openTimeoutMs);
                      },
            // Read from the database list (where the realm has it): the store's main database by upstream's name.
            coreStoreExists:
                typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function"
                    ? undefined
                    : async (name) => {
                          const all = await indexedDB.databases();
                          return all.some((d) => d.name === `${name}::matrix-sdk-crypto`);
                      },
            transport: options.transport,
            storage,
            // A stopped module stays stopped in its realm: re-creation is a new worker.
            recreateAfterStop: false,
            limits: options.limits,
        });
    }
}

// The port over the built WebAssembly binding. The binding module is handed
// in (`binding`): this package never imports it by path. S3.7f wires the
// checked-in build for the web app; tests pass the release build from the
// machine's shared build folder (binding.sh prints where).
//
// Run it in a dedicated worker (worker-protocol/): a stopped module cannot
// be unloaded from its realm, so after a stop `recreate()` here answers
// `module-stopped` with `restartRealm: true`, and the worker protocol's
// client starts a new worker and opens the store again there.
import { CryptoDriver } from "../driver.js";
import { coreDatabaseName, deleteDatabase, indexedDbCoreStoreExists, indexedDbStorageFactory } from "../idb-storage.js";
import { memoryStorageFactory } from "../storage.js";
import { DEFAULT_WASM_OPTIONS, WasmCore } from "./core.js";
export { WasmCore, DEFAULT_WASM_OPTIONS } from "./core.js";
export class WasmCrypto extends CryptoDriver {
    constructor(options) {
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
            destroyCoreStore: typeof indexedDB === "undefined"
                ? undefined
                : async (name) => {
                    await deleteDatabase(coreDatabaseName(name), timeouts.openTimeoutMs);
                    await deleteDatabase(`${name}::matrix-sdk-crypto-meta`, timeouts.openTimeoutMs);
                },
            // Read from the database list (where the realm has it): the store's main database by upstream's name.
            coreStoreExists: indexedDbCoreStoreExists(),
            transport: options.transport,
            storage,
            // A stopped module stays stopped in its realm: re-creation is a new worker.
            recreateAfterStop: false,
            limits: options.limits,
            refuseUsers: options.refuseUsers,
        });
    }
}

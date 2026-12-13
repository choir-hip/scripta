import { CryptoDriver, type DriverLimits } from "../driver.ts";
import { type DriverStorageFactory } from "../storage.ts";
import type { CryptoTransport } from "../transport.ts";
import type { HybridBinding } from "./binding.ts";
import { type WasmCoreOptions } from "./core.ts";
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
    readonly refuseUsers?: (userId: string) => boolean;
}
export declare class WasmCrypto extends CryptoDriver {
    constructor(options: WasmCryptoOptions);
}

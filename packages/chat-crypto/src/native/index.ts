// Node-only durable SQLite native crypto port (`NativeCrypto`).
// Runs the exact same `CryptoDriver` state machine, trust rules, replay
// protection, and recipient refusals as `WasmCrypto`, backed by `NativeCore`
// and durable SQLite `NativeDriverStorage` via the `hybrid-crypto-host` sidecar.

import { existsSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { CryptoDriver, type DriverLimits } from "../driver.ts";
import { memoryStorageFactory, type DriverStorageFactory } from "../storage.ts";
import type { CryptoTransport } from "../transport.ts";
import { NativeCore, type NativeCoreOptions } from "./core.ts";
import { DEFAULT_NATIVE_TIMEOUTS, resolveHostBinaryPath, type HostTimeouts } from "./rpc.ts";
import { createHostCoordinator, nativeStorageFactory, resolveStoreDir } from "./storage.ts";

export { NativeCore, type NativeCoreOptions, type RoomKeyCounts } from "./core.ts";
export { DEFAULT_NATIVE_TIMEOUTS, HostSession, resolveHostBinaryPath, type HostTimeouts } from "./rpc.ts";
export { NativeDriverStorage, nativeStorageFactory, resolveStoreDir } from "./storage.ts";

const CRYPTO_DB_FILENAME = "matrix-sdk-crypto.sqlite3";
const WRITER_LOCK_FILENAME = ".writer.lock";

export interface NativeCryptoOptions {
    readonly transport: CryptoTransport;
    /** Directory where per-store SQLite directories are created for persistent stores. */
    readonly storeRoot?: string;
    /** Path to the `hybrid-crypto-host` executable. Defaults to `HYBRID_CRYPTO_HOST_BIN` or standard build dirs. */
    readonly hostBinaryPath?: string;
    /** Optional override for driver storage (defaults to SQLite `driver_kv` when `storeRoot` is set). */
    readonly storage?: DriverStorageFactory;
    readonly timeouts?: Partial<HostTimeouts>;
    readonly limits?: Partial<DriverLimits>;
    readonly refuseUsers?: (userId: string) => boolean;
}

export class NativeCrypto extends CryptoDriver {
    constructor(options: NativeCryptoOptions) {
        const binaryPath = resolveHostBinaryPath(options.hostBinaryPath);
        const timeouts: HostTimeouts = { ...DEFAULT_NATIVE_TIMEOUTS, ...options.timeouts };
        const coordinator = createHostCoordinator(binaryPath);
        const memory = memoryStorageFactory();
        const storage =
            options.storage ??
            (options.storeRoot
                ? nativeStorageFactory({
                      storeRoot: options.storeRoot,
                      coordinator,
                      memoryFallback: memory,
                      timeouts,
                  })
                : memory);

        const coreOptions: NativeCoreOptions = {
            hostBinaryPath: binaryPath,
            storeRoot: options.storeRoot,
            callTimeoutMs: timeouts.callTimeoutMs,
            syncTimeoutMs: timeouts.syncTimeoutMs,
            openTimeoutMs: timeouts.openTimeoutMs,
        };

        super({
            core: (params) => NativeCore.open(params, coreOptions, coordinator),
            destroyCoreStore: options.storeRoot
                ? async (name) => {
                      const storeDir = resolveStoreDir(options.storeRoot as string, name);
                      for (const suffix of ["", "-wal", "-shm"]) {
                          const dbFile = join(storeDir, `${CRYPTO_DB_FILENAME}${suffix}`);
                          if (existsSync(dbFile)) unlinkSync(dbFile);
                      }
                      const lockFile = join(storeDir, WRITER_LOCK_FILENAME);
                      if (existsSync(lockFile)) unlinkSync(lockFile);
                      if (existsSync(storeDir)) {
                          rmSync(storeDir, { recursive: true });
                      }
                  }
                : undefined,
            coreStoreExists: options.storeRoot
                ? async (name) => {
                      const storeDir = resolveStoreDir(options.storeRoot as string, name);
                      return existsSync(join(storeDir, CRYPTO_DB_FILENAME));
                  }
                : undefined,
            transport: options.transport,
            storage,
            // Each open spawns a dedicated sidecar process, so recreate() always starts clean.
            recreateAfterStop: true,
            limits: options.limits,
            refuseUsers: options.refuseUsers,
        });
    }
}

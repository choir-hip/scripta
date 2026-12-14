// Durable SQLite-backed DriverStorage over `hybrid-crypto-host`'s `driver_kv` table.
// Paired with `CryptoDriver`'s `SealedDriverStorage` when a store passphrase is used.

import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { CoreError } from "../core.ts";
import { StorageFailure, StorageUnavailable, type DriverStorage, type DriverStorageFactory } from "../storage.ts";
import * as v from "../validate.ts";
import { DEFAULT_NATIVE_TIMEOUTS, HostSession, type HostTimeouts } from "./rpc.ts";

const KV_DB_FILENAME = "driver-kv.sqlite3";

/**
 * Bijectively maps a validated `storeName` to a path-traversal-free directory
 * inside `storeRoot`.
 */
export function resolveStoreDir(storeRoot: string, storeName: string): string {
    const checked = v.storeName(storeName);
    if (checked === null) {
        throw new v.InvalidArgument("storeName", "must name a stored store");
    }
    const rootAbs = resolve(storeRoot);
    const encoded = `store-${Buffer.from(checked, "utf8").toString("base64url")}`;
    const candidate = resolve(rootAbs, encoded);
    if (!candidate.startsWith(`${rootAbs}${sep}`)) {
        throw new v.InvalidArgument("storeName", "resolved outside storeRoot");
    }
    return candidate;
}

/** Coordinates an active `HostSession` per open so storage and core share one writer lock. */
export interface HostCoordinator {
    acquireForStorage(storeDir: string): HostSession;
    takeOrSpawnForCore(storeDir: string | null): HostSession;
    spawnSession(): HostSession;
    releaseSession(session: HostSession): void;
}

export function createHostCoordinator(binaryPath: string): HostCoordinator {
    const activeByDir = new Map<string, HostSession>();
    return {
        acquireForStorage(storeDir: string): HostSession {
            const session = HostSession.spawn(binaryPath);
            activeByDir.set(storeDir, session);
            return session;
        },
        takeOrSpawnForCore(storeDir: string | null): HostSession {
            if (storeDir !== null) {
                const existing = activeByDir.get(storeDir);
                if (existing && existing.healthy()) {
                    activeByDir.delete(storeDir);
                    return existing;
                }
                activeByDir.delete(storeDir);
            }
            return HostSession.spawn(binaryPath);
        },
        spawnSession(): HostSession {
            return HostSession.spawn(binaryPath);
        },
        releaseSession(session: HostSession): void {
            for (const [dir, s] of activeByDir) {
                if (s === session) {
                    activeByDir.delete(dir);
                }
            }
        },
    };
}

export class NativeDriverStorage implements DriverStorage {
    private readonly session: HostSession;
    private readonly kvDbPath: string;
    private readonly timeouts: HostTimeouts;
    private readonly coordinator: HostCoordinator | null;
    private closed = false;

    private constructor(
        session: HostSession,
        kvDbPath: string,
        timeouts: HostTimeouts,
        coordinator: HostCoordinator | null,
    ) {
        this.session = session;
        this.kvDbPath = kvDbPath;
        this.timeouts = timeouts;
        this.coordinator = coordinator;
    }

    static async open(
        storeDir: string,
        session: HostSession,
        timeouts: HostTimeouts = DEFAULT_NATIVE_TIMEOUTS,
        coordinator: HostCoordinator | null = null,
    ): Promise<NativeDriverStorage> {
        try {
            await session.call("kv_open", { storeDir, readOnly: false }, timeouts.openTimeoutMs);
            session.attachKv();
            return new NativeDriverStorage(session, join(storeDir, KV_DB_FILENAME), timeouts, coordinator);
        } catch (e) {
            coordinator?.releaseSession(session);
            await session.shutdown().catch(() => undefined);
            if (e instanceof CoreError && e.code === "store-unavailable") {
                throw new StorageUnavailable(e.message);
            }
            throw new StorageFailure(e instanceof Error ? e.message : "kv_open failed");
        }
    }

    get deleted(): boolean {
        return !this.closed && !existsSync(this.kvDbPath);
    }

    async get(key: string): Promise<unknown> {
        if (this.closed) throw new StorageFailure("read from closed storage");
        try {
            const res = (await this.session.call("kv_get", { key }, this.timeouts.callTimeoutMs)) as {
                valueBase64: string | null;
            };
            if (res.valueBase64 === null) return undefined;
            const json = Buffer.from(res.valueBase64, "base64").toString("utf8");
            return JSON.parse(json) as unknown;
        } catch (e) {
            if (e instanceof CoreError && e.code === "module-stopped") {
                throw e;
            }
            if (e instanceof CoreError && e.code === "store-unavailable") {
                throw new StorageUnavailable(e.message);
            }
            throw new StorageFailure(e instanceof Error ? e.message : "read");
        }
    }

    async write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
        if (this.closed) throw new StorageFailure("write to closed storage");
        const encoded = entries.map(([key, value]) => ({
            key,
            valueBase64: value === undefined ? null : Buffer.from(JSON.stringify(value), "utf8").toString("base64"),
        }));
        try {
            await this.session.call("kv_write_batch", { entries: encoded }, this.timeouts.callTimeoutMs);
        } catch (e) {
            if (e instanceof CoreError && e.code === "module-stopped") {
                throw e;
            }
            if (e instanceof CoreError && e.code === "store-unavailable") {
                throw new StorageUnavailable(e.message);
            }
            throw new StorageFailure(e instanceof Error ? e.message : "write");
        }
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.coordinator?.releaseSession(this.session);
        await this.session.detachKv();
    }
}

export interface NativeStorageFactoryOptions {
    readonly storeRoot: string;
    readonly coordinator: HostCoordinator;
    readonly memoryFallback: DriverStorageFactory;
    readonly timeouts?: HostTimeouts;
}

export function nativeStorageFactory(options: NativeStorageFactoryOptions): DriverStorageFactory {
    const timeouts = options.timeouts ?? DEFAULT_NATIVE_TIMEOUTS;
    return {
        async open(storeName: string | null): Promise<DriverStorage> {
            if (storeName === null) {
                return options.memoryFallback.open(null);
            }
            const storeDir = resolveStoreDir(options.storeRoot, storeName);
            const session = options.coordinator.acquireForStorage(storeDir);
            return NativeDriverStorage.open(storeDir, session, timeouts, options.coordinator);
        },
        async destroy(storeName: string | null): Promise<void> {
            if (storeName === null) {
                await options.memoryFallback.destroy(null);
                return;
            }
            const storeDir = resolveStoreDir(options.storeRoot, storeName);
            const session = options.coordinator.spawnSession();
            try {
                await session.call("kv_destroy", { storeDir }, timeouts.openTimeoutMs);
            } catch (e) {
                if (e instanceof CoreError && e.code === "store-unavailable") {
                    throw new StorageUnavailable(e.message);
                }
                throw new StorageFailure(e instanceof Error ? e.message : "kv_destroy failed");
            } finally {
                await session.shutdown().catch(() => undefined);
            }
        },
    };
}

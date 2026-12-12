// chat-crypto: the crypto interface the chat client codes against, and the
// driver that keeps the hybrid build's caller rules. See README.md.

export * from "./port.ts";
export type { CryptoTransport, OutgoingRequest, RequestKind, TransportResponse } from "./transport.ts";
export {
    CoreError,
    type CoreErrorCode,
    type CoreFactory,
    type CoreStoreDestroyer,
    type CoreOpenParams,
    type CryptoCore,
    type CoreSyncInput,
    type CoreToDevice,
    type CoreDecrypted,
    type CoreIdentity,
    type CoreDevice,
    type CoreCrossSigning,
    type CoreBootstrap,
    type CoreVerification,
    type CorePrekeyHealth,
} from "./core.ts";
export { CryptoDriver, DEFAULT_LIMITS, HOLD_MS, HYBRID_ROOM_ALGORITHM, type DriverLimits, type DriverOptions } from "./driver.ts";
export { MemoryDriverStorage, memoryStorageFactory, StorageFailure, StorageUnavailable, StoreDeleted, type DriverStorage, type DriverStorageFactory } from "./storage.ts";
export { IndexedDbDriverStorage, indexedDbStorageFactory, deleteDatabase, driverDatabaseName } from "./idb-storage.ts";
export { SealedDriverStorage, driverKeys, type DriverKeys } from "./sealed-storage.ts";
export { BUCKET, MAX_INDEX, ReplayGuard, type ReplayVerdict } from "./replay.ts";
export { WINDOW as DEDUPE_WINDOW } from "./dedupe.ts";
export { forbidTestDoubles, testDoublesForbidden } from "./guard.ts";
export {
    OWNERSHIP_PROTOCOL_VERSION,
    StoreOwnership,
    ownershipFor,
    storeLockName,
    handOverChannelName,
    browserOwnershipEnv,
    ownershipSupport,
    parseOwnershipMessage,
    acquireStore,
    takeOverStore,
    openOwned,
    openReader,
    destroyStore,
    type AcquireOptions,
    type AcquireResult,
    type ChannelLike,
    type DestroyStoreResult,
    type HandOverService,
    type Holder,
    type HoldEnd,
    type HoldLoss,
    type HoldRole,
    type LockInfoLike,
    type LockLike,
    type LockManagerLike,
    type LockRequestOptions,
    type MissingFeature,
    type OpenOwnedOptions,
    type OpenOwnedResult,
    type OwnedStore,
    type OwnershipClock,
    type OwnershipEnd,
    type OwnershipEnv,
    type OwnershipMessage,
    type OwnershipSupport,
    type StoppableCryptoPort,
    type StoreLock,
    type TakeOverOptions,
} from "./ownership.ts";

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
    MIN_BOUND_MS,
    MAX_BOUND_MS,
    RELEASE_MARGIN_MS,
    DEFAULT_CLOSE_WITHIN_MS,
    DEFAULT_DECIDE_WITHIN_MS,
    storeLockName,
    browserOwnershipEnv,
    ownershipSupport,
    openOwned,
    openReader,
    destroyStore,
    takeOverAndDestroy,
    isOwnershipUnknown,
    type ChannelLike,
    type ClientFactory,
    type DestroyStoreResult,
    type HandOverReason,
    type HandOverRequest,
    type Holder,
    type HeldWhile,
    type HoldLoss,
    type HoldRole,
    type LockInfoLike,
    type LockLike,
    type LockManagerLike,
    type LockRequestOptions,
    type MissingFeature,
    type OpenOwnedOptions,
    type OpenOwnedResult,
    type OwnedStatus,
    type OwnedStore,
    type OwnershipClock,
    type OwnershipEnd,
    type OwnershipEnv,
    type OwnershipSupport,
    type StoppableCryptoPort,
    type TransportGuard,
} from "./ownership.ts";

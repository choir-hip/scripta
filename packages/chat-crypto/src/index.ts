// chat-crypto: the crypto interface the chat client codes against, and the
// driver that keeps the hybrid build's caller rules. See README.md.

export * from "./port.ts";
export type { CryptoTransport, OutgoingRequest, RequestKind, TransportResponse } from "./transport.ts";
export {
    CoreError,
    type CoreErrorCode,
    type CoreFactory,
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
export { MemoryDriverStorage, memoryStorageFactory, type DriverStorage, type DriverStorageFactory } from "./storage.ts";
export { IndexedDbDriverStorage, indexedDbStorageFactory } from "./idb-storage.ts";
export { BUCKET, MAX_INDICES_PER_SESSION, MAX_SESSIONS } from "./replay.ts";
export { WINDOW as DEDUPE_WINDOW } from "./dedupe.ts";
export { forbidTestDoubles, testDoublesForbidden } from "./guard.ts";

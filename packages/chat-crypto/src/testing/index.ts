// A TEST DOUBLE. NOT ENCRYPTION. The `testing` entry point: `FakeCrypto`, a
// deterministic in-memory `CryptoPort` for developing and testing the chat
// client without the WebAssembly build. It is the real driver (every caller
// rule, error and verdict of the port) over `FakeCore`, which has no
// cryptography: its "ciphertext" carries the plaintext in a field named
// `chat_crypto_test_double_NOT_ENCRYPTED`.
//
// It refuses to construct when `NODE_ENV` is "production" (read so that a
// bundler inlines it) or after `forbidTestDoubles()` (the main entry point)
// was called in its realm, and refuses any transport not marked with
// `testTransport()`: a fake cannot be pointed at a real homeserver by
// accident. Its algorithm names are its own (`FAKE_ROOM_ALGORITHM`), never
// the hybrid build's. Nothing in the main or `wasm` entry points imports
// it.

import { CryptoDriver, type DriverLimits } from "../driver.ts";
import { testDoublesForbidden } from "../guard.ts";
import { memoryStorageFactory, type DriverStorageFactory } from "../storage.ts";
import type { CryptoTransport } from "../transport.ts";
import { FAKE_ROOM_ALGORITHM, FakeCore, newFakeStore, type FakeControls, type FakeStoreState } from "./fake-core.ts";

export { FakeCore, NOT_ENCRYPTED_FIELD, FAKE_OLM_ALGORITHM, FAKE_ROOM_ALGORITHM, type FakeControls, type FakeStoreState } from "./fake-core.ts";

/**
 * The transports `testTransport()` marked. Private to this module: no
 * property, symbol or registry entry marks one, so nothing outside can
 * forge the mark (a `Symbol.for` key could be set by anyone in the realm).
 */
const MARKED = new WeakSet<object>();

/** Marks a transport as a test one (an in-memory homeserver or a test server): the only kind `FakeCrypto` accepts. */
export function testTransport<T extends CryptoTransport>(transport: T): T {
    MARKED.add(transport);
    return transport;
}

function isTestTransport(t: unknown): boolean {
    return typeof t === "object" && t !== null && MARKED.has(t);
}

/** Fake "stores" by name, shared in this realm (so a reopen or `recreate()` finds what was there, like a store on disk). */
const STORES = new Map<string, FakeStoreState>();

export interface FakeCryptoOptions {
    readonly transport: CryptoTransport;
    readonly storage?: DriverStorageFactory;
    readonly limits?: Partial<DriverLimits>;
    readonly refuseUsers?: (userId: string) => boolean;
}

export class FakeCrypto extends CryptoDriver {
    /** What the test can make the fake do: fail syncs, stop the module, set prekey health, move the clock. */
    readonly controls: FakeControls;

    constructor(options: FakeCryptoOptions) {
        if (testDoublesForbidden()) {
            throw new Error("FakeCrypto is a test double with no encryption: it refuses to run in a production build");
        }
        if (!isTestTransport(options?.transport)) {
            throw new Error("FakeCrypto is a test double with no encryption: give it a transport marked with testTransport()");
        }
        const state = { failSyncs: 0, stopped: null as string | null, offset: 0 };
        let current: FakeStoreState | null = null;
        super({
            core: async (params) => {
                // A recreated instance starts with the module running again (a fresh "realm").
                state.stopped = null;
                let store: FakeStoreState;
                if (params.storeName === null) store = newFakeStore();
                else {
                    store = STORES.get(params.storeName) ?? newFakeStore();
                    STORES.set(params.storeName, store);
                }
                current = store;
                return new FakeCore(params, store, state);
            },
            destroyCoreStore: async (name) => {
                STORES.delete(name);
            },
            roomAlgorithm: FAKE_ROOM_ALGORITHM,
            transport: options.transport,
            storage: options.storage ?? memoryStorageFactory(),
            recreateAfterStop: true,
            limits: options.limits,
            refuseUsers: options.refuseUsers,
        });
        this.controls = {
            get failSyncs() {
                return state.failSyncs;
            },
            set failSyncs(n: number) {
                state.failSyncs = n;
            },
            stop(reason = "stopped by the test") {
                state.stopped = reason;
            },
            setHealth(health) {
                if (current) current.health = { ...current.health, ...health };
            },
            advance(ms: number) {
                state.offset += ms;
            },
        };
    }
}

/** Forgets every fake store of this realm (between tests). */
export function resetFakeStores(): void {
    STORES.clear();
}

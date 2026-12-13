// The device's secret: 32 random bytes that seal the crypto store and the
// driver's records at rest. Made in the worker the first time a device opens
// its store, kept in the worker's own IndexedDB database beside the store
// (`<store>::device-secret`), and read only here, inside the worker. The
// page opens with `passphrase: null`, so the secret is never in a protocol
// message, never in page memory, and never sent anywhere
// (packages/chat-crypto/README.md, "The device secret"; design C.1).
//
// The rules, each with its test:
// - One secret per store, ever. It is made only when the store is new (no
//   `<store>::*` database and no secret). A store that exists without its
//   secret is a lost device: nothing is opened and no new secret is made
//   (`store-deleted`; a second secret would only fail every open as
//   `wrong-passphrase`). A platform that cannot list its databases cannot
//   tell a new store from a lost one, so it opens nothing.
// - The secret is written before the first open and read back before it is
//   used; the write is a compare-and-set inside one transaction, so two
//   workers racing cannot leave two secrets.
// - A page that names a passphrase is refused: the secret is not the page's
//   to choose.
// - Destroying the store deletes the secret after the store is gone, never
//   before.
//
// This runs under `withStoreLocks` (the worker's writer lock), so a second
// tab's worker cannot race the first secret's write. It wraps the driver's
// port INSIDE that wrapper (crypto.worker.ts). It imports nothing at run
// time from the release: the wrapper is generic over the port it wraps.

import type { CryptoError, CryptoPort } from "@/vendor/chat-crypto/js/index.js";
import { deleteDatabase, transact, type Kv } from "./idbTransact";

export const deviceSecretDbName = (storeName: string) => `${storeName}::device-secret`;
const SECRET_KEY = "secret";
const secretKv = (storeName: string): Kv => ({ db: deviceSecretDbName(storeName), store: "secret" });
/** 32 bytes as unpadded base64url. */
const SECRET_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export interface DeviceSecretDeps {
    readonly indexedDB: IDBFactory;
    /** `crypto.getRandomValues`, filling and returning the array. */
    readonly getRandomValues: (bytes: Uint8Array) => Uint8Array;
}

const fail = (error: CryptoError) => ({ ok: false as const, error });
const unavailable = fail({ code: "store-unavailable", message: "the device secret could not be read or written: nothing was opened" });
const lost = fail({ code: "store-deleted", message: "this store has no device secret (its data was partly cleared): nothing was opened" });

function encode(bytes: Uint8Array): string {
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const parseSecret = (raw: unknown): string | null => {
    const secret = typeof raw === "object" && raw !== null ? (raw as { secret?: unknown }).secret : undefined;
    return typeof secret === "string" && SECRET_FORMAT.test(secret) ? secret : null;
};

type Found = { readonly secret: string } | { readonly failed: ReturnType<typeof fail> };

async function secretFor(deps: DeviceSecretDeps, storeName: string): Promise<Found> {
    const lister = (deps.indexedDB as { databases?: () => Promise<ReadonlyArray<{ name?: string }>> }).databases;
    if (typeof lister !== "function") return { failed: unavailable };
    let names: string[];
    try {
        names = (await lister.call(deps.indexedDB)).flatMap((d) => (typeof d.name === "string" ? [d.name] : []));
    } catch {
        return { failed: unavailable };
    }
    const kv = secretKv(storeName);
    if (names.includes(kv.db)) {
        const read = await transact<string | null>(deps.indexedDB, kv, "readonly", (store, done) => {
            const get = store.get(SECRET_KEY);
            get.onsuccess = () => done(parseSecret(get.result));
        });
        if (!read.ok) return { failed: unavailable };
        if (read.value !== null) return { secret: read.value };
    }
    // No secret stands. A store without one is a lost device, never given a new secret.
    if (names.some((n) => n !== kv.db && n.startsWith(`${storeName}::`))) return { failed: lost };
    const fresh = encode(deps.getRandomValues(new Uint8Array(32)));
    // Written before the first open, as a compare-and-set: whatever stands afterwards is the one secret.
    const stood = await transact<string>(deps.indexedDB, kv, "readwrite", (store, done) => {
        const get = store.get(SECRET_KEY);
        get.onsuccess = () => {
            const standing = parseSecret(get.result);
            if (standing !== null) return done(standing);
            store.put({ v: 1, secret: fresh }, SECRET_KEY);
            done(fresh);
        };
    });
    if (!stood.ok) return { failed: unavailable };
    // Read back before it is used.
    const back = await transact<string | null>(deps.indexedDB, kv, "readonly", (store, done) => {
        const get = store.get(SECRET_KEY);
        get.onsuccess = () => done(parseSecret(get.result));
    });
    return back.ok && back.value === stood.value ? { secret: back.value } : { failed: unavailable };
}

/** Wraps the port a worker serves: `open` fills in the secret, `destroy` removes it; every other call passes through. */
export function withDeviceSecret<P extends CryptoPort>(inner: P, deps: DeviceSecretDeps): P {
    const wrapped = {
        open: async (params: Parameters<CryptoPort["open"]>[0]) => {
            // A memory store (or an invalid empty store name) has nothing to seal here.
            if (typeof params?.storeName !== "string" || params.storeName === "") return inner.open(params);
            if (params.passphrase !== null) {
                return fail({ code: "invalid-argument", message: "the device secret is not the page's to give: pass null", argument: "passphrase" });
            }
            const found = await secretFor(deps, params.storeName);
            return "failed" in found ? found.failed : inner.open({ ...params, passphrase: found.secret });
        },
        destroy: async (storeName: string) => {
            const r = await inner.destroy(storeName);
            if (!r.ok) return r;
            const gone = await deleteDatabase(deps.indexedDB, deviceSecretDbName(storeName));
            return gone.ok ? r : unavailable;
        },
    };
    return new Proxy(inner, {
        get(target, prop) {
            if (prop === "open" || prop === "destroy") return wrapped[prop];
            const member = Reflect.get(target, prop, target) as unknown;
            return typeof member === "function" ? member.bind(target) : member;
        },
    });
}

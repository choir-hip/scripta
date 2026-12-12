import type { DriverStorage } from "./storage.ts";
/** The keys derived from a store passphrase: names, values, and the replay records' event-id digests. */
export interface DriverKeys {
    readonly names: CryptoKey;
    readonly values: CryptoKey;
    readonly digests: CryptoKey;
}
export declare function driverKeys(passphrase: string | null): Promise<DriverKeys>;
/** A keyed digest, base64url, cut to `chars`. */
export declare function keyedDigest(key: CryptoKey, text: string, chars: number): Promise<string>;
export declare class SealedDriverStorage implements DriverStorage {
    private readonly inner;
    private readonly keys;
    constructor(inner: DriverStorage, keys: DriverKeys);
    private name;
    get(key: string): Promise<unknown>;
    write(entries: ReadonlyArray<readonly [string, unknown]>): Promise<void>;
    close(): Promise<void>;
}

import type { CryptoError } from "./port.ts";
export declare const MAX_ID = 255;
export declare const MAX_JSON = 1048576;
/**
 * A server's answer to one of the machine's requests. A key claim answer is
 * about 1.9 KB per device and a key query about 1.35 KB per user (the
 * hybrid keys are large), so a share to MAX_USERS one-device members takes
 * a claim answer of about 19 MB; the bound leaves room for several devices
 * each.
 */
export declare const MAX_RESPONSE: number;
export declare const MAX_USERS = 10000;
export declare class InvalidArgument extends Error {
    readonly argument: string;
    constructor(argument: string, message: string);
    toError(): CryptoError;
}
/** A non-empty string within `max` code units. */
export declare function text(value: unknown, argument: string, max?: number): string;
/** No lone UTF-16 surrogate (String.prototype.isWellFormed, which ES2017 typings do not declare). */
export declare function wellFormed(value: string): boolean;
/** Whether every string (and key) in a JSON value is well-formed Unicode. */
export declare function wellFormedDeep(value: unknown): boolean;
/**
 * A user id: "@" localpart ":" server name. The localpart may be historical
 * (any character but ":" and control characters, as older servers allowed);
 * the server name is the spec's grammar.
 */
export declare function userId(value: unknown, argument?: string): string;
export declare const roomId: (value: unknown, argument?: string) => string;
export declare const eventId: (value: unknown, argument?: string) => string;
/** Device ids are opaque strings in the spec: anything without control characters. */
export declare const deviceId: (value: unknown, argument?: string) => string;
export declare const eventType: (value: unknown, argument?: string) => string;
export declare const flowId: (value: unknown, argument?: string) => string;
export declare const syncToken: (value: unknown, argument: string) => string;
export declare function storeName(value: unknown): string | null;
export declare function passphrase(value: unknown, store: string | null): string | null;
export declare function users(value: unknown, argument?: string): string[];
export declare function isPlainObject(value: unknown): value is Record<string, unknown>;
/** A JSON object (not an array or a class instance), serialised within the size bound; returns its JSON text. */
export declare function jsonObject(value: unknown, argument: string, max?: number): string;
export declare function count(value: unknown, argument: string): number;
export declare function boolean(value: unknown, argument: string): boolean;
/** Stable JSON: keys sorted at every level (for ids derived from content). */
export declare function canonicalJson(value: unknown): string;
/** SHA-256 of a string, base64url, cut to `chars` (Web Crypto: browsers, workers and Node alike). */
export declare function digest(text: string, chars?: number): Promise<string>;
/** Bytes as unpadded base64url (how binary data crosses the port: README, "The JSON rule"). */
export declare function base64url(bytes: Uint8Array): string;
/** Unpadded base64url text back to bytes; anything else is an invalid argument. */
export declare function bytes(value: unknown, argument: string, max?: number): Uint8Array;
/** The open mode: left out or null means "full". */
export declare function openMode(value: unknown): "full" | "decrypt-only";
/** An event's origin_server_ts, if it is a plausible one. */
export declare function originTs(value: unknown): number | null;
export interface CheckedRefuseUsers {
    readonly localpartPattern: RegExp | null;
    readonly localpartPatternSource: string | null;
    readonly userIds: readonly string[];
}
/** Validates serializable recipient refusal rules (localpart regex pattern and/or explicit user ids). */
export declare function refuseUsersConfig(value: unknown, argument?: string): CheckedRefuseUsers | null;

// Argument checks run before anything reaches a core, so that no malformed
// value reaches the binding's glue (where a non-string traps) or upstream's
// parsers. Sizes are in UTF-16 code units, as the binding counts them.

import type { CryptoError } from "./port.ts";

export const MAX_ID = 255;
export const MAX_JSON = 1_048_576;
export const MAX_USERS = 10_000;
export const MAX_TO_DEVICE_EVENTS = 10_000;

export class InvalidArgument extends Error {
    readonly argument: string;
    constructor(argument: string, message: string) {
        super(`${argument}: ${message}`);
        this.argument = argument;
    }
    toError(): CryptoError {
        return { code: "invalid-argument", message: this.message, argument: this.argument };
    }
}

// No whitespace or control characters anywhere in an identifier.
// eslint-disable-next-line no-control-regex
const PLAIN = /^[^\s\u0000-\u001f\u007f]+$/;
const USER = /^@[^:]+:.+$/;
const ROOM = /^![^:]+:.+$/;
const EVENT = /^\$.+$/;

/** A non-empty string within `max` code units. */
export function text(value: unknown, argument: string, max = MAX_ID): string {
    return string(value, argument, max);
}

function string(value: unknown, argument: string, max: number): string {
    if (typeof value !== "string") throw new InvalidArgument(argument, "must be a string");
    if (value.length === 0) throw new InvalidArgument(argument, "must not be empty");
    if (value.length > max) throw new InvalidArgument(argument, `is longer than ${max}`);
    return value;
}

function plain(value: unknown, argument: string, pattern: RegExp | null, what: string): string {
    const s = string(value, argument, MAX_ID);
    if (!PLAIN.test(s) || (pattern && !pattern.test(s))) throw new InvalidArgument(argument, `is not ${what}`);
    return s;
}

export const userId = (value: unknown, argument = "userId"): string => plain(value, argument, USER, "a user id (@local:server)");
export const roomId = (value: unknown, argument = "roomId"): string => plain(value, argument, ROOM, "a room id (!opaque:server)");
export const eventId = (value: unknown, argument = "eventId"): string => plain(value, argument, EVENT, "an event id ($...)");
export const deviceId = (value: unknown, argument = "deviceId"): string => plain(value, argument, null, "a device id");
export const eventType = (value: unknown, argument = "type"): string => plain(value, argument, null, "an event type");
export const flowId = (value: unknown, argument = "flowId"): string => plain(value, argument, null, "a verification flow id");
export const syncToken = (value: unknown, argument: string): string => string(value, argument, 4096);

export function storeName(value: unknown): string | null {
    if (value === null) return null;
    const s = string(value, "storeName", 128);
    if (!/^[A-Za-z0-9._:@!-]+$/.test(s)) throw new InvalidArgument("storeName", "may hold only letters, digits and . _ : @ ! -");
    return s;
}

export function passphrase(value: unknown, store: string | null): string | null {
    if (store === null) {
        if (value !== null) throw new InvalidArgument("passphrase", "must be null for a store in memory");
        return null;
    }
    return string(value, "passphrase", 1024);
}

export function users(value: unknown, argument = "members"): string[] {
    if (!Array.isArray(value)) throw new InvalidArgument(argument, "must be an array");
    if (value.length > MAX_USERS) throw new InvalidArgument(argument, `has more than ${MAX_USERS} entries`);
    return [...new Set(value.map((u, i) => userId(u, `${argument}[${i}]`)))];
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/** A JSON object (not an array or a class instance), serialised within the size bound; returns its JSON text. */
export function jsonObject(value: unknown, argument: string): string {
    if (!isPlainObject(value)) throw new InvalidArgument(argument, "must be a plain JSON object");
    let text: string;
    try {
        text = JSON.stringify(value);
    } catch {
        throw new InvalidArgument(argument, "is not serialisable as JSON");
    }
    if (text.length > MAX_JSON) throw new InvalidArgument(argument, `is longer than ${MAX_JSON} as JSON`);
    // What does not survive JSON (undefined, functions, NaN) must not be silently changed.
    const back = JSON.parse(text) as unknown;
    if (!sameJson(value, back)) throw new InvalidArgument(argument, "holds values JSON cannot carry");
    return text;
}

function sameJson(a: unknown, b: unknown): boolean {
    if (a === b) return typeof a !== "number" || Number.isFinite(a);
    if (typeof a !== typeof b || a === null || b === null) return false;
    if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
    if (typeof a === "object") {
        if (!isPlainObject(a) || !isPlainObject(b)) return false;
        const ka = Object.keys(a);
        return ka.length === Object.keys(b).length && ka.every((k) => k in b && sameJson(a[k], b[k]));
    }
    return false;
}

export function count(value: unknown, argument: string): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new InvalidArgument(argument, "must be a non-negative whole number");
    }
    return value;
}

export function boolean(value: unknown, argument: string): boolean {
    if (typeof value !== "boolean") throw new InvalidArgument(argument, "must be a boolean");
    return value;
}

/** Stable JSON: keys sorted at every level (for ids derived from content). */
export function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const o = value as Record<string, unknown>;
        return `{${Object.keys(o)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
            .join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

/** SHA-256 of a string, base64url, cut to `chars` (Web Crypto: browsers, workers and Node alike). */
export async function digest(text: string, chars = 22): Promise<string> {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, chars);
}

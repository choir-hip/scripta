// Argument checks run before anything reaches a core, so that no malformed
// value reaches the binding's glue (where a non-string traps) or upstream's
// parsers. Sizes are in UTF-16 code units, as the binding counts them.

import type { CryptoError } from "./port.ts";

export const MAX_ID = 255;
export const MAX_JSON = 1_048_576;
/**
 * A server's answer to one of the machine's requests. A key claim answer is
 * about 1.9 KB per device and a key query about 1.35 KB per user (the
 * hybrid keys are large), so a share to MAX_USERS one-device members takes
 * a claim answer of about 19 MB; the bound leaves room for several devices
 * each.
 */
export const MAX_RESPONSE = 64 * 1_048_576;
export const MAX_USERS = 10_000;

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

// The Matrix grammars, loosened only where the spec says clients must accept
// more (historical user ids), and tightened only against what could harm
// the binding or our records (control characters, unbounded length).
// Every identifier crosses to the binding as a string, which it copies;
// nothing here relies on a value's shape beyond these checks.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const WHITESPACE = /\s/;
// A server name: a DNS name, an IPv4 address, or an IPv6 literal in brackets, with an optional port.
const SERVER = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/;
// Room ids are opaque ("!" + anything printable): v1-v11 "!opaque:server", v12 "!" + a hash with no server part.
const ROOM = /^!\S+$/;
// Event ids are opaque too: "$opaque:server" (v1, v2), "$" + base64 (v3), "$" + URL-safe base64 (v4 and later).
const EVENT = /^\$\S+$/;

/** A non-empty string within `max` code units. */
export function text(value: unknown, argument: string, max = MAX_ID): string {
    return string(value, argument, max);
}

function string(value: unknown, argument: string, max: number): string {
    if (typeof value !== "string") throw new InvalidArgument(argument, "must be a string");
    if (value.length === 0) throw new InvalidArgument(argument, "must not be empty");
    if (value.length > max) throw new InvalidArgument(argument, `is longer than ${max}`);
    // A lone UTF-16 surrogate becomes U+FFFD inside the binding, so two different ids would name the same thing there.
    if (!wellFormed(value)) throw new InvalidArgument(argument, "must be well-formed Unicode (no lone surrogate)");
    return value;
}

/** No lone UTF-16 surrogate (String.prototype.isWellFormed, which ES2017 typings do not declare). */
export function wellFormed(value: string): boolean {
    return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
}

/** Whether every string (and key) in a JSON value is well-formed Unicode. */
export function wellFormedDeep(value: unknown): boolean {
    if (typeof value === "string") return wellFormed(value);
    if (Array.isArray(value)) return value.every(wellFormedDeep);
    if (value !== null && typeof value === "object") return Object.entries(value).every(([k, x]) => wellFormed(k) && wellFormedDeep(x));
    return true;
}

/** An opaque identifier: no control characters, and no whitespace unless allowed. */
function opaque(value: unknown, argument: string, what: string, pattern: RegExp | null, whitespace = false): string {
    const s = string(value, argument, MAX_ID);
    if (CONTROL.test(s) || (!whitespace && WHITESPACE.test(s)) || (pattern && !pattern.test(s))) throw new InvalidArgument(argument, `is not ${what}`);
    return s;
}

/**
 * A user id: "@" localpart ":" server name. The localpart may be historical
 * (any character but ":" and control characters, as older servers allowed);
 * the server name is the spec's grammar.
 */
export function userId(value: unknown, argument = "userId"): string {
    const s = opaque(value, argument, "a user id (@localpart:server)", null);
    const colon = s.indexOf(":");
    if (!s.startsWith("@") || colon < 2 || !serverName(s.slice(colon + 1))) throw new InvalidArgument(argument, "is not a user id (@localpart:server)");
    return s;
}

/** The spec's server-name grammar, with a port of at most 65535. */
function serverName(s: string): boolean {
    const m = SERVER.exec(s);
    if (!m) return false;
    const port = /:([0-9]{1,5})$/.exec(s);
    return !port || Number(port[1]) <= 65_535;
}

export const roomId = (value: unknown, argument = "roomId"): string => opaque(value, argument, "a room id (!...)", ROOM);
export const eventId = (value: unknown, argument = "eventId"): string => opaque(value, argument, "an event id ($...)", EVENT);
/** Device ids are opaque strings in the spec: anything without control characters. */
export const deviceId = (value: unknown, argument = "deviceId"): string => opaque(value, argument, "a device id", null, true);
export const eventType = (value: unknown, argument = "type"): string => opaque(value, argument, "an event type", null);
export const flowId = (value: unknown, argument = "flowId"): string => opaque(value, argument, "a verification flow id", null);
export const syncToken = (value: unknown, argument: string): string => {
    const s = string(value, argument, 4096);
    if (CONTROL.test(s)) throw new InvalidArgument(argument, "holds control characters");
    return s;
};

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
export function jsonObject(value: unknown, argument: string, max: number = MAX_JSON): string {
    if (!isPlainObject(value)) throw new InvalidArgument(argument, "must be a plain JSON object");
    let text: string;
    try {
        text = JSON.stringify(value);
    } catch {
        throw new InvalidArgument(argument, "is not serialisable as JSON");
    }
    if (text.length > max) throw new InvalidArgument(argument, `is longer than ${max} as JSON`);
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

/** Bytes as unpadded base64url (how binary data crosses the port: README, "The JSON rule"). */
export function base64url(bytes: Uint8Array): string {
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Unpadded base64url text back to bytes; anything else is an invalid argument. */
export function bytes(value: unknown, argument: string, max = 4096): Uint8Array {
    const s = string(value, argument, Math.ceil((max * 4) / 3));
    if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) throw new InvalidArgument(argument, "must be unpadded base64url");
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

/** The open mode: left out or null means "full". */
export function openMode(value: unknown): "full" | "decrypt-only" {
    if (value === undefined || value === null || value === "full") return "full";
    if (value === "decrypt-only") return "decrypt-only";
    throw new InvalidArgument("mode", 'must be "full" or "decrypt-only"');
}

/** An event's origin_server_ts, if it is a plausible one. */
export function originTs(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export interface CheckedRefuseUsers {
    readonly localpartPattern: RegExp | null;
    readonly localpartPatternSource: string | null;
    readonly userIds: readonly string[];
}

const SAFE_CLASS_SHORTHANDS = new Set(["d", "D", "w", "W", "s", "S"]);
const MAX_VARIABLE_QUANTIFIERS = 1;

function assertSafeEscape(pattern: string, index: number, argument: string): void {
    if (index >= pattern.length) {
        throw new InvalidArgument(argument, "ends with an incomplete escape");
    }
    const esc = pattern[index];
    if (esc >= "0" && esc <= "9") {
        throw new InvalidArgument(argument, "backreferences and numeric escapes are not allowed");
    }
    if ((esc >= "a" && esc <= "z") || (esc >= "A" && esc <= "Z")) {
        if (!SAFE_CLASS_SHORTHANDS.has(esc)) {
            throw new InvalidArgument(argument, `unsupported escape \\${esc}`);
        }
        return;
    }
    const code = esc.charCodeAt(0);
    if (code < 0x20 || code > 0x7e) {
        throw new InvalidArgument(argument, "must escape only ASCII printable characters or shorthand classes");
    }
}

/**
 * Validates that `pattern` belongs to a flat linear-time subset of regular
 * expressions: required leading `^`, optional trailing `$`, and a non-empty
 * sequence of single-character atoms (literals, safe escapes, non-nested
 * `[...]` classes) each with at most one bounded quantifier, at most one
 * variable-length quantifier across the pattern, and no groups, alternations,
 * lookarounds, or backreferences.
 */
function compileLinearLocalpartPattern(pattern: string, argument: string): RegExp {
    if (CONTROL.test(pattern)) {
        throw new InvalidArgument(argument, "must not contain control characters");
    }
    if (!pattern.startsWith("^")) {
        throw new InvalidArgument(argument, "must start with ^");
    }
    const len = pattern.length;
    let i = 1;
    let atoms = 0;
    let variableQuantifiers = 0;
    while (i < len) {
        const ch = pattern[i];
        if (ch === "$") {
            if (i === len - 1) {
                i += 1;
                break;
            }
            throw new InvalidArgument(argument, "anchor $ is only allowed at the end");
        }
        if (ch === "(" || ch === ")" || ch === "|" || ch === "^" || ch === "?" || ch === "*" || ch === "+" || ch === "{" || ch === "}" || ch === "]") {
            throw new InvalidArgument(argument, `disallowed regex syntax near '${ch}'`);
        }
        if (ch === "\\") {
            assertSafeEscape(pattern, i + 1, argument);
            i += 2;
        } else if (ch === "[") {
            i += 1;
            if (i < len && pattern[i] === "^") i += 1;
            let classItems = 0;
            let closed = false;
            while (i < len) {
                const inner = pattern[i];
                if (inner === "]") {
                    if (classItems === 0) {
                        throw new InvalidArgument(argument, "character class must not be empty");
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                if (inner === "[") {
                    throw new InvalidArgument(argument, "nested character classes are not allowed");
                }
                if (inner === "\\") {
                    assertSafeEscape(pattern, i + 1, argument);
                    i += 2;
                } else {
                    i += 1;
                }
                classItems += 1;
            }
            if (!closed) {
                throw new InvalidArgument(argument, "unterminated character class");
            }
        } else {
            i += 1;
        }
        atoms += 1;
        if (i < len) {
            const q = pattern[i];
            if (q === "?" || q === "*" || q === "+") {
                variableQuantifiers += 1;
                i += 1;
            } else if (q === "{") {
                const match = /^\{([0-9]{1,3})(,([0-9]{1,3})?)?\}/.exec(pattern.slice(i));
                if (!match) {
                    throw new InvalidArgument(argument, "invalid or oversized quantifier");
                }
                const min = Number(match[1]);
                if (min > MAX_ID) {
                    throw new InvalidArgument(argument, `quantifier bound exceeds ${MAX_ID}`);
                }
                if (match[3] !== undefined) {
                    const max = Number(match[3]);
                    if (max < min || max > MAX_ID) {
                        throw new InvalidArgument(argument, `quantifier bounds must satisfy 0 <= min <= max <= ${MAX_ID}`);
                    }
                    if (max !== min) variableQuantifiers += 1;
                } else if (match[2] !== undefined) {
                    variableQuantifiers += 1;
                }
                i += match[0].length;
            }
            if (i < len && (pattern[i] === "?" || pattern[i] === "*" || pattern[i] === "+" || pattern[i] === "{")) {
                throw new InvalidArgument(argument, "nested or consecutive quantifiers are not allowed");
            }
        }
        if (variableQuantifiers > MAX_VARIABLE_QUANTIFIERS) {
            throw new InvalidArgument(argument, `at most ${MAX_VARIABLE_QUANTIFIERS} variable-length quantifier is allowed`);
        }
    }
    if (atoms === 0) {
        throw new InvalidArgument(argument, "must match at least one character");
    }
    try {
        return new RegExp(pattern);
    } catch {
        throw new InvalidArgument(argument, "must be a valid regular expression");
    }
}

/** Validates serializable recipient refusal rules (localpart regex pattern and/or explicit user ids). */
export function refuseUsersConfig(value: unknown, argument = "refuseUsers"): CheckedRefuseUsers | null {
    if (value === undefined || value === null) return null;
    if (!isPlainObject(value)) throw new InvalidArgument(argument, "must be an object");
    let localpartPattern: RegExp | null = null;
    let localpartPatternSource: string | null = null;
    if (value.localpartPattern !== undefined && value.localpartPattern !== null) {
        const pattern = text(value.localpartPattern, `${argument}.localpartPattern`, MAX_ID);
        localpartPattern = compileLinearLocalpartPattern(pattern, `${argument}.localpartPattern`);
        localpartPatternSource = pattern;
    }
    const userIds = value.userIds === undefined || value.userIds === null ? [] : users(value.userIds, `${argument}.userIds`);
    return { localpartPattern, localpartPatternSource, userIds };
}

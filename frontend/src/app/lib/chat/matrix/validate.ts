// Identifier checks, the same rules as packages/chat-crypto/src/validate.ts
// (which the web app cannot import at run time yet): bounded length, no lone
// UTF-16 surrogate, no control characters, and the Matrix grammars where the
// spec has one. Each returns whether the value is acceptable.

export const MAX_ID = 255;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const WHITESPACE = /\s/;
const SERVER = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function wellFormed(value: string): boolean {
    return !LONE_SURROGATE.test(value);
}

function bounded(value: unknown, max: number): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= max && wellFormed(value);
}

function opaque(value: unknown, whitespace: boolean): value is string {
    return bounded(value, MAX_ID) && !CONTROL.test(value) && (whitespace || !WHITESPACE.test(value));
}

export function isServerName(value: string): boolean {
    const m = SERVER.exec(value);
    return m !== null && (m[1] === undefined || Number(m[1]) <= 65_535);
}

/** "@" localpart ":" server name; historical localparts allowed, as the spec asks clients to. */
export function isUserId(value: unknown): value is string {
    if (!opaque(value, false)) return false;
    const colon = value.indexOf(":");
    return value.startsWith("@") && colon >= 2 && isServerName(value.slice(colon + 1));
}

export const isRoomId = (value: unknown): value is string => opaque(value, false) && /^!\S+$/.test(value);
export const isEventId = (value: unknown): value is string => opaque(value, false) && /^\$\S+$/.test(value);
export const isEventType = (value: unknown): value is string => opaque(value, false);
/** Device ids are opaque in the spec; spaces are allowed, control characters are not. */
export const isDeviceId = (value: unknown): value is string => opaque(value, true);
/** Transaction ids: opaque, no whitespace. */
export const isTxnId = (value: unknown): value is string => opaque(value, false);
/**
 * Sync, pagination and filter tokens: visible ASCII, no whitespace, at most
 * 4,096 characters. Opaque in the spec; Synapse's look like
 * `s99999999_1_2_3` and Tuwunel's are digits. A token goes into a query
 * string, encoded by URLSearchParams.
 */
export const isToken = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= 4096 && /^[\x21-\x7e]+$/.test(value);

/** A credential carried in a header or a JSON body: visible ASCII only. */
export const isCredential = (value: unknown, max = 8192): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= max && /^[\x21-\x7e]+$/.test(value);

/** A short display text chosen by people (a room name): bounded, well-formed, no control characters. */
export const isDisplayText = (value: unknown, max: number): value is string =>
    bounded(value, max) && !CONTROL.test(value);

/** A non-negative safe integer within `max`. */
export const isCount = (value: unknown, max: number): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;

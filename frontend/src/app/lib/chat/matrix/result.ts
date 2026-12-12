// Results and failures of the Matrix layer.
//
// A failure carries only values from closed vocabularies and numbers: a
// stable code, the HTTP status, a Matrix error code from a fixed list, and a
// wait. Never the server's `error` text, a URL, a header or a token, so a
// failure can be logged or passed to the UI layer as it is. Nothing in this
// layer throws to its caller.

export type FailureCode =
    /** An argument failed validation; no request was made. */
    | "invalid-argument"
    /** The homeserver address from the bridge is not acceptable; nothing was sent to it. */
    | "invalid-homeserver"
    /** The bridge could not give a login token (its HTTP status, if any, is `status`). */
    | "bridge-failed"
    /** The bridge or the homeserver named another homeserver, user or device than this session's. Ends the session. */
    | "session-mismatch"
    /** No session yet: `start()` has not succeeded. (After the end, calls answer the end's code.) */
    | "not-signed-in"
    /** The homeserver signed this device out (a hard logout for the current token), or `logout()` ended the session: never re-login over the device. */
    | "logged-out"
    /** The access token was refused and renewing it did not fix that. */
    | "token-rejected"
    /** The request reached the server without its access token (a proxy dropped the header). Nothing is renewed or ended. */
    | "token-missing"
    /** Renewing the access token failed (refresh or sign-in again); `status`, `errcode` and `retryable` are the renewal's. */
    | "renewal-failed"
    /** A sync that carried a `since` was refused with a 400: start over with an initial sync. */
    | "since-refused"
    /** A room event the crypto machine asked to send unencrypted; this layer sends none. */
    | "unencrypted-refused"
    /** A 401 carrying interactive-auth flows. Never completed by this layer. */
    | "interactive-auth-required"
    | "rate-limited"
    | "network"
    /** The caller's signal aborted the request, or the session was closed. */
    | "aborted"
    /** The layer's own deadline passed. */
    | "deadline"
    /** The server answered with a redirect; redirects are never followed (fetch runs with `redirect: "manual"`). */
    | "redirect"
    | "server-error"
    | "forbidden"
    | "not-found"
    /** Any other 4xx. */
    | "refused"
    /** A success whose body is not a JSON object, or lacks a required field. */
    | "bad-response"
    | "response-too-large"
    /**
     * From `logout()`: a clean-up `/logout` (of a device a sign-in made or
     * brought back after the session ended) failed, so that device is still
     * on the server, with no keys. The failure carries its id in `deviceIds`
     * (see `DeviceLeftOver`); `MatrixSession.leftovers()` answers the same.
     */
    | "device-left-over";

/** The Matrix error codes this layer names. Any other `errcode` reads as "other". */
export const KNOWN_ERRCODES = [
    "M_FORBIDDEN",
    "M_UNKNOWN_TOKEN",
    "M_MISSING_TOKEN",
    "M_BAD_JSON",
    "M_NOT_JSON",
    "M_NOT_FOUND",
    "M_LIMIT_EXCEEDED",
    "M_UNKNOWN",
    "M_UNRECOGNIZED",
    "M_UNAUTHORIZED",
    "M_USER_DEACTIVATED",
    "M_INVALID_PARAM",
    "M_TOO_LARGE",
    "M_EXCLUSIVE",
    "M_RESOURCE_LIMIT_EXCEEDED",
    "M_UNSUPPORTED_ROOM_VERSION",
    "M_INCOMPATIBLE_ROOM_VERSION",
    "M_UNKNOWN_POS",
    "M_USER_LOCKED",
    "M_USER_SUSPENDED",
] as const;
export type KnownErrcode = (typeof KNOWN_ERRCODES)[number] | "other";

export interface Failure {
    readonly ok: false;
    readonly code: FailureCode;
    readonly retryable: boolean;
    readonly status: number | null;
    readonly errcode: KnownErrcode | null;
    /** For `rate-limited`: how long the server asked to wait, in ms. */
    readonly retryAfterMs: number | null;
    /** For `invalid-argument`: the argument's name, chosen by this layer. */
    readonly argument: string | null;
}

export type Result<T> = { readonly ok: true; readonly value: T } | Failure;

/**
 * `logout()`'s failure when a clean-up failed. The one failure that carries
 * identifiers: the ids of the devices left over, for the session package to
 * remove through the backend bridge. Log its code, never the object.
 */
export interface DeviceLeftOver extends Failure {
    readonly code: "device-left-over";
    readonly deviceIds: readonly string[];
}

export function ok<T>(value: T): Result<T> {
    return { ok: true, value };
}

export function failure(
    code: FailureCode,
    retryable: boolean,
    extra: Partial<Pick<Failure, "status" | "errcode" | "retryAfterMs" | "argument">> = {},
): Failure {
    return {
        ok: false,
        code,
        retryable,
        status: extra.status ?? null,
        errcode: extra.errcode ?? null,
        retryAfterMs: extra.retryAfterMs ?? null,
        argument: extra.argument ?? null,
    };
}

export const invalid = (argument: string): Failure => failure("invalid-argument", false, { argument });

export function knownErrcode(value: unknown): KnownErrcode | null {
    if (typeof value !== "string") return null;
    return (KNOWN_ERRCODES as readonly string[]).includes(value) ? (value as KnownErrcode) : "other";
}

/**
 * One line for the caller's log. Every field is from a closed vocabulary or a
 * number: the endpoint's name (not its path), the failure code, the status
 * and the known Matrix error code.
 */
export interface LogEntry {
    /** `discard-failed`: a clean-up `/logout` failed; the device stays (its id is in `leftovers()`, never in the log). */
    readonly event: "request-failed" | "token-renewed" | "renew-failed" | "rate-limited-wait" | "discard-failed";
    readonly endpoint: string;
    readonly code: FailureCode | null;
    readonly status: number | null;
    readonly errcode: KnownErrcode | null;
}

export type Logger = (entry: LogEntry) => void;

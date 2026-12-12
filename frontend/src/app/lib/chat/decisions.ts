// What the sync loop and the send path do with each answer: every result
// code of the transport (matrix/result.ts) and every error of the crypto
// port, as exhaustive switches (a code added upstream fails to type-check
// here). README.md's table is these functions.

import type { CryptoError, CryptoErrorCode } from "./cryptoPortTypes";
import type { Failure } from "./matrix/result";
import type { BackoffReason, SendFailure, SessionSignal, StopReason } from "./model";

export type TransportAction =
    /** Wait (with backoff and jitter, or the server's `retryAfterMs`), then the same request again. */
    | { readonly a: "backoff"; readonly reason: BackoffReason; readonly afterMs: number | null; readonly long: boolean }
    /** The position was refused: start over with an initial sync (the first rung). */
    | { readonly a: "start-over" }
    /** Refused for good: climb one rung of the start-over ladder (initial sync; then without the filter; then stop). */
    | { readonly a: "climb" }
    /** The answer was too large: a smaller timeline limit and an initial sync, once. */
    | { readonly a: "shrink" }
    /** A token refused even after renewal: backoff, and after three in a row ask for a sign-in. */
    | { readonly a: "token-rejected" }
    | { readonly a: "session"; readonly signal: SessionSignal }
    | { readonly a: "stop"; readonly reason: StopReason };

/** What the loop does with a failed `sync` or filter upload. `stopping`: the loop's own `stop()` aborted it. */
export function transportAction(f: Failure, stopping: boolean): TransportAction {
    switch (f.code) {
        case "network":
        case "deadline":
        case "token-missing":
            return { a: "backoff", reason: "network", afterMs: null, long: false };
        case "server-error":
            return { a: "backoff", reason: "server", afterMs: null, long: false };
        case "aborted":
            // Someone else's abortAll() (a hand-over in progress) while the loop still wants to sync: try again.
            return stopping ? { a: "stop", reason: "stopped" } : { a: "backoff", reason: "network", afterMs: null, long: false };
        case "rate-limited":
            return { a: "backoff", reason: "rate-limited", afterMs: f.retryAfterMs, long: false };
        case "bad-response":
            return { a: "backoff", reason: "bad-response", afterMs: null, long: true };
        case "token-rejected":
            return { a: "token-rejected" };
        case "renewal-failed":
        case "bridge-failed":
            return f.retryable ? { a: "backoff", reason: "token", afterMs: null, long: false } : { a: "session", signal: { kind: "sign-in-needed", code: f.code } };
        case "invalid-homeserver":
        case "not-signed-in":
            return { a: "session", signal: { kind: "sign-in-needed", code: f.code } };
        case "logged-out":
        case "session-mismatch":
            return { a: "session", signal: { kind: "session-ended", code: f.code } };
        case "since-refused":
            return { a: "start-over" };
        case "refused":
        case "forbidden":
        case "not-found":
        case "interactive-auth-required":
            return { a: "climb" };
        case "response-too-large":
            return { a: "shrink" };
        case "redirect":
            return { a: "stop", reason: "redirect" };
        case "invalid-argument":
        case "unencrypted-refused":
        case "device-left-over":
            return { a: "stop", reason: "internal" };
        default: {
            const unhandled: never = f.code;
            return unhandled;
        }
    }
}

/** Crypto errors that end what the loop can do: the session package takes over (design C.5; `module-stopped`: recreate, then start again). */
export function isCryptoStop(code: CryptoErrorCode): boolean {
    return (
        code === "module-stopped" ||
        code === "not-open" ||
        code === "store-deleted" ||
        code === "store-unavailable" ||
        code === "store-incomplete" ||
        code === "wrong-passphrase" ||
        code === "already-open" ||
        code === "store-in-use" ||
        code === "read-only" ||
        code === "protocol-mismatch"
    );
}

export type SyncErrorAction =
    /** Keep the position; fetch from the same `since` again (the driver resumes). */
    | { readonly a: "refetch" }
    /** An initial sync (`since: null`), never the driver's `expectedSince`. */
    | { readonly a: "start-over"; readonly contentMayBeLost: boolean }
    /** Storage is full: say so, stop sending, feed the same sync again with backoff until it is taken. */
    | { readonly a: "refeed" }
    /** Hand over to the session package. */
    | { readonly a: "crypto-stop" }
    /** Unexpected: wait, then the same sync again. */
    | { readonly a: "backoff" }
    /** A bug here (single flight broken, an argument refused): stop and report. */
    | { readonly a: "stop" };

/** What the loop does with an error of `receiveSync` (chat-crypto README, "The caller's duties"). */
export function syncErrorAction(e: CryptoError): SyncErrorAction {
    switch (e.code) {
        case "sync-failed":
            return { a: "refetch" };
        case "sync-out-of-order":
            return { a: "start-over", contentMayBeLost: false };
        case "sync-unprocessable":
            return { a: "start-over", contentMayBeLost: true };
        case "storage-failed":
            return { a: "refeed" };
        case "internal":
            return { a: "backoff" };
        case "module-stopped":
        case "not-open":
        case "store-deleted":
        case "store-unavailable":
        case "store-incomplete":
        case "wrong-passphrase":
        case "already-open":
        case "store-in-use":
        case "read-only":
        case "protocol-mismatch":
            return { a: "crypto-stop" };
        case "sync-in-flight":
        case "invalid-argument":
        case "transport-failed":
        case "room-not-encrypted":
        case "room-unsupported":
        case "identity-needs-acknowledgement":
        case "own-identity-not-ready":
        case "room-key-not-shared":
        case "claims-did-not-settle":
        case "retirement-not-needed":
        case "keys-waiting-for-upload":
        case "unknown-verification":
        case "verification-step-refused":
        case "identity-exists":
        case "unknown-identity":
            return { a: "stop" };
        default: {
            const unhandled: never = e;
            return unhandled;
        }
    }
}

export type SendErrorAction =
    /** The message stays, marked failed with this reason; it blocks the room's later messages until retried or discarded. */
    | { readonly a: "fail"; readonly failure: SendFailure }
    /** A retryable transport failure: try again with backoff, up to the bound. */
    | { readonly a: "retry" }
    /** Storage full: the message waits; sending resumes after a sync is stored. */
    | { readonly a: "pause" }
    /** The port's settings for the room are missing: feed the room's encryption again, then try once more. */
    | { readonly a: "refeed-encryption" }
    | { readonly a: "crypto-stop" };

/** What the send path does with an error of `prepareRoom` or `encryptRoomEvent` (design D.5, send-path table). */
export function sendErrorAction(e: CryptoError): SendErrorAction {
    switch (e.code) {
        case "identity-needs-acknowledgement":
            return { a: "fail", failure: { code: "identity-needs-acknowledgement", users: [...e.users] } };
        case "own-identity-not-ready":
            return { a: "fail", failure: { code: "own-identity-not-ready", reason: e.reason } };
        case "room-not-encrypted":
            return { a: "refeed-encryption" };
        case "room-unsupported":
            return { a: "fail", failure: { code: "room-unsupported" } };
        case "room-key-not-shared":
        case "claims-did-not-settle":
            return { a: "fail", failure: { code: "could-not-reach-devices" } };
        case "transport-failed":
            return e.retryable ? { a: "retry" } : { a: "fail", failure: { code: "not-sent", retryable: false } };
        case "storage-failed":
            return { a: "pause" };
        case "module-stopped":
        case "not-open":
        case "store-deleted":
        case "store-unavailable":
        case "store-incomplete":
        case "wrong-passphrase":
        case "already-open":
        case "store-in-use":
        case "read-only":
        case "protocol-mismatch":
            return { a: "crypto-stop" };
        case "invalid-argument":
        case "sync-in-flight":
        case "sync-out-of-order":
        case "sync-failed":
        case "sync-unprocessable":
        case "retirement-not-needed":
        case "keys-waiting-for-upload":
        case "unknown-verification":
        case "verification-step-refused":
        case "identity-exists":
        case "unknown-identity":
        case "internal":
            return { a: "fail", failure: { code: "internal" } };
        default: {
            const unhandled: never = e;
            return unhandled;
        }
    }
}

/** What the send path does with a failed `sendEncrypted` or member-list request. */
export function sendTransportAction(f: Failure): { readonly a: "retry"; readonly afterMs: number | null } | { readonly a: "fail"; readonly failure: SendFailure } | { readonly a: "session"; readonly signal: SessionSignal } {
    switch (f.code) {
        case "logged-out":
        case "session-mismatch":
            return { a: "session", signal: { kind: "session-ended", code: f.code } };
        case "invalid-argument":
            return { a: "fail", failure: f.argument === "content" ? { code: "too-long" } : { code: "internal" } };
        case "rate-limited":
            return { a: "retry", afterMs: f.retryAfterMs };
        case "network":
        case "server-error":
        case "deadline":
        case "aborted":
        case "token-missing":
        case "token-rejected":
        case "renewal-failed":
        case "bridge-failed":
        case "not-signed-in":
        case "invalid-homeserver":
        case "since-refused":
        case "unencrypted-refused":
        case "interactive-auth-required":
        case "response-too-large":
        case "bad-response":
        case "forbidden":
        case "not-found":
        case "refused":
        case "redirect":
        case "device-left-over":
            return f.retryable ? { a: "retry", afterMs: null } : { a: "fail", failure: { code: "not-sent", retryable: false } };
        default: {
            const unhandled: never = f.code;
            return unhandled;
        }
    }
}

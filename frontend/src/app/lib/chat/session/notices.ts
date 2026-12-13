// Everything the session's state says to a person is one of these fixed
// sentences, chosen by a code. No backend, homeserver, crypto or browser
// error text ever reaches a state: a failure is mapped to a code here, and
// the code to its sentence (AGENTS.md: no raw errors in the UI; the fallback
// is `INTERNAL_ERROR_MESSAGE`'s kind of sentence, never the cause).
//
// Wording follows the design (C.5, C.6, D.3) and its owner defaults: the
// no-history and no-recovery statements are plain, and nothing here offers
// a reset of the chat identity.

import type { Failure } from "../matrix/result";

export type Notice =
    /** `wrong-passphrase`: never destroyed; a client bug. */
    | "cannot-open"
    /** `store-incomplete`: a half-deleted store was finished and a new device made. */
    | "reset-incomplete"
    /** `store-deleted`: the browser's data for this chat is gone. */
    | "data-cleared"
    /** `store-unavailable` three times. */
    | "storage-unavailable"
    /** The server ended this browser's chat device. */
    | "device-removed"
    /** The crypto stopped and would not come back. */
    | "stopped"
    | "cannot-reach"
    /** The chat account is blocked or closed. */
    | "account-unavailable"
    | "something-went-wrong"
    /** Sign-out could not remove this browser's chat data. */
    | "sign-out-incomplete"
    /** The app session ended without a sign-out. */
    | "session-expired"
    /** This browser holds another account's chat data. */
    | "other-account"
    | "no-web-locks"
    | "unsupported-browser"
    | "open-elsewhere"
    | "open-elsewhere-stuck"
    | "declined-elsewhere"
    | "closed-here";

export const NOTICE_TEXT: Readonly<Record<Notice, string>> = {
    "cannot-open": "Chat couldn't be opened on this browser.",
    "reset-incomplete": "Chat was reset on this browser.",
    "data-cleared": "This browser's chat data was cleared. Messages you received here can't be shown again.",
    "storage-unavailable": "Chat storage isn't available right now.",
    "device-removed": "This browser was signed out of chat from another device.",
    stopped: "Chat stopped unexpectedly. Reload the page to continue.",
    "cannot-reach": "Chat can't reach the server right now.",
    "account-unavailable": "Your chat account isn't available. Contact your administrator.",
    "something-went-wrong": "Something went wrong. Try again.",
    "sign-out-incomplete": "Chat data couldn't be removed from this browser. Try signing out again.",
    "session-expired": "Your session ended, so chat is locked. Sign in again to continue.",
    "other-account": "Another account's chat data is stored on this browser. It can't be opened here.",
    "no-web-locks": "This browser can't run encrypted chat.",
    "unsupported-browser": "This browser can't run encrypted chat.",
    "open-elsewhere": "Chat is open in another tab.",
    "open-elsewhere-stuck": "Chat is still running in another tab: switch to it or close it, then try again.",
    "declined-elsewhere": "The other tab kept the chat.",
    "closed-here": "Chat isn't open anywhere right now.",
};

/** Why a Matrix or bridge call failed, as far as the session cares: nothing else about the failure is kept. */
export type CallFailure = "app-session-ended" | "account-unavailable" | "retryable" | "refused";

/** A bridge (backend) call's failure: 401 is the app session; a 4xx is a refusal; anything else is worth another try. */
export function bridgeFailure(error: unknown): CallFailure {
    const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
    if (status === 401) return "app-session-ended";
    if (status === 403 || status === 404 || status === 409) return "account-unavailable";
    if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) return "refused";
    return "retryable";
}

/** What a failed Matrix call (sign-in, renewal) means for the session. */
export type MatrixOutcome = "retry" | "app-session-ended" | "account-unavailable" | "device-ended" | "broken";

export function matrixOutcome(f: Pick<Failure, "code" | "status" | "retryable">): MatrixOutcome {
    if (f.code === "logged-out") return "device-ended";
    if (f.code === "bridge-failed" || f.code === "renewal-failed") {
        if (f.status === 401) return "app-session-ended";
        if (f.status === 403 || f.status === 404 || f.status === 409) return "account-unavailable";
    }
    if (f.code === "session-mismatch" || f.code === "invalid-homeserver") return "broken";
    return f.retryable ? "retry" : "broken";
}

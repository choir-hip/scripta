export const AUTH_SESSION_INVALIDATED_EVENT = "mike:auth-session-invalidated";
export const AUTH_USER_SIGN_OUT_EVENT = "mike:auth-user-sign-out";

/** The cross-tab auth broadcast: one channel, and a storage key for browsers whose tabs cannot share a channel. */
export const AUTH_SYNC_CHANNEL = "mike-auth-state";
export const AUTH_SYNC_STORAGE_KEY = "mike-auth-state-change";

/**
 * Why a tab became signed out. `user`: the person signed out (here or in
 * another tab). `expired`: the session was lost (a 401, or the session
 * check found none). The chat tells them apart: a sign-out destroys the
 * chat device, an expiry only locks it. A message without a cause (an
 * older tab) is read as an expiry, the reversible reading.
 */
export type AuthSignOutCause = "user" | "expired";

export type AuthSyncMessage = {
    state: "signed-in" | "signed-out";
    nonce: string;
    cause?: AuthSignOutCause;
};

/** A cross-tab auth message's shape, or null for anything else (a storage value is untrusted text). */
export function parseAuthSyncMessage(value: unknown): AuthSyncMessage | null {
    if (typeof value !== "object" || value === null) return null;
    const { state, nonce, cause } = value as Record<string, unknown>;
    if (state !== "signed-in" && state !== "signed-out") return null;
    if (typeof nonce !== "string") return null;
    if (cause !== undefined && cause !== "user" && cause !== "expired") return null;
    return cause === undefined ? { state, nonce } : { state, nonce, cause };
}

/**
 * Fetch an authenticated application resource and immediately invalidate the
 * browser's in-memory auth state when the backend rejects the session.
 */
export async function authenticatedFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
): Promise<Response> {
    const response = await globalThis.fetch(input, {
        ...init,
        credentials: "include",
    });

    if (response.status === 401 && typeof window !== "undefined") {
        window.dispatchEvent(new Event(AUTH_SESSION_INVALIDATED_EVENT));
    }

    return response;
}

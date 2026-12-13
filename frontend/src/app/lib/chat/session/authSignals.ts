// The app's cross-tab auth broadcast (lib/authEvents.ts), as the chat reads
// it. The channel delivers to every other channel object of the same name,
// including one in the tab that sent: so a sign-out here reaches the chat
// here too, and in every other tab, the same way. The storage event is the
// fallback for browsers whose tabs cannot share a channel (it never fires in
// the tab that wrote). A message heard by both is delivered once.

import {
    AUTH_SYNC_CHANNEL,
    AUTH_SYNC_STORAGE_KEY,
    AUTH_USER_SIGN_OUT_EVENT,
    parseAuthSyncMessage,
    type AuthSyncMessage,
} from "@/app/lib/authEvents";
import type { AuthSignal, AuthSignals } from "./types";

/** `signed-out` without a cause (an older tab) is `unknown`: the chat reads it as an expiry, never as a sign-out. */
export function toAuthSignal(message: AuthSyncMessage): AuthSignal {
    return message.state === "signed-in" ? { state: "signed-in" } : { state: "signed-out", cause: message.cause ?? "unknown" };
}

const REMEMBERED = 16;

export function browserAuthSignals(): AuthSignals {
    return {
        subscribe(listener) {
            const seen: string[] = [];
            const deliver = (raw: unknown) => {
                const message = parseAuthSyncMessage(raw);
                if (message === null || seen.includes(message.nonce)) return;
                seen.push(message.nonce);
                if (seen.length > REMEMBERED) seen.shift();
                listener(toAuthSignal(message));
            };
            const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(AUTH_SYNC_CHANNEL);
            const onMessage = (event: MessageEvent) => deliver(event.data);
            const onStorage = (event: StorageEvent) => {
                if (event.key !== AUTH_SYNC_STORAGE_KEY || !event.newValue) return;
                try {
                    deliver(JSON.parse(event.newValue));
                } catch {
                    // Not ours: ignored.
                }
            };
            const onUserSignOut = () => {
                listener({ state: "signed-out", cause: "user" });
            };
            channel?.addEventListener("message", onMessage);
            window.addEventListener("storage", onStorage);
            window.addEventListener(AUTH_USER_SIGN_OUT_EVENT, onUserSignOut);
            return () => {
                channel?.removeEventListener("message", onMessage);
                channel?.close();
                window.removeEventListener("storage", onStorage);
                window.removeEventListener(AUTH_USER_SIGN_OUT_EVENT, onUserSignOut);
            };
        },
    };
}

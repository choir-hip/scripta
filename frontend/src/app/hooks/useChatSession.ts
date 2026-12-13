"use client";

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { ChatSession } from "@/app/lib/chat/session/session";
import type { ChatSessionSnapshot } from "@/app/lib/chat/session/types";

const OFF: ChatSessionSnapshot = { state: { phase: "idle" }, notice: null, cleanup: "none" };
const noSubscription = () => () => undefined;

export interface ChatSessionActions {
    /** "Use here": takes the chat from the tab that has it. */
    useHere(): void;
    /** "Try again". */
    retry(): void;
    /** "Set up again" after the device was removed, and the same start the hook makes itself. */
    start(): void;
    /** Signs out of chat. The app's own sign-out is seen through its broadcast, so this is for a chat-only sign-out. */
    signOut(): void;
    /** Clears another account's chat data left on this browser, then starts this account's chat. */
    removeOtherAccountData(): void;
}

/**
 * The chat session of this tab, for the UI to render.
 *
 * - `enabled` is the chat's gate (the server-read flag AND the bridge's
 *   report). While it is false nothing is built: `createSession` is not
 *   called, no request is made, no worker or module is touched.
 * - `appUserId` is the signed-in app user (null: none). Going from a user to
 *   none locks the chat (an expiry); a sign-out is told apart by the app's
 *   broadcast, which the session reads itself (it destroys the chat device).
 * - Leaving the page lets the owner lock go and destroys nothing.
 */
export function useChatSession(options: { enabled: boolean; appUserId: string | null; createSession: () => ChatSession }): { snapshot: ChatSessionSnapshot; actions: ChatSessionActions; session: ChatSession | null } {
    const { enabled, appUserId, createSession } = options;
    const session = useMemo(() => (enabled ? createSession() : null), [enabled, createSession]);
    const snapshot = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getSnapshot ?? (() => OFF), () => OFF);

    useEffect(() => {
        session?.setAppUser(appUserId);
    }, [session, appUserId]);
    useEffect(() => {
        if (!session) return;
        return () => {
            if (session.getSnapshot().state.phase === "signing-out") {
                void session
                    .signOut()
                    .finally(() => void session.stop())
                    .catch(() => undefined);
                return;
            }
            void session.stop();
        };
    }, [session]);

    const useHere = useCallback(() => void session?.useHere(), [session]);
    const retry = useCallback(() => void session?.retry(), [session]);
    const start = useCallback(() => void session?.start(), [session]);
    const signOut = useCallback(() => void session?.signOut(), [session]);
    const removeOtherAccountData = useCallback(() => void session?.removeOtherAccountData(), [session]);
    const actions = useMemo(() => ({ useHere, retry, start, signOut, removeOtherAccountData }), [useHere, retry, start, signOut, removeOtherAccountData]);
    return { snapshot, actions, session };
}

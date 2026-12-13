"use client";

import React, {
    createContext,
    useContext,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    ReactNode,
} from "react";
import {
    getAuthSession,
    logout,
    updateAuthEmail,
    updateAuthPassword,
    type AuthUser,
} from "@/app/lib/authApi";
import {
    AUTH_SESSION_INVALIDATED_EVENT,
    AUTH_SYNC_CHANNEL,
    AUTH_SYNC_STORAGE_KEY,
    AUTH_USER_SIGN_OUT_EVENT,
    type AuthSignOutCause,
    type AuthSyncMessage,
} from "@/app/lib/authEvents";
import { setReportingUser } from "@/app/lib/errorReporting";
import { resetDictationVocabulary } from "@/app/lib/voice/dictationVocabulary";

type User = AuthUser;

interface AuthContextType {
    user: User | null;
    isAuthenticated: boolean;
    authLoading: boolean;
    authError: string | null;
    signOut: () => Promise<void>;
    updateEmail: (email: string) => Promise<User>;
    setPassword: (password: string) => Promise<void>;
    refreshSession: () => Promise<User | null>;
    retrySession: () => Promise<User | null>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);
const SESSION_ERROR_MESSAGE =
    "We could not check your session. Please try again.";
const EXPIRED_SESSION_MESSAGE = "Your session expired. Please log in again.";

export function AuthProvider({ children }: { children: ReactNode }) {
    const [user, setUser] = useState<User | null>(null);
    const [authLoading, setAuthLoading] = useState(true);
    const [authError, setAuthError] = useState<string | null>(null);
    const channelRef = useRef<BroadcastChannel | null>(null);
    const sessionRequestRef = useRef<Promise<User | null> | null>(null);

    const broadcastAuthState = useCallback(
        (state: AuthSyncMessage["state"], cause?: AuthSignOutCause) => {
            const message: AuthSyncMessage = {
                state,
                ...(cause ? { cause } : {}),
                nonce:
                    typeof crypto.randomUUID === "function"
                        ? crypto.randomUUID()
                        : `${Date.now()}-${Math.random()}`,
            };
            channelRef.current?.postMessage(message);
            try {
                window.localStorage.setItem(
                    AUTH_SYNC_STORAGE_KEY,
                    JSON.stringify(message),
                );
            } catch {
                // Cross-tab sync is best-effort when storage is unavailable.
            }
        },
        [],
    );

    // Error reports carry the user id (never the email) so an issue can say
    // how many people it affects; cleared again on sign-out.
    useEffect(() => {
        setReportingUser(user ? { id: user.id } : null);
    }, [user]);

    // A dictation vocabulary holds client names: the next person to sign in
    // on this browser must not get the last one's. Reset when a signed-in
    // user goes (sign-out, another account, a lost session).
    const vocabularyUserRef = useRef<string | null>(null);
    useEffect(() => {
        const id = user?.id ?? null;
        if (vocabularyUserRef.current !== null && vocabularyUserRef.current !== id) {
            resetDictationVocabulary();
        }
        vocabularyUserRef.current = id;
    }, [user]);

    const fetchAndApplySession = useCallback(async () => {
        if (!sessionRequestRef.current) {
            sessionRequestRef.current = getAuthSession().finally(() => {
                sessionRequestRef.current = null;
            });
        }
        const nextUser = await sessionRequestRef.current;
        setUser(nextUser);
        setAuthError(null);
        return nextUser;
    }, []);

    useEffect(() => {
        const channel =
            typeof BroadcastChannel === "undefined"
                ? null
                : new BroadcastChannel(AUTH_SYNC_CHANNEL);
        channelRef.current = channel;

        const applySyncMessage = (message: AuthSyncMessage) => {
            if (message.state === "signed-out") {
                if (message.cause === "user" && typeof window !== "undefined") {
                    window.dispatchEvent(new Event(AUTH_USER_SIGN_OUT_EVENT));
                }
                setUser(null);
                setAuthError(null);
                setAuthLoading(false);
                return;
            }

            void fetchAndApplySession().catch(() => {
                setAuthError(SESSION_ERROR_MESSAGE);
            });
        };

        const onChannelMessage = (event: MessageEvent<AuthSyncMessage>) => {
            if (
                event.data?.state === "signed-in" ||
                event.data?.state === "signed-out"
            ) {
                applySyncMessage(event.data);
            }
        };
        const onStorage = (event: StorageEvent) => {
            if (event.key !== AUTH_SYNC_STORAGE_KEY || !event.newValue) return;
            try {
                const message = JSON.parse(event.newValue) as AuthSyncMessage;
                if (
                    message.state === "signed-in" ||
                    message.state === "signed-out"
                ) {
                    applySyncMessage(message);
                }
            } catch {
                // Ignore unrelated or malformed storage values.
            }
        };
        const onInvalidated = () => {
            setUser(null);
            setAuthError(EXPIRED_SESSION_MESSAGE);
            setAuthLoading(false);
            broadcastAuthState("signed-out", "expired");
        };
        const onVisibilityChange = () => {
            if (document.visibilityState !== "visible") return;
            void fetchAndApplySession().catch(() => {
                setAuthError(SESSION_ERROR_MESSAGE);
            });
        };
        const onFocus = () => {
            void fetchAndApplySession().catch(() => {
                setAuthError(SESSION_ERROR_MESSAGE);
            });
        };

        channel?.addEventListener("message", onChannelMessage);
        window.addEventListener("storage", onStorage);
        window.addEventListener(AUTH_SESSION_INVALIDATED_EVENT, onInvalidated);
        window.addEventListener("focus", onFocus);
        document.addEventListener("visibilitychange", onVisibilityChange);

        // The first read gets one fresh attempt: a page reloaded as the app
        // returns from the background can send it over a connection that
        // died meanwhile, and failing it outright would sign the user out.
        void fetchAndApplySession()
            .catch(() => fetchAndApplySession())
            .catch(() => {
                setAuthError(SESSION_ERROR_MESSAGE);
            })
            .finally(() => setAuthLoading(false));

        return () => {
            channel?.removeEventListener("message", onChannelMessage);
            channel?.close();
            channelRef.current = null;
            window.removeEventListener("storage", onStorage);
            window.removeEventListener(
                AUTH_SESSION_INVALIDATED_EVENT,
                onInvalidated,
            );
            window.removeEventListener("focus", onFocus);
            document.removeEventListener(
                "visibilitychange",
                onVisibilityChange,
            );
        };
    }, [broadcastAuthState, fetchAndApplySession]);

    const refreshSession = useCallback(async () => {
        try {
            const nextUser = await fetchAndApplySession();
            setAuthLoading(false);
            if (nextUser) broadcastAuthState("signed-in");
            else broadcastAuthState("signed-out", "expired");
            return nextUser;
        } catch (error) {
            setAuthError(SESSION_ERROR_MESSAGE);
            setAuthLoading(false);
            throw error;
        }
    }, [broadcastAuthState, fetchAndApplySession]);

    const signOut = useCallback(async () => {
        try {
            await logout("local");
            if (typeof window !== "undefined") {
                window.dispatchEvent(new Event(AUTH_USER_SIGN_OUT_EVENT));
            }
            broadcastAuthState("signed-out", "user");
            setUser(null);
            setAuthError(null);
        } catch (error) {
            setAuthError("Unable to sign out. Please try again.");
            throw error;
        }
    }, [broadcastAuthState]);

    const updateEmail = useCallback(async (email: string) => {
        const { user: nextUser } = await updateAuthEmail(
            email,
            "/settings?emailChange=processed",
        );
        setUser(nextUser);
        return nextUser;
    }, []);

    const setPassword = useCallback(async (password: string) => {
        const { user: nextUser } = await updateAuthPassword(password);
        setUser(nextUser);
    }, []);

    // A fresh object here re-renders every consumer of this context on every
    // provider render, sign-in state change or not. Each callback above is
    // itself memoized, so this only changes when user/authLoading/authError do.
    const value = useMemo<AuthContextType>(
        () => ({
            user,
            isAuthenticated: !!user,
            authLoading,
            authError,
            signOut,
            updateEmail,
            setPassword,
            refreshSession,
            retrySession: refreshSession,
        }),
        [
            user,
            authLoading,
            authError,
            signOut,
            updateEmail,
            setPassword,
            refreshSession,
        ],
    );

    return (
        <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
    );
}

export function useOptionalAuth() {
    return useContext(AuthContext);
}

export function useAuth() {
    const context = useOptionalAuth();
    if (context === undefined) {
        throw new Error("useAuth must be used within an AuthProvider");
    }
    return context;
}

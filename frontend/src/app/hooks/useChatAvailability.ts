"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/app/contexts/AuthContext";
import { useChatWebFlag } from "@/app/contexts/ChatFlagContext";
import { getMatrixAccount } from "@/app/lib/mikeApi";
import type { MatrixAccountResponse } from "@mike/contracts";

export type MatrixEnabledAccount = Extract<
    MatrixAccountResponse,
    { enabled: true }
>;

export interface ChatAvailability {
    readonly webEnabled: boolean;
    readonly bridgeEnabled: boolean;
    /** True only when BOTH the web setting and the backend bridge report enabled. */
    readonly enabled: boolean;
    readonly loading: boolean;
    readonly account: MatrixEnabledAccount | null;
    readonly error: unknown;
    readonly retry: () => void;
}

/**
 * Resolves the two-part chat feature gate (design G.0):
 * 1. `CHAT_CLIENT_ENABLED` read on the Next server at request time;
 * 2. `GET /matrix/account` reporting `{ enabled: true }`.
 *
 * Makes zero network calls when the web flag is off or the user is signed out.
 */
export function useChatAvailability(): ChatAvailability {
    const webEnabled = useChatWebFlag();
    const { user } = useAuth();
    const userId = user?.id ?? null;

    const [attempt, setAttempt] = useState(0);
    const [resolved, setResolved] = useState<{
        userId: string;
        attempt: number;
        account: MatrixEnabledAccount | null;
        error: unknown;
    } | null>(null);

    const active = webEnabled && userId !== null;

    useEffect(() => {
        if (!active || userId === null) return;
        let cancelled = false;
        getMatrixAccount()
            .then((account) => {
                if (cancelled) return;
                setResolved({
                    userId,
                    attempt,
                    account: account.enabled ? account : null,
                    error: null,
                });
            })
            .catch((error: unknown) => {
                if (cancelled) return;
                setResolved({
                    userId,
                    attempt,
                    account: null,
                    error,
                });
            });
        return () => {
            cancelled = true;
        };
    }, [active, userId, attempt]);

    if (!active) {
        return {
            webEnabled,
            bridgeEnabled: false,
            enabled: false,
            loading: false,
            account: null,
            error: null,
            retry: () => setAttempt((n) => n + 1),
        };
    }

    const current =
        resolved !== null &&
        resolved.userId === userId &&
        resolved.attempt === attempt
            ? resolved
            : null;

    if (current === null) {
        return {
            webEnabled,
            bridgeEnabled: false,
            enabled: false,
            loading: true,
            account: null,
            error: null,
            retry: () => setAttempt((n) => n + 1),
        };
    }

    const bridgeEnabled = current.account !== null;
    return {
        webEnabled,
        bridgeEnabled,
        enabled: webEnabled && bridgeEnabled,
        loading: false,
        account: current.account,
        error: current.error,
        retry: () => setAttempt((n) => n + 1),
    };
}

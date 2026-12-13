"use client";

import { useEffect, useState } from "react";
import type { MatrixEnabledAccount } from "@/app/hooks/useChatAvailability";
import type { ChatSessionGateState } from "./types";

export function checkBrowserChatSupport(): string | null {
    if (typeof window === "undefined") return null;
    if (typeof navigator === "undefined" || !("locks" in navigator)) {
        return "This browser does not support Web Locks (for example, some private browsing modes or older browsers).";
    }
    if (!("indexedDB" in window)) {
        return "Local encrypted storage (IndexedDB) is unavailable in this browser.";
    }
    if (!window.crypto || !("subtle" in window.crypto)) {
        return "Browser cryptography APIs are unavailable in this context.";
    }
    if (typeof Worker === "undefined") {
        return "Web Workers are unavailable in this browser.";
    }
    return null;
}

/**
 * Minimal stub for the parallel C3 session-lifecycle package
 * (`lib/chat/session/`). Checks browser prerequisites and transitions to a
 * truthful locked placeholder without starting any worker or fetching WASM.
 */
export function useStubChatGate(
    account: MatrixEnabledAccount | null,
): ChatSessionGateState {
    const [unsupportedReason, setUnsupportedReason] = useState<string | null>(
        null,
    );
    const [checked, setChecked] = useState(false);

    useEffect(() => {
        const timer = window.setTimeout(() => {
            setUnsupportedReason(checkBrowserChatSupport());
            setChecked(true);
        }, 0);
        return () => window.clearTimeout(timer);
    }, []);

    if (!account || !checked) {
        return { status: "loading", message: "Checking browser support…" };
    }
    if (unsupportedReason !== null) {
        return { status: "unsupported-browser", reason: unsupportedReason };
    }
    return {
        status: "locked",
        reason: "setting-up",
    };
}

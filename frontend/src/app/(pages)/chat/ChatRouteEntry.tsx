"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useState } from "react";
import { notFound, useRouter } from "next/navigation";
import { ChatGate } from "@/app/components/directchat/ChatGate";
import { ChatHandleGate } from "@/app/components/directchat/ChatHandleGate";
import type { ChatSessionGateState } from "@/app/components/directchat/types";
import { FullScreenLoader } from "@/app/components/shared/FullScreenLoader";
import { useAuth } from "@/app/contexts/AuthContext";
import { useChatAvailability } from "@/app/hooks/useChatAvailability";
import type { EmbedOriginConfig } from "@/app/lib/chat/embeds/originPolicy";
import { getMatrixChatHandle, MikeApiError } from "@/app/lib/mikeApi";

const DynamicLiveChatGate = dynamic(
    () =>
        import("@/app/components/directchat/LiveChatGate").then(
            (m) => m.LiveChatGate,
        ),
    {
        ssr: false,
        loading: () => <FullScreenLoader />,
    },
);

interface ChatRouteEntryProps {
    initialRoomId?: string | null;
    embedOriginConfig?: EmbedOriginConfig;
    /** Test injection seam for the session gate state. */
    gateOverride?: ChatSessionGateState;
}

/**
 * Client entry for `/chat` and `/chat/[roomId]`.
 * Enforces the second half of G.0: if the backend bridge (`GET /matrix/account`)
 * reports disabled (or 404), `/chat` answers not-found and never loads any
 * crypto worker or WASM module.
 */
export function ChatRouteEntry({
    initialRoomId = null,
    embedOriginConfig,
    gateOverride,
}: ChatRouteEntryProps) {
    const router = useRouter();
    const { user } = useAuth();
    const availability = useChatAvailability();
    const userId = user?.id ?? null;
    const needsHandle = gateOverride === undefined && availability.bridgeEnabled;
    const [handleState, setHandleState] = useState<{
        userId: string | null;
        status: "loading" | "ready" | "error";
        handle: string | null;
        error: unknown;
    }>({ userId: null, status: "loading", handle: null, error: null });
    const [handleAttempt, setHandleAttempt] = useState(0);
    const retryHandle = useCallback(() => setHandleAttempt((n) => n + 1), []);

    useEffect(() => {
        if (!needsHandle || !userId) return;
        let cancelled = false;
        getMatrixChatHandle()
            .then((result) => {
                if (cancelled) return;
                setHandleState({
                    userId,
                    status: "ready",
                    handle: result.handle,
                    error: null,
                });
            })
            .catch((error: unknown) => {
                if (cancelled) return;
                setHandleState({
                    userId,
                    status: "error",
                    handle: null,
                    error,
                });
            });
        return () => {
            cancelled = true;
        };
    }, [needsHandle, userId, handleAttempt]);

    if (!availability.webEnabled) {
        notFound();
    }

    if (availability.loading) {
        return <FullScreenLoader />;
    }

    if (availability.error) {
        if (
            availability.error instanceof MikeApiError &&
            availability.error.status === 404
        ) {
            notFound();
        }
        return (
            <ChatGate
                gate={{
                    status: "error",
                    code: "bridge-unavailable",
                    onRetry: availability.retry,
                }}
            />
        );
    }

    if (!user) {
        return <FullScreenLoader />;
    }

    if (!availability.bridgeEnabled) {
        notFound();
    }

    const handleSelectRoomRoute = (roomId: string | null) => {
        router.push(roomId ? `/chat/${encodeURIComponent(roomId)}` : "/chat");
    };

    if (gateOverride) {
        return (
            <ChatGate
                gate={gateOverride}
                initialRoomId={initialRoomId}
                onSelectRoomRoute={handleSelectRoomRoute}
            />
        );
    }

    const currentHandle =
        handleState.userId === userId &&
        handleState.status !== "loading"
            ? handleState
            : null;
    if (currentHandle === null) return <FullScreenLoader />;
    if (currentHandle.status === "error") {
        return (
            <div
                role="alert"
                className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-sm text-gray-700"
            >
                <p>Could not check your chat name. Please try again.</p>
                <button
                    type="button"
                    className="rounded-full bg-gray-900 px-4 py-2 text-sm text-white"
                    onClick={retryHandle}
                >
                    Try again
                </button>
            </div>
        );
    }
    if (!currentHandle.handle) {
        return (
            <ChatHandleGate
                serverName={availability.account?.server_name ?? ""}
                onSaved={(handle) =>
                    setHandleState((prev) => ({
                        ...prev,
                        userId,
                        status: "ready",
                        handle,
                        error: null,
                    }))
                }
            />
        );
    }

    return (
        <DynamicLiveChatGate
            initialRoomId={initialRoomId}
            appUserId={user.id}
            embedOriginConfig={embedOriginConfig}
            onSelectRoomRoute={handleSelectRoomRoute}
        />
    );
}

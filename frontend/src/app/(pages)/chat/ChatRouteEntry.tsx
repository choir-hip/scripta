"use client";

import dynamic from "next/dynamic";
import { notFound, useRouter } from "next/navigation";
import { ChatGate } from "@/app/components/directchat/ChatGate";
import type { ChatSessionGateState } from "@/app/components/directchat/types";
import { FullScreenLoader } from "@/app/components/shared/FullScreenLoader";
import { useAuth } from "@/app/contexts/AuthContext";
import { useChatAvailability } from "@/app/hooks/useChatAvailability";
import type { EmbedOriginConfig } from "@/app/lib/chat/embeds/originPolicy";
import { MikeApiError } from "@/app/lib/mikeApi";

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

    return (
        <DynamicLiveChatGate
            initialRoomId={initialRoomId}
            appUserId={user.id}
            embedOriginConfig={embedOriginConfig}
            onSelectRoomRoute={handleSelectRoomRoute}
        />
    );
}

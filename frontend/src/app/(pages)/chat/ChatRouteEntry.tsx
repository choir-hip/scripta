"use client";

import { notFound, useRouter } from "next/navigation";
import { ChatGate } from "@/app/components/directchat/ChatGate";
import type { ChatSessionGateState } from "@/app/components/directchat/types";
import { useStubChatGate } from "@/app/components/directchat/useStubChatGate";
import { FullScreenLoader } from "@/app/components/shared/FullScreenLoader";
import { useChatAvailability } from "@/app/hooks/useChatAvailability";
import { MikeApiError } from "@/app/lib/mikeApi";

interface ChatRouteEntryProps {
    initialRoomId?: string | null;
    /** Test/C3 injection seam for the session gate state. */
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
    gateOverride,
}: ChatRouteEntryProps) {
    const router = useRouter();
    const availability = useChatAvailability();
    const stubGate = useStubChatGate(availability.account);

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

    if (!availability.bridgeEnabled) {
        notFound();
    }

    const activeGate = gateOverride ?? stubGate;

    return (
        <ChatGate
            gate={activeGate}
            initialRoomId={initialRoomId}
            onSelectRoomRoute={(roomId) => {
                router.push(
                    roomId ? `/chat/${encodeURIComponent(roomId)}` : "/chat",
                );
            }}
        />
    );
}

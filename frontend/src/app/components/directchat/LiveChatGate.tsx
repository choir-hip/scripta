"use client";

import { useCallback } from "react";
import { notFound, useRouter } from "next/navigation";
import { Modal } from "@/app/components/modals/Modal";
import { loginPathFor } from "@/app/lib/authRedirects";
import { createBrowserChatSession } from "@/app/lib/chat/browserPlatform";
import type { EmbedOriginConfig } from "@/app/lib/chat/embeds/originPolicy";
import { ChatGate } from "./ChatGate";
import { ChatHelpNotice } from "./ChatHelpNotice";
import { DevicesModal } from "./DevicesModal";
import { IdentityChangeModal } from "./IdentityChangeModal";
import { TermsAcceptanceGate } from "./safety/TermsAcceptanceGate";
import { useLiveChatGate } from "./useLiveChatGate";
import { VerificationModal } from "./VerificationModal";

export interface LiveChatGateProps {
    readonly initialRoomId?: string | null;
    readonly appUserId: string | null;
    readonly embedOriginConfig?: EmbedOriginConfig;
    readonly onSelectRoomRoute?: (roomId: string | null) => void;
}

/**
 * Live `/chat` workspace entry: connects `useChatSession` with the lazy
 * browser crypto platform (`createBrowserChatSession`), C5 room actions,
 * and C6 verification / identity-change / devices / help modals.
 */
export function LiveChatGate({
    initialRoomId = null,
    appUserId,
    embedOriginConfig,
    onSelectRoomRoute,
}: LiveChatGateProps) {
    const router = useRouter();
    const onNavigateLogin = useCallback(() => {
        const path = initialRoomId
            ? `/chat/${encodeURIComponent(initialRoomId)}`
            : "/chat";
        router.push(loginPathFor(path));
    }, [initialRoomId, router]);

    const live = useLiveChatGate({
        enabled: true,
        appUserId,
        embedOriginConfig,
        createSession: createBrowserChatSession,
        onNavigateLogin,
    });

    if (live.chatOff) {
        notFound();
    }

    if (live.gate.status === "ready" && !live.termsGate.accepted) {
        return (
            <TermsAcceptanceGate
                loading={live.termsGate.loading}
                termsVersion={live.termsGate.termsVersion}
                error={live.termsGate.error}
                submitting={live.termsGate.submitting}
                onAccept={live.termsGate.onAccept}
                onRetry={live.termsGate.onRetry}
            />
        );
    }

    return (
        <>
            <ChatGate
                gate={live.gate}
                initialRoomId={initialRoomId}
                onSelectRoomRoute={onSelectRoomRoute}
            />

            <VerificationModal {...live.verificationModal} />
            <DevicesModal {...live.devicesModal} />
            <IdentityChangeModal {...live.identityChangeModal} />

            <Modal
                open={live.helpModal.open}
                onClose={live.helpModal.onClose}
                size="md"
                breadcrumbs={["Browser storage and licences"]}
                className="h-auto max-h-[min(640px,calc(100vh-2rem))]"
                cancelAction={{ label: "Close", onClick: live.helpModal.onClose }}
            >
                <div className="min-h-0 flex-1 overflow-y-auto pb-4 pt-1">
                    <ChatHelpNotice className="border-t-0 pt-0" />
                </div>
            </Modal>
        </>
    );
}

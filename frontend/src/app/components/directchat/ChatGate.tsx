"use client";

import Link from "next/link";
import {
    AlertTriangle,
    Loader2,
    Lock,
    Monitor,
    RefreshCw,
    ShieldAlert,
} from "lucide-react";
import { FullScreenLoader } from "@/app/components/shared/FullScreenLoader";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { textButtonUIClassName } from "@/shared/ui/TextButtonUI.styles";
import { ChatShell } from "./ChatShell";
import { gateErrorCopy, lockScreenCopy } from "./messages";
import type { ChatSessionGateState } from "./types";

interface ChatGateProps {
    gate: ChatSessionGateState;
    initialRoomId?: string | null;
    onSelectRoomRoute?: (roomId: string | null) => void;
}

function GateCard({
    icon,
    title,
    body,
    actions,
    footer,
}: {
    icon: React.ReactNode;
    title: string;
    body: string;
    actions?: React.ReactNode;
    footer?: React.ReactNode;
}) {
    return (
        <div className="flex min-h-0 flex-1 items-center justify-center p-4">
            <div className="w-full max-w-md">
                <GlassCardUI>
                    <div className="flex flex-col gap-4 p-6">
                        <div className="flex items-start gap-3">
                            <span
                                aria-hidden="true"
                                className="mt-0.5 shrink-0 text-gray-700"
                            >
                                {icon}
                            </span>
                            <div className="min-w-0 flex-1 space-y-1.5">
                                <h1 className="font-serif text-xl font-medium text-gray-900">
                                    {title}
                                </h1>
                                <p className="text-sm text-gray-600">{body}</p>
                            </div>
                        </div>

                        {actions && (
                            <div className="flex flex-wrap items-center gap-2">
                                {actions}
                            </div>
                        )}

                        {footer && (
                            <div className="border-t border-gray-200 pt-3 text-xs text-gray-500">
                                {footer}
                            </div>
                        )}
                    </div>
                </GlassCardUI>
            </div>
        </div>
    );
}

/**
 * Gate screen driven by the C3 session-lifecycle seam (`ChatSessionGateState`).
 * Renders loading, unsupported-browser, open-elsewhere, locked/verification,
 * store/session errors, or the ready workspace (`ChatShell`).
 *
 * Never offers an identity reset anywhere (D-RECOVERY / D-EMAIL-SENDER).
 */
export function ChatGate({
    gate,
    initialRoomId = null,
    onSelectRoomRoute,
}: ChatGateProps) {
    switch (gate.status) {
        case "loading":
            if (!gate.message) {
                return <FullScreenLoader />;
            }
            return (
                <div
                    role="status"
                    aria-label={gate.message}
                    className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-sm text-gray-600"
                >
                    <Loader2
                        className="h-5 w-5 animate-spin text-gray-500"
                        aria-hidden="true"
                    />
                    <p>{gate.message}</p>
                </div>
            );

        case "unsupported-browser":
            return (
                <GateCard
                    icon={<ShieldAlert className="h-5 w-5" />}
                    title="This browser can't run encrypted chat"
                    body={
                        gate.reason ??
                        "Encrypted chat requires Web Locks and local browser storage."
                    }
                />
            );

        case "open-elsewhere":
            return (
                <GateCard
                    icon={<Monitor className="h-5 w-5" />}
                    title="Chat is open in another tab"
                    body={
                        gate.message ??
                        "Only one tab can hold your encrypted chat session at a time."
                    }
                    actions={
                        <PillButtonUI
                            tone="black"
                            size="sm"
                            loading={gate.takingOver}
                            onClick={gate.onTakeOver}
                        >
                            Use here
                        </PillButtonUI>
                    }
                />
            );

        case "signed-out":
            return (
                <GateCard
                    icon={<Lock className="h-5 w-5" />}
                    title="Signed out of chat"
                    body="This browser's chat keys and session were removed. Past messages on this browser can't be shown again."
                    actions={
                        <PillButtonUI
                            tone="black"
                            size="sm"
                            onClick={gate.onStart}
                        >
                            Set up chat on this browser
                        </PillButtonUI>
                    }
                />
            );

        case "locked": {
            const copy = lockScreenCopy(gate.reason);
            const isApprovalLock =
                gate.reason === "verify-this-device" ||
                gate.reason === "no-other-device";
            return (
                <GateCard
                    icon={<Lock className="h-5 w-5" />}
                    title={copy.title}
                    body={copy.body}
                    actions={
                        <>
                            {gate.onRetry && (
                                <PillButtonUI
                                    tone="black"
                                    size="sm"
                                    onClick={gate.onRetry}
                                >
                                    {gate.reason === "bootstrap-failed"
                                        ? "Retry set-up"
                                        : gate.reason === "session-expired"
                                          ? "Sign in again"
                                          : "Try again"}
                                </PillButtonUI>
                            )}
                            {gate.onAcceptIncomingVerification && (
                                <PillButtonUI
                                    tone="black"
                                    size="sm"
                                    onClick={gate.onAcceptIncomingVerification}
                                >
                                    Accept incoming verification
                                </PillButtonUI>
                            )}
                            {gate.onOpenVerification ? (
                                <PillButtonUI
                                    tone="black"
                                    size="sm"
                                    onClick={gate.onOpenVerification}
                                >
                                    Compare verification emoji
                                </PillButtonUI>
                            ) : (
                                gate.onStartVerification && (
                                    <PillButtonUI
                                        tone="black"
                                        size="sm"
                                        onClick={gate.onStartVerification}
                                    >
                                        {gate.verificationWaiting
                                            ? "Restart verification"
                                            : "Verify this browser"}
                                    </PillButtonUI>
                                )
                            )}
                            {gate.onClearOtherStore && (
                                <PillButtonUI
                                    tone="danger"
                                    size="sm"
                                    onClick={gate.onClearOtherStore}
                                >
                                    Remove previous account data
                                </PillButtonUI>
                            )}
                            {gate.onShowDevices && (
                                <TextButtonUI
                                    size="sm"
                                    onClick={gate.onShowDevices}
                                >
                                    Show my devices
                                </TextButtonUI>
                            )}
                            {isApprovalLock && (
                                <Link
                                    href="/contact"
                                    className={textButtonUIClassName({
                                        size: "sm",
                                        className: "underline underline-offset-2",
                                    })}
                                >
                                    Contact your administrator
                                </Link>
                            )}
                        </>
                    }
                    footer={
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <span>
                                {gate.reason === "no-other-device"
                                    ? "Contact your administrator if you need a new account."
                                    : gate.reason === "verify-this-device"
                                      ? "If you no longer have another approved device, your chat and past messages can't be recovered on this account."
                                      : "Your browser keeps keys locally on this device only."}
                            </span>
                            <a
                                href="/licences/chat-crypto/THIRD-PARTY-NOTICES.txt"
                                target="_blank"
                                rel="noopener noreferrer"
                                className="underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                            >
                                Open-source licences
                            </a>
                        </div>
                    }
                />
            );
        }

        case "error": {
            const copy = gateErrorCopy(gate.code);
            return (
                <GateCard
                    icon={<AlertTriangle className="h-5 w-5 text-red-700" />}
                    title={copy.title}
                    body={copy.body}
                    actions={
                        gate.onRetry ? (
                            <PillButtonUI
                                tone="black"
                                size="sm"
                                onClick={gate.onRetry}
                            >
                                <RefreshCw
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5"
                                />
                                <span>{copy.actionLabel}</span>
                            </PillButtonUI>
                        ) : undefined
                    }
                />
            );
        }

        case "ready":
            return (
                <ChatShell
                    key={gate.ownUserId}
                    session={gate}
                    initialRoomId={initialRoomId}
                    onSelectRoomRoute={onSelectRoomRoute}
                />
            );
    }
}

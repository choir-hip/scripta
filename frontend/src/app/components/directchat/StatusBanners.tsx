"use client";

import {
    AlertTriangle,
    HardDrive,
    Info,
    Loader2,
    ShieldAlert,
    WifiOff,
} from "lucide-react";
import type { SyncStatus } from "@/app/lib/chat/model";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { LIQUID_GLASS_FLAT_CLASS } from "@/app/components/ui/liquid-surface";
import {
    AgentIdentityChangeBanner,
    type AgentIdentityChangedItem,
} from "./agents/AgentIdentityChangeBanner";

interface StatusBannersProps {
    status: SyncStatus;
    newDeviceNotice?: boolean;
    onDismissNewDeviceNotice?: () => void;
    onAcknowledgeContentLoss?: () => void;
    identityChangedUsers?: readonly string[];
    identityChangedVerifiedUsers?: readonly string[];
    onAcceptIdentityChange?: (userIds: readonly string[]) => void;
    onShowIdentityDetails?: (userIds: readonly string[]) => void;
    agentIdentityChanged?: readonly AgentIdentityChangedItem[];
    acceptingAgentIdentityId?: string | null;
    agentIdentityError?: string | null;
    onAcceptAgentIdentityChange?: (agentUserId: string) => void;
}

export function StatusBanners({
    status,
    newDeviceNotice = false,
    onDismissNewDeviceNotice,
    onAcknowledgeContentLoss,
    identityChangedUsers = [],
    identityChangedVerifiedUsers = [],
    onAcceptIdentityChange,
    onShowIdentityDetails,
    agentIdentityChanged = [],
    acceptingAgentIdentityId = null,
    agentIdentityError = null,
    onAcceptAgentIdentityChange,
}: StatusBannersProps) {
    const hasVerifiedIdentityChange = identityChangedUsers.some((user) =>
        identityChangedVerifiedUsers.includes(user),
    );
    const showRetrying =
        status.phase === "backing-off" &&
        !status.cannotReach &&
        (status.backoff?.reason === "rate-limited" ||
            status.backoff?.reason === "storage");

    const showFatalStopped =
        status.phase === "stopped" &&
        (status.stopReason === "sync-refused" ||
            status.stopReason === "sync-too-large" ||
            status.stopReason === "redirect" ||
            status.stopReason === "internal");

    const hasAny =
        status.phase === "connecting" ||
        showRetrying ||
        status.cannotReach ||
        status.heldUp ||
        status.phase === "storage-full" ||
        status.contentMayBeLost ||
        status.verificationMayNeedRestart ||
        showFatalStopped ||
        newDeviceNotice ||
        identityChangedUsers.length > 0 ||
        agentIdentityChanged.length > 0;

    if (!hasAny) return null;

    return (
        <div
            role="status"
            aria-live="polite"
            className="flex flex-col gap-2 px-4 pt-3"
        >
            {status.phase === "connecting" && (
                <div className="flex items-center gap-2 text-xs text-gray-600">
                    <Loader2
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 animate-spin text-gray-500"
                    />
                    <span>Connecting…</span>
                </div>
            )}

            {showRetrying && (
                <div className="flex items-center gap-2 text-xs text-gray-600">
                    <Loader2
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 animate-spin text-gray-500"
                    />
                    <span>Retrying…</span>
                </div>
            )}

            {status.cannotReach && (
                <div
                    className={`flex items-start gap-2 rounded-xl px-3 py-2 text-xs text-amber-800 ${LIQUID_GLASS_FLAT_CLASS}`}
                >
                    <WifiOff
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    />
                    <span>Can&apos;t reach the server. Retrying…</span>
                </div>
            )}

            {status.heldUp && (
                <div
                    className={`flex items-start gap-2 rounded-xl px-3 py-2 text-xs text-amber-800 ${LIQUID_GLASS_FLAT_CLASS}`}
                >
                    <AlertTriangle
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    />
                    <span>Syncing is held up.</span>
                </div>
            )}

            {status.phase === "storage-full" && (
                <div
                    className={`flex items-start gap-2 rounded-xl px-3 py-2 text-xs text-red-700 ${LIQUID_GLASS_FLAT_CLASS}`}
                >
                    <HardDrive
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    />
                    <span>
                        Storage on this device is full. Free some space to keep
                        reading and sending.
                    </span>
                </div>
            )}

            {status.contentMayBeLost && (
                <div
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs text-amber-800 ${LIQUID_GLASS_FLAT_CLASS}`}
                >
                    <div className="flex min-w-0 items-start gap-2">
                        <AlertTriangle
                            aria-hidden="true"
                            className="mt-0.5 h-3.5 w-3.5 shrink-0"
                        />
                        <span>Some messages may be missing.</span>
                    </div>
                    {onAcknowledgeContentLoss && (
                        <TextButtonUI
                            size="sm"
                            onClick={onAcknowledgeContentLoss}
                        >
                            Dismiss
                        </TextButtonUI>
                    )}
                </div>
            )}

            {status.verificationMayNeedRestart && (
                <div
                    className={`flex items-start gap-2 rounded-xl px-3 py-2 text-xs text-gray-700 ${LIQUID_GLASS_FLAT_CLASS}`}
                >
                    <Info
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-500"
                    />
                    <span>
                        A verification in progress may need to start again.
                    </span>
                </div>
            )}

            {showFatalStopped && (
                <div
                    className={`flex items-start gap-2 rounded-xl px-3 py-2 text-xs text-red-700 ${LIQUID_GLASS_FLAT_CLASS}`}
                >
                    <AlertTriangle
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    />
                    <span>Chat is unavailable right now.</span>
                </div>
            )}

            {newDeviceNotice && (
                <div
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs text-gray-700 ${LIQUID_GLASS_FLAT_CLASS}`}
                >
                    <div className="flex min-w-0 items-start gap-2">
                        <Info
                            aria-hidden="true"
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-500"
                        />
                        <span>
                            This browser can read messages from now on. It
                            cannot show earlier ones.
                        </span>
                    </div>
                    {onDismissNewDeviceNotice && (
                        <TextButtonUI
                            size="sm"
                            onClick={onDismissNewDeviceNotice}
                        >
                            Dismiss
                        </TextButtonUI>
                    )}
                </div>
            )}

            {identityChangedUsers.length > 0 && (
                <div
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs text-red-700 ${LIQUID_GLASS_FLAT_CLASS}`}
                >
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                        <ShieldAlert
                            aria-hidden="true"
                            className="mt-0.5 h-3.5 w-3.5 shrink-0"
                        />
                        <div className="min-w-0 flex-1">
                            <span className="[overflow-wrap:anywhere]">
                                {identityChangedUsers.join(", ")}
                            </span>
                            <span>
                                &apos;s identity changed. Messages in this room
                                are paused until you accept the change.
                            </span>
                        </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                        {onShowIdentityDetails && (
                            <TextButtonUI
                                size="sm"
                                onClick={() =>
                                    onShowIdentityDetails(identityChangedUsers)
                                }
                            >
                                Details
                            </TextButtonUI>
                        )}
                        {onAcceptIdentityChange && (
                            <TextButtonUI
                                size="sm"
                                onClick={() =>
                                    onAcceptIdentityChange(identityChangedUsers)
                                }
                            >
                                {hasVerifiedIdentityChange
                                    ? "Accept and verify again"
                                    : "Accept"}
                            </TextButtonUI>
                        )}
                    </div>
                </div>
            )}

            <AgentIdentityChangeBanner
                agents={agentIdentityChanged}
                acceptingAgentId={acceptingAgentIdentityId}
                error={agentIdentityError}
                onAcceptAgentIdentityChange={onAcceptAgentIdentityChange}
            />
        </div>
    );
}

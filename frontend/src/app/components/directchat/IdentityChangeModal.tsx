"use client";

import { ShieldAlert } from "lucide-react";
import type { IdentityChangeDetail } from "@/app/lib/chat/trustActions";
import { Modal } from "@/app/components/modals/Modal";
import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { TextSlabUI } from "@/shared/ui/TextSlabUI";

export interface IdentityChangeModalItem {
    readonly userId: string;
    readonly displayName?: string | null;
    readonly loading?: boolean;
    readonly detail: IdentityChangeDetail | null;
    readonly error?: string | null;
}

export interface IdentityChangeModalProps {
    open: boolean;
    onClose: () => void;
    items: readonly IdentityChangeModalItem[];
    acceptingUserId?: string | null;
    onAccept: (userId: string) => void;
    onAcceptAndVerifyAgain?: (userId: string) => void;
}

/**
 * Identity-change details dialog (§C.6, §D.3).
 * Displays the affected member's display name and full Matrix ID, old vs. new
 * safety codes side by side in `TextSlabUI`, and stronger wording when the
 * contact was previously verified ("Accept and verify again").
 */
export function IdentityChangeModal({
    open,
    onClose,
    items,
    acceptingUserId = null,
    onAccept,
    onAcceptAndVerifyAgain,
}: IdentityChangeModalProps) {
    return (
        <Modal
            open={open}
            onClose={onClose}
            size="md"
            breadcrumbs={["Security key changed"]}
            className="h-auto max-h-[min(680px,calc(100vh-2rem))]"
            cancelAction={{ label: "Close", onClick: onClose }}
        >
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pb-5 pt-1">
                {items.length === 0 ? (
                    <p className="text-sm text-gray-600">
                        No pending security key changes right now.
                    </p>
                ) : (
                    items.map((item) => {
                        const detail = item.detail;
                        const busy = acceptingUserId === item.userId;

                        return (
                            <GlassCardUI key={item.userId}>
                                <div className="flex flex-col gap-3 p-4">
                                    <div className="flex items-start gap-2.5">
                                        <ShieldAlert
                                            aria-hidden="true"
                                            className="mt-0.5 h-4 w-4 shrink-0 text-red-700"
                                        />
                                        <div className="min-w-0 flex-1 space-y-0.5">
                                            {item.displayName && (
                                                <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                                    {item.displayName}
                                                </p>
                                            )}
                                            <p className="text-xs text-gray-700 [overflow-wrap:anywhere]">
                                                {item.userId}
                                            </p>
                                        </div>
                                    </div>

                                    {item.loading ? (
                                        <div
                                            role="status"
                                            aria-label="Loading security key details"
                                            className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                                        >
                                            <TextSlabUI className="space-y-1.5">
                                                <SkeletonLine className="h-2.5 w-24" />
                                                <SkeletonLine className="h-3.5 w-full" />
                                            </TextSlabUI>
                                            <TextSlabUI className="space-y-1.5">
                                                <SkeletonLine className="h-2.5 w-24" />
                                                <SkeletonLine className="h-3.5 w-full" />
                                            </TextSlabUI>
                                        </div>
                                    ) : item.error ? (
                                        <p
                                            role="alert"
                                            className="text-xs text-red-700"
                                        >
                                            {item.error}
                                        </p>
                                    ) : !detail ? (
                                        <p className="text-xs text-gray-600">
                                            No pending security key change for this person.
                                        </p>
                                    ) : (
                                        <>
                                            <p className="text-xs leading-relaxed text-gray-700">
                                                {detail.requiresReverify
                                                    ? "You previously verified this person. Their chat security key changed, so sending is paused. Accepting withdraws your earlier verification—verify them again to confirm it is really them."
                                                    : "This person's chat security key changed, so sending is paused. This can happen when someone sets up chat on a new browser without approving it from another device."}
                                            </p>

                                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                                <TextSlabUI>
                                                    <p className="text-[11px] font-medium text-gray-500">
                                                        Previous safety code
                                                    </p>
                                                    <p className="mt-1 font-mono text-xs text-gray-900 [overflow-wrap:anywhere]">
                                                        {detail.previousSafetyCode ??
                                                            "Not previously recorded on this browser"}
                                                    </p>
                                                </TextSlabUI>

                                                <TextSlabUI>
                                                    <p className="text-[11px] font-medium text-gray-500">
                                                        New safety code
                                                    </p>
                                                    <p className="mt-1 font-mono text-xs text-gray-900 [overflow-wrap:anywhere]">
                                                        {detail.newSafetyCode}
                                                    </p>
                                                </TextSlabUI>
                                            </div>

                                            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                                                {detail.requiresReverify ? (
                                                    <>
                                                        {onAcceptAndVerifyAgain && (
                                                            <TextButtonUI
                                                                size="sm"
                                                                disabled={busy}
                                                                onClick={() =>
                                                                    onAccept(item.userId)
                                                                }
                                                            >
                                                                Accept only
                                                            </TextButtonUI>
                                                        )}
                                                        <PillButtonUI
                                                            tone="black"
                                                            size="sm"
                                                            loading={busy}
                                                            onClick={() =>
                                                                (onAcceptAndVerifyAgain ??
                                                                    onAccept)(
                                                                    item.userId,
                                                                )
                                                            }
                                                        >
                                                            Accept and verify again
                                                        </PillButtonUI>
                                                    </>
                                                ) : (
                                                    <PillButtonUI
                                                        tone="black"
                                                        size="sm"
                                                        loading={busy}
                                                        onClick={() =>
                                                            onAccept(item.userId)
                                                        }
                                                    >
                                                        Accept
                                                    </PillButtonUI>
                                                )}
                                            </div>
                                        </>
                                    )}
                                </div>
                            </GlassCardUI>
                        );
                    })
                )}
            </div>
        </Modal>
    );
}

"use client";

import { useEffect, useRef, useState } from "react";
import type { SafetyBlockEntry } from "@mike/contracts";
import { ShieldOff } from "lucide-react";
import { Modal } from "@/app/components/modals/Modal";
import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { EmptyState } from "@/app/components/ui/empty-state";
import { mapSafetyError } from "@/app/lib/chat/safetyActions";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";

export interface BlockedUsersModalProps {
    readonly open: boolean;
    readonly onClose: () => void;
    readonly blocks: readonly SafetyBlockEntry[];
    readonly loading?: boolean;
    readonly error?: string | null;
    readonly onRefresh?: () => Promise<void> | void;
    readonly onUnblock: (blockId: string) => Promise<void>;
}

export function BlockedUsersModal(props: BlockedUsersModalProps) {
    if (!props.open) return null;
    return <BlockedUsersModalContent {...props} />;
}

function BlockedUsersModalContent({
    open,
    onClose,
    blocks,
    loading = false,
    error = null,
    onRefresh,
    onUnblock,
}: BlockedUsersModalProps) {
    const [unblockingId, setUnblockingId] = useState<string | null>(null);
    const [unblockError, setUnblockError] = useState<string | null>(null);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    async function handleUnblock(blockId: string) {
        if (unblockingId !== null) return;
        setUnblockingId(blockId);
        setUnblockError(null);
        try {
            await onUnblock(blockId);
        } catch (err: unknown) {
            if (!mountedRef.current) return;
            setUnblockError(
                mapSafetyError(
                    err,
                    "Could not remove this block right now. Please try again.",
                ),
            );
        } finally {
            if (mountedRef.current) {
                setUnblockingId(null);
            }
        }
    }

    function handleClose() {
        if (unblockingId !== null) return;
        onClose();
    }

    const displayError = unblockError ?? error;

    return (
        <Modal
            open={open}
            onClose={handleClose}
            size="md"
            breadcrumbs={["Blocked users & servers"]}
            className="h-auto max-h-[min(680px,calc(100vh-2rem))]"
            headerAction={
                onRefresh ? (
                    <TextButtonUI
                        size="sm"
                        disabled={loading || unblockingId !== null}
                        onClick={() => void onRefresh()}
                    >
                        Refresh
                    </TextButtonUI>
                ) : undefined
            }
            cancelAction={{
                label: "Close",
                onClick: handleClose,
                disabled: unblockingId !== null,
            }}
        >
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pb-5 pt-1">
                <p className="text-xs text-gray-600">
                    Messages, embeds, and room invites from blocked users or
                    servers are hidden immediately.
                </p>

                {displayError && (
                    <div
                        role="alert"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-red-50 px-3.5 py-2.5 text-xs text-red-700 [overflow-wrap:anywhere]"
                    >
                        <span className="min-w-0 flex-1">{displayError}</span>
                        {onRefresh && (
                            <TextButtonUI
                                size="xs"
                                onClick={() => void onRefresh()}
                            >
                                Try again
                            </TextButtonUI>
                        )}
                    </div>
                )}

                {loading ? (
                    <div
                        role="status"
                        aria-label="Loading blocked users and servers"
                        className="space-y-3"
                    >
                        {[0, 1].map((idx) => (
                            <GlassCardUI key={idx}>
                                <div className="space-y-2 p-4">
                                    <SkeletonLine className="h-3 w-16" />
                                    <SkeletonLine className="h-4 w-3/4" />
                                </div>
                            </GlassCardUI>
                        ))}
                    </div>
                ) : blocks.length === 0 ? (
                    <div className="py-6">
                        <EmptyState
                            icon={<ShieldOff className="text-gray-400" />}
                            title="No blocked users or servers"
                            description="Anyone or any server you block from a room will appear here."
                        />
                    </div>
                ) : (
                    <ul className="space-y-3">
                        {blocks.map((entry) => {
                            const isBusy = unblockingId === entry.id;
                            return (
                                <li key={entry.id}>
                                    <GlassCardUI>
                                        <div className="flex flex-wrap items-center justify-between gap-3 p-4 text-xs">
                                            <div className="min-w-0 flex-1 space-y-0.5">
                                                <p className="text-[11px] font-medium text-gray-500">
                                                    {entry.blockKind === "user"
                                                        ? "User"
                                                        : "Server"}
                                                </p>
                                                <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                                    {entry.target}
                                                </p>
                                            </div>
                                            <PillButtonUI
                                                tone="white"
                                                size="xs"
                                                loading={isBusy}
                                                disabled={unblockingId !== null}
                                                onClick={() =>
                                                    void handleUnblock(entry.id)
                                                }
                                            >
                                                Unblock
                                            </PillButtonUI>
                                        </div>
                                    </GlassCardUI>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>
        </Modal>
    );
}

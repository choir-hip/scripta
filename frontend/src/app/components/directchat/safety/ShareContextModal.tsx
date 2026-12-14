"use client";

import { useEffect, useRef, useState } from "react";
import { Modal } from "@/app/components/modals/Modal";
import type { SendRefusal } from "@/app/lib/chat/client";
import { formatContextShareRoomNotice } from "@/app/lib/chat/safetyActions";
import { sendRefusalMessage } from "../messages";

export interface ShareContextTarget {
    readonly sender: string;
    readonly senderDisplayName: string | null;
    readonly body: string;
}

export interface ShareContextModalProps {
    readonly open: boolean;
    readonly target: ShareContextTarget | null;
    readonly blockedReason?: string | null;
    readonly onClose: () => void;
    readonly onCopyText?: (text: string) => Promise<void>;
    readonly onSendRoomNotice: (
        notice: string,
    ) => { readonly ok: true; readonly key: string } | { readonly ok: false; readonly code: SendRefusal };
}

async function defaultCopyText(text: string): Promise<void> {
    if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard unavailable");
    }
    await navigator.clipboard.writeText(text);
}

export function ShareContextModal(props: ShareContextModalProps) {
    if (!props.open || !props.target) return null;
    return <ShareContextModalContent {...props} target={props.target} />;
}

function ShareContextModalContent({
    open,
    target,
    blockedReason = null,
    onClose,
    onCopyText = defaultCopyText,
    onSendRoomNotice,
}: Omit<ShareContextModalProps, "target"> & { readonly target: ShareContextTarget }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const mountedRef = useRef(true);
    const busyRef = useRef(false);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    function handleClose() {
        if (busyRef.current) return;
        onClose();
    }

    async function handleConfirm() {
        if (busyRef.current) return;
        if (blockedReason) {
            setError(blockedReason);
            return;
        }
        busyRef.current = true;
        setBusy(true);
        setError(null);
        try {
            await onCopyText(target.body);
            if (!mountedRef.current) return;
            const sendRes = onSendRoomNotice(
                formatContextShareRoomNotice("message"),
            );
            if (!sendRes.ok) {
                setError(sendRefusalMessage(sendRes.code));
                return;
            }
            onClose();
        } catch {
            if (!mountedRef.current) return;
            setError(
                "Could not copy this message to your clipboard. No room notice was posted.",
            );
        } finally {
            busyRef.current = false;
            if (mountedRef.current) {
                setBusy(false);
            }
        }
    }

    const senderLabel = target.senderDisplayName
        ? `${target.senderDisplayName} (${target.sender})`
        : target.sender;

    return (
        <Modal
            open={open}
            onClose={handleClose}
            size="md"
            breadcrumbs={["Share to private assistant"]}
            className="h-auto max-h-[min(640px,calc(100vh-2rem))]"
            cancelAction={{
                label: "Cancel",
                onClick: handleClose,
                disabled: busy,
            }}
            primaryAction={{
                label: busy ? "Sharing…" : "Copy & post room notice",
                onClick: () => void handleConfirm(),
                disabled: busy || Boolean(blockedReason),
            }}
        >
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pb-5 pt-1">
                <p className="text-sm text-gray-700">
                    Copying room text into your private assistant will also post
                    a visible notice in this room so other members know context
                    was shared.
                </p>

                <div className="space-y-1.5 rounded-xl bg-gray-100/70 p-3.5 text-xs">
                    <p className="font-medium text-gray-600 [overflow-wrap:anywhere]">
                        From {senderLabel}
                    </p>
                    <p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-sm text-gray-900 [overflow-wrap:anywhere]">
                        {target.body}
                    </p>
                </div>

                {blockedReason && (
                    <div
                        role="alert"
                        className="rounded-xl bg-red-50 px-3.5 py-2.5 text-xs text-red-700 [overflow-wrap:anywhere]"
                    >
                        {blockedReason}
                    </div>
                )}

                {error && error !== blockedReason && (
                    <div
                        role="alert"
                        className="rounded-xl bg-red-50 px-3.5 py-2.5 text-xs text-red-700 [overflow-wrap:anywhere]"
                    >
                        {error}
                    </div>
                )}
            </div>
        </Modal>
    );
}

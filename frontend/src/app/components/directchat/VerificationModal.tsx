"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Info, Loader2, ShieldCheck } from "lucide-react";
import type { VerificationUiPhase, VerificationView } from "@/app/lib/chat/trustActions";
import { Modal } from "@/app/components/modals/Modal";
import { LIQUID_GLASS_FLAT_CLASS } from "@/app/components/ui/liquid-surface";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";

export interface VerificationModalProps {
    open: boolean;
    onClose: () => void;
    view: VerificationView;
    otherDisplayName?: string | null;
    busy?: boolean;
    error?: string | null;
    verificationMayNeedRestart?: boolean;
    onAcceptRequest?: (flowId: string) => void | Promise<unknown>;
    onDeclineRequest?: (flowId: string) => void | Promise<unknown>;
    onStartComparison?: (flowId: string) => void | Promise<unknown>;
    onAcceptComparison?: (flowId: string) => void | Promise<unknown>;
    onConfirmMatch?: (flowId: string) => void | Promise<unknown>;
    onRejectMismatch?: (flowId: string) => void | Promise<unknown>;
    onCancel?: (flowId: string) => void | Promise<unknown>;
    onRestart?: () => void | Promise<unknown>;
}

/**
 * Emoji verification dialog (S5 D.4 / H2: emoji comparison only, never QR).
 * Works for approving this browser (own device) and verifying another member.
 */
export function VerificationModal(props: VerificationModalProps) {
    if (!props.open) return null;
    return <VerificationModalContent {...props} />;
}

function VerificationModalContent({
    open,
    onClose,
    view,
    otherDisplayName = null,
    busy = false,
    error = null,
    verificationMayNeedRestart = false,
    onAcceptRequest,
    onDeclineRequest,
    onStartComparison,
    onAcceptComparison,
    onConfirmMatch,
    onRejectMismatch,
    onCancel,
    onRestart,
}: VerificationModalProps) {
    const [localBusy, setLocalBusy] = useState(false);
    const [localError, setLocalError] = useState<{
        flowId: string | null;
        phase: VerificationUiPhase;
        message: string;
    } | null>(null);
    const actionInFlightRef = useRef(false);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const isBusy = busy || localBusy;
    const scopedLocalError =
        localError &&
        localError.flowId === view.flowId &&
        localError.phase === view.phase
            ? localError.message
            : null;
    const displayedError = error ?? scopedLocalError;

    const runAction = (callback: () => void | Promise<unknown>) => {
        if (
            !mountedRef.current ||
            busy ||
            localBusy ||
            actionInFlightRef.current
        ) {
            return;
        }
        actionInFlightRef.current = true;
        setLocalError(null);
        const targetFlowId = view.flowId;
        const targetPhase = view.phase;

        try {
            const result = callback();
            if (
                result !== null &&
                typeof result === "object" &&
                "then" in result &&
                typeof result.then === "function"
            ) {
                setLocalBusy(true);
                Promise.resolve(result).then(
                    () => {
                        actionInFlightRef.current = false;
                        if (mountedRef.current) {
                            setLocalBusy(false);
                        }
                    },
                    () => {
                        actionInFlightRef.current = false;
                        if (mountedRef.current) {
                            setLocalBusy(false);
                            setLocalError({
                                flowId: targetFlowId,
                                phase: targetPhase,
                                message:
                                    "Couldn't complete that verification step. Try again.",
                            });
                        }
                    },
                );
            } else {
                queueMicrotask(() => {
                    actionInFlightRef.current = false;
                });
            }
        } catch {
            actionInFlightRef.current = false;
            if (mountedRef.current) {
                setLocalBusy(false);
                setLocalError({
                    flowId: targetFlowId,
                    phase: targetPhase,
                    message:
                        "Couldn't complete that verification step. Try again.",
                });
            }
        }
    };

    const title = view.ownDevice ? "Verify device" : "Verify contact";
    const flowId = view.flowId;
    const isActiveFlow =
        view.phase === "requested" ||
        view.phase === "incoming" ||
        view.phase === "ready" ||
        view.phase === "showing-emojis" ||
        view.phase === "waiting-confirm";

    return (
        <Modal
            open={open}
            onClose={onClose}
            size="md"
            breadcrumbs={[title]}
            className="h-auto max-h-[min(640px,calc(100vh-2rem))]"
            cancelAction={
                view.phase === "done" || view.phase === "cancelled" || view.phase === "idle"
                    ? undefined
                    : {
                          label: "Close",
                          onClick: onClose,
                      }
            }
        >
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pb-5 pt-1">
                {view.otherUserId && (
                    <div className="flex items-start gap-2.5">
                        <ShieldCheck
                            aria-hidden="true"
                            className="mt-0.5 h-4 w-4 shrink-0 text-gray-600"
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                            {view.ownDevice ? (
                                <p className="text-sm font-medium text-gray-900">
                                    Your chat account
                                </p>
                            ) : (
                                <>
                                    {otherDisplayName && (
                                        <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                            {otherDisplayName}
                                        </p>
                                    )}
                                    <p className="text-xs text-gray-700 [overflow-wrap:anywhere]">
                                        {view.otherUserId}
                                    </p>
                                </>
                            )}
                            {view.otherDeviceId && (
                                <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">
                                    Device: {view.otherDeviceId}
                                </p>
                            )}
                        </div>
                    </div>
                )}

                {verificationMayNeedRestart && isActiveFlow && (
                    <div
                        role="status"
                        className={`flex items-start gap-2 rounded-xl px-3 py-2 text-xs text-gray-700 ${LIQUID_GLASS_FLAT_CLASS}`}
                    >
                        <Info
                            aria-hidden="true"
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-500"
                        />
                        <span>If a verification was in progress, start it again.</span>
                    </div>
                )}

                {displayedError && (
                    <div
                        role="alert"
                        className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700"
                    >
                        {displayedError}
                    </div>
                )}

                {view.phase === "idle" && (
                    <div className="space-y-4">
                        <p className="text-sm text-gray-600">
                            No verification is in progress right now.
                        </p>
                        <div className="flex justify-end">
                            <PillButtonUI tone="black" size="sm" onClick={onClose}>
                                Close
                            </PillButtonUI>
                        </div>
                    </div>
                )}

                {view.phase === "requested" && (
                    <div className="space-y-4">
                        <div className="flex items-center gap-2 text-sm text-gray-700">
                            <Loader2
                                aria-hidden="true"
                                className="h-4 w-4 shrink-0 animate-spin text-gray-500"
                            />
                            <span>Waiting for the other device to accept…</span>
                        </div>
                        {flowId && onCancel && (
                            <div className="flex justify-end">
                                <TextButtonUI
                                    size="sm"
                                    disabled={isBusy}
                                    onClick={() => runAction(() => onCancel(flowId))}
                                >
                                    Cancel verification
                                </TextButtonUI>
                            </div>
                        )}
                    </div>
                )}

                {view.phase === "incoming" && flowId && (
                    <div className="space-y-4">
                        <p className="text-sm text-gray-700">
                            {view.ownDevice
                                ? "Another browser or device on your account is asking to be verified."
                                : "This person is asking to verify devices with you."}
                        </p>
                        <div className="flex flex-wrap items-center justify-end gap-2">
                            {onDeclineRequest && (
                                <TextButtonUI
                                    size="sm"
                                    disabled={isBusy}
                                    onClick={() => runAction(() => onDeclineRequest(flowId))}
                                >
                                    Decline
                                </TextButtonUI>
                            )}
                            {onAcceptRequest && (
                                <PillButtonUI
                                    tone="black"
                                    size="sm"
                                    loading={isBusy}
                                    onClick={() => runAction(() => onAcceptRequest(flowId))}
                                >
                                    Accept
                                </PillButtonUI>
                            )}
                        </div>
                    </div>
                )}

                {view.phase === "ready" && flowId && (
                    <div className="space-y-4">
                        {view.sasIncoming ? (
                            <>
                                <p className="text-sm text-gray-700">
                                    The other device started the emoji comparison.
                                </p>
                                <div className="flex flex-wrap items-center justify-end gap-2">
                                    {onCancel && (
                                        <TextButtonUI
                                            size="sm"
                                            disabled={isBusy}
                                            onClick={() => runAction(() => onCancel(flowId))}
                                        >
                                            Cancel
                                        </TextButtonUI>
                                    )}
                                    {onAcceptComparison && (
                                        <PillButtonUI
                                            tone="black"
                                            size="sm"
                                            loading={isBusy}
                                            onClick={() => runAction(() => onAcceptComparison(flowId))}
                                        >
                                            Show emoji
                                        </PillButtonUI>
                                    )}
                                </div>
                            </>
                        ) : view.sasPending ? (
                            <>
                                <div className="flex items-center gap-2 text-sm text-gray-700">
                                    <Loader2
                                        aria-hidden="true"
                                        className="h-4 w-4 shrink-0 animate-spin text-gray-500"
                                    />
                                    <span>Preparing emoji comparison…</span>
                                </div>
                                {onCancel && (
                                    <div className="flex justify-end">
                                        <TextButtonUI
                                            size="sm"
                                            disabled={isBusy}
                                            onClick={() => runAction(() => onCancel(flowId))}
                                        >
                                            Cancel
                                        </TextButtonUI>
                                    </div>
                                )}
                            </>
                        ) : view.weStarted ? (
                            <>
                                <p className="text-sm text-gray-700">
                                    Both devices are ready. Start emoji comparison to check that seven emoji match in order.
                                </p>
                                <div className="flex flex-wrap items-center justify-end gap-2">
                                    {onCancel && (
                                        <TextButtonUI
                                            size="sm"
                                            disabled={isBusy}
                                            onClick={() => runAction(() => onCancel(flowId))}
                                        >
                                            Cancel
                                        </TextButtonUI>
                                    )}
                                    {onStartComparison && (
                                        <PillButtonUI
                                            tone="black"
                                            size="sm"
                                            loading={isBusy}
                                            onClick={() => runAction(() => onStartComparison(flowId))}
                                        >
                                            Compare emoji
                                        </PillButtonUI>
                                    )}
                                </div>
                            </>
                        ) : (
                            <>
                                <div className="flex items-center gap-2 text-sm text-gray-700">
                                    <Loader2
                                        aria-hidden="true"
                                        className="h-4 w-4 shrink-0 animate-spin text-gray-500"
                                    />
                                    <span>Waiting for the other device to start the emoji comparison…</span>
                                </div>
                                {onCancel && (
                                    <div className="flex justify-end">
                                        <TextButtonUI
                                            size="sm"
                                            disabled={isBusy}
                                            onClick={() => runAction(() => onCancel(flowId))}
                                        >
                                            Cancel
                                        </TextButtonUI>
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                )}

                {(view.phase === "showing-emojis" || view.phase === "waiting-confirm") && flowId && (
                    <div className="space-y-4">
                        <p className="text-sm text-gray-700">
                            Compare these seven emoji on both devices. Confirm only if every emoji and name matches in order.
                        </p>

                        <ul
                            aria-label="Verification emoji"
                            className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                        >
                            {view.emoji.map((item, idx) => (
                                <li key={`${idx}-${item.description}`}>
                                    <GlassCardUI>
                                        <div className="flex flex-col items-center gap-1 p-3 text-center">
                                            <span
                                                aria-hidden="true"
                                                className="text-2xl leading-none"
                                            >
                                                {item.symbol}
                                            </span>
                                            <span className="text-xs font-medium text-gray-800">
                                                {item.description}
                                            </span>
                                        </div>
                                    </GlassCardUI>
                                </li>
                            ))}
                        </ul>

                        {view.phase === "waiting-confirm" ? (
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2 text-xs text-gray-600">
                                    <Loader2
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5 shrink-0 animate-spin text-gray-500"
                                    />
                                    <span>Waiting for the other device to confirm…</span>
                                </div>
                                {onCancel && (
                                    <TextButtonUI
                                        size="sm"
                                        disabled={isBusy}
                                        onClick={() => runAction(() => onCancel(flowId))}
                                    >
                                        Cancel
                                    </TextButtonUI>
                                )}
                            </div>
                        ) : (
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                {onCancel ? (
                                    <TextButtonUI
                                        size="sm"
                                        disabled={isBusy}
                                        onClick={() => runAction(() => onCancel(flowId))}
                                    >
                                        Cancel
                                    </TextButtonUI>
                                ) : (
                                    <span />
                                )}
                                <div className="flex flex-wrap items-center gap-2">
                                    {onRejectMismatch && (
                                        <PillButtonUI
                                            tone="white"
                                            size="sm"
                                            disabled={isBusy}
                                            onClick={() => runAction(() => onRejectMismatch(flowId))}
                                        >
                                            They don&apos;t match
                                        </PillButtonUI>
                                    )}
                                    {onConfirmMatch && (
                                        <PillButtonUI
                                            tone="black"
                                            size="sm"
                                            loading={isBusy}
                                            onClick={() => runAction(() => onConfirmMatch(flowId))}
                                        >
                                            They match
                                        </PillButtonUI>
                                    )}
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {view.phase === "done" && (
                    <div className="space-y-4">
                        <div className="flex items-start gap-2.5 text-sm text-gray-900">
                            <CheckCircle2
                                aria-hidden="true"
                                className="mt-0.5 h-4 w-4 shrink-0 text-gray-700"
                            />
                            <div className="min-w-0 flex-1 space-y-1">
                                <p className="font-medium">Verification complete</p>
                                <p className="text-xs text-gray-600">
                                    {view.ownDevice
                                        ? "This device is now verified with your account."
                                        : "New messages from this person will show as verified. Earlier messages keep their original status."}
                                </p>
                            </div>
                        </div>
                        <div className="flex justify-end">
                            <PillButtonUI tone="black" size="sm" onClick={onClose}>
                                Done
                            </PillButtonUI>
                        </div>
                    </div>
                )}

                {view.phase === "cancelled" && (
                    <div className="space-y-4">
                        <div className="flex items-start gap-2.5 text-sm text-gray-900">
                            <AlertTriangle
                                aria-hidden="true"
                                className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                            />
                            <div className="min-w-0 flex-1 space-y-1">
                                <p className="font-medium">Verification cancelled</p>
                                <p className="text-xs text-gray-600">
                                    {view.cancelMessage ?? "Verification was cancelled."}
                                </p>
                            </div>
                        </div>
                        <div className="flex flex-wrap items-center justify-end gap-2">
                            <TextButtonUI size="sm" onClick={onClose}>
                                Close
                            </TextButtonUI>
                            {onRestart && (
                                <PillButtonUI
                                    tone="black"
                                    size="sm"
                                    disabled={isBusy}
                                    onClick={() => runAction(() => onRestart())}
                                >
                                    Start again
                                </PillButtonUI>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </Modal>
    );
}

"use client";

import { useEffect, useRef, useState } from "react";
import {
    AlertTriangle,
    CheckCircle2,
    Laptop,
    Monitor,
    ShieldAlert,
} from "lucide-react";
import type {
    DeviceActionFailureReason,
    ManagedDevice,
} from "@/app/lib/chat/trustActions";
import { Modal } from "@/app/components/modals/Modal";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { EmptyState } from "@/app/components/ui/empty-state";
import { LIQUID_GLASS_FLAT_CLASS } from "@/app/components/ui/liquid-surface";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { ChatHelpNotice } from "./ChatHelpNotice";

export interface DevicesModalProps {
    open: boolean;
    onClose: () => void;
    loading?: boolean;
    thisDevice: ManagedDevice | null;
    otherDevices: readonly ManagedDevice[];
    error?: string | null;
    errorReason?: DeviceActionFailureReason | null;
    prekeyAttention?: boolean;
    removingDeviceId?: string | null;
    removingAll?: boolean;
    onRefresh?: () => void;
    onRemoveDevice?: (deviceId: string) => void | Promise<unknown>;
    onRemoveAllDevices?: () => void | Promise<unknown>;
    onVerifyDevice?: (deviceId: string) => void;
    onSignInAgain?: () => void;
}

function formatDeviceLastSeen(ts: number | null): string {
    if (ts === null || !Number.isFinite(ts)) return "Last active time unavailable";
    return `Last active ${new Date(ts).toLocaleString()}`;
}

function DeviceVerificationStatus({ device }: { device: ManagedDevice }) {
    if (device.verified === null) return null;
    if (device.verified) {
        return (
            <span className="flex items-center gap-1 text-xs text-gray-600">
                <CheckCircle2
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-gray-600"
                />
                <span>Verified</span>
            </span>
        );
    }
    return (
        <span className="flex items-center gap-1 text-xs text-amber-800">
            <ShieldAlert
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0 text-amber-700"
            />
            <span>Not verified</span>
        </span>
    );
}

/**
 * Chat devices management dialog (§C.6, §D.3, §C.1, §E.5).
 * Lists "This device" and "Other devices", supports device removal behind
 * `ConfirmPopup` + fresh-sign-in / cooling-off prompts, shows prekey health
 * attention, browser threat-model help, and licence links.
 * Never offers an identity reset or QR login.
 */
export function DevicesModal(props: DevicesModalProps) {
    if (!props.open) return null;
    return <DevicesModalContent {...props} />;
}

function DevicesModalContent({
    open,
    onClose,
    loading = false,
    thisDevice,
    otherDevices,
    error = null,
    errorReason = null,
    prekeyAttention = false,
    removingDeviceId = null,
    removingAll = false,
    onRefresh,
    onRemoveDevice,
    onRemoveAllDevices,
    onVerifyDevice,
    onSignInAgain,
}: DevicesModalProps) {
    const [pendingRemove, setPendingRemove] = useState<ManagedDevice | null>(
        null,
    );
    const [confirmAllOpen, setConfirmAllOpen] = useState(false);
    const [localRemovingDeviceId, setLocalRemovingDeviceId] = useState<
        string | null
    >(null);
    const [localRemovingAll, setLocalRemovingAll] = useState(false);
    const [localError, setLocalError] = useState<string | null>(null);
    const actionInFlightRef = useRef(false);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const effectiveRemovingDeviceId =
        removingDeviceId ?? localRemovingDeviceId;
    const effectiveRemovingAll = removingAll || localRemovingAll;
    const isMutating =
        effectiveRemovingDeviceId !== null || effectiveRemovingAll;
    const displayedError = error ?? localError;

    const handleClose = () => {
        setPendingRemove(null);
        setConfirmAllOpen(false);
        onClose();
    };

    const runRemoveAction = (
        kind: { type: "single"; deviceId: string } | { type: "all" },
    ) => {
        if (!mountedRef.current || isMutating || actionInFlightRef.current) {
            return;
        }
        const cb =
            kind.type === "single"
                ? () => onRemoveDevice?.(kind.deviceId)
                : () => onRemoveAllDevices?.();
        const fallbackError =
            kind.type === "single"
                ? "Couldn't remove that device. Try again."
                : "Couldn't sign out of chat everywhere. Try again.";

        actionInFlightRef.current = true;
        setLocalError(null);

        try {
            const result = cb();
            if (
                result !== null &&
                typeof result === "object" &&
                "then" in result &&
                typeof result.then === "function"
            ) {
                if (kind.type === "single") {
                    setLocalRemovingDeviceId(kind.deviceId);
                } else {
                    setLocalRemovingAll(true);
                }
                Promise.resolve(result).then(
                    () => {
                        actionInFlightRef.current = false;
                        if (mountedRef.current) {
                            setLocalRemovingDeviceId(null);
                            setLocalRemovingAll(false);
                        }
                    },
                    () => {
                        actionInFlightRef.current = false;
                        if (mountedRef.current) {
                            setLocalRemovingDeviceId(null);
                            setLocalRemovingAll(false);
                            setLocalError(fallbackError);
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
                setLocalRemovingDeviceId(null);
                setLocalRemovingAll(false);
                setLocalError(fallbackError);
            }
        }
    };

    return (
        <>
            <Modal
                open={open}
                onClose={handleClose}
                size="lg"
                breadcrumbs={["Chat devices"]}
                className="h-auto max-h-[min(720px,calc(100vh-2rem))]"
                headerAction={
                    onRefresh ? (
                        <TextButtonUI
                            size="sm"
                            disabled={loading || isMutating}
                            onClick={() => {
                                setLocalError(null);
                                onRefresh();
                            }}
                        >
                            Refresh
                        </TextButtonUI>
                    ) : undefined
                }
                cancelAction={{ label: "Close", onClick: handleClose }}
            >
                <div className="min-h-0 flex-1 space-y-5 overflow-y-auto pb-5 pt-1">
                    {prekeyAttention && (
                        <div
                            role="status"
                            className={`flex items-start gap-2 rounded-xl px-3 py-2 text-xs text-amber-800 ${LIQUID_GLASS_FLAT_CLASS}`}
                        >
                            <AlertTriangle
                                aria-hidden="true"
                                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                            />
                            <span>
                                This device&apos;s encryption keys need attention.
                            </span>
                        </div>
                    )}

                    {errorReason === "needs-fresh-sign-in" ? (
                        <div
                            role="alert"
                            className={`flex flex-wrap items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-xs text-amber-900 ${LIQUID_GLASS_FLAT_CLASS}`}
                        >
                            <div className="min-w-0 flex-1 space-y-0.5">
                                <p className="font-medium">
                                    Sign in again to continue
                                </p>
                                <p className="text-gray-700">
                                    Removing chat devices requires a sign-in
                                    within the last five minutes.
                                </p>
                            </div>
                            {onSignInAgain && (
                                <PillButtonUI
                                    tone="black"
                                    size="sm"
                                    onClick={onSignInAgain}
                                >
                                    Sign in again
                                </PillButtonUI>
                            )}
                        </div>
                    ) : (
                        displayedError && (
                            <div
                                role="alert"
                                className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700"
                            >
                                {displayedError}
                            </div>
                        )
                    )}

                    {/* This device */}
                    {(loading || thisDevice) && (
                        <section aria-label="This device" className="space-y-2">
                            <h2 className="text-xs font-semibold text-gray-500">
                                This device
                            </h2>
                            {loading ? (
                                <GlassCardUI>
                                    <div
                                        role="status"
                                        aria-label="Loading this device"
                                        className="space-y-2 p-3.5"
                                    >
                                        <SkeletonLine className="h-3.5 w-40" />
                                        <SkeletonLine className="h-3 w-28" />
                                    </div>
                                </GlassCardUI>
                            ) : (
                                thisDevice && (
                                    <GlassCardUI>
                                        <div className="flex flex-wrap items-start justify-between gap-3 p-3.5">
                                            <div className="flex min-w-0 flex-1 items-start gap-2.5">
                                                <Monitor
                                                    aria-hidden="true"
                                                    className="mt-0.5 h-4 w-4 shrink-0 text-gray-600"
                                                />
                                                <div className="min-w-0 flex-1 space-y-0.5">
                                                    <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                                        {thisDevice.displayName ??
                                                            "Web browser"}
                                                    </p>
                                                    <p className="font-mono text-xs text-gray-600 [overflow-wrap:anywhere]">
                                                        {thisDevice.deviceId}
                                                    </p>
                                                    <p className="text-xs text-gray-500">
                                                        {formatDeviceLastSeen(
                                                            thisDevice.lastSeenTs,
                                                        )}
                                                    </p>
                                                </div>
                                            </div>
                                            <DeviceVerificationStatus
                                                device={thisDevice}
                                            />
                                        </div>
                                    </GlassCardUI>
                                )
                            )}
                        </section>
                    )}

                    {/* Other devices */}
                    <section aria-label="Other devices" className="space-y-2">
                        <h2 className="text-xs font-semibold text-gray-500">
                            Other devices
                        </h2>
                        {loading ? (
                            <div
                                role="status"
                                aria-label="Loading devices"
                                className="space-y-2"
                            >
                                {[1, 2].map((n) => (
                                    <GlassCardUI key={n}>
                                        <div className="space-y-2 p-3.5">
                                            <SkeletonLine className="h-3.5 w-44" />
                                            <SkeletonLine className="h-3 w-32" />
                                        </div>
                                    </GlassCardUI>
                                ))}
                            </div>
                        ) : otherDevices.length === 0 ? (
                            <div className="py-4">
                                <EmptyState
                                    icon={<Laptop className="text-gray-400" />}
                                    title="No other devices"
                                    description="No other browsers or devices are signed in to your chat account."
                                />
                            </div>
                        ) : (
                            <ul className="space-y-2">
                                {otherDevices.map((device) => {
                                    const isRemoving =
                                        effectiveRemovingDeviceId ===
                                        device.deviceId;
                                    return (
                                        <li key={device.deviceId}>
                                            <GlassCardUI>
                                                <div className="flex flex-wrap items-start justify-between gap-3 p-3.5">
                                                    <div className="min-w-0 flex-1 space-y-0.5">
                                                        <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                                            {device.displayName ??
                                                                "Unnamed device"}
                                                        </p>
                                                        <p className="font-mono text-xs text-gray-600 [overflow-wrap:anywhere]">
                                                            {device.deviceId}
                                                        </p>
                                                        <p className="text-xs text-gray-500">
                                                            {formatDeviceLastSeen(
                                                                device.lastSeenTs,
                                                            )}
                                                        </p>
                                                        <DeviceVerificationStatus
                                                            device={device}
                                                        />
                                                    </div>

                                                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                                                        {onVerifyDevice &&
                                                            device.verified ===
                                                                false && (
                                                                <TextButtonUI
                                                                    size="sm"
                                                                    disabled={
                                                                        isMutating
                                                                    }
                                                                    onClick={() =>
                                                                        onVerifyDevice(
                                                                            device.deviceId,
                                                                        )
                                                                    }
                                                                >
                                                                    Verify
                                                                </TextButtonUI>
                                                            )}
                                                        {onRemoveDevice &&
                                                            !device.isThisDevice && (
                                                                <TextButtonUI
                                                                    size="sm"
                                                                    loading={
                                                                        isRemoving
                                                                    }
                                                                    disabled={
                                                                        isMutating
                                                                    }
                                                                    className="text-red-700 hover:text-red-800"
                                                                    onClick={() =>
                                                                        setPendingRemove(
                                                                            device,
                                                                        )
                                                                    }
                                                                >
                                                                    Remove
                                                                </TextButtonUI>
                                                            )}
                                                    </div>
                                                </div>
                                            </GlassCardUI>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </section>

                    {/* No-recovery warning and sign-out-everywhere */}
                    <section className="space-y-3 border-t border-gray-200 pt-4">
                        <p className="text-xs text-gray-600">
                            Removing a device is permanent. If you no longer have
                            any approved device, your chat and past messages
                            can&apos;t be recovered on this account.
                        </p>
                        {onRemoveAllDevices && (
                            <div>
                                <PillButtonUI
                                    tone="danger"
                                    size="sm"
                                    loading={effectiveRemovingAll}
                                    disabled={loading || isMutating}
                                    onClick={() => setConfirmAllOpen(true)}
                                >
                                    Sign out of chat everywhere
                                </PillButtonUI>
                            </div>
                        )}
                    </section>

                    <ChatHelpNotice />
                </div>
            </Modal>

            <ConfirmPopup
                open={open && pendingRemove !== null}
                title="Remove this device?"
                message={
                    pendingRemove ? (
                        <span className="[overflow-wrap:anywhere]">
                            {pendingRemove.displayName ??
                                pendingRemove.deviceId}{" "}
                            will be signed out of chat. Any messages only that
                            device could read will be lost.
                        </span>
                    ) : undefined
                }
                confirmLabel="Remove"
                confirmVariant="danger"
                onConfirm={() => {
                    if (!pendingRemove || pendingRemove.isThisDevice) {
                        setPendingRemove(null);
                        return;
                    }
                    const id = pendingRemove.deviceId;
                    setPendingRemove(null);
                    runRemoveAction({ type: "single", deviceId: id });
                }}
                onCancel={() => setPendingRemove(null)}
            />

            <ConfirmPopup
                open={open && confirmAllOpen}
                title="Sign out of chat everywhere?"
                message="Every chat device on this account will be removed, including this browser. Messages only those devices could read will be lost."
                confirmLabel="Sign out everywhere"
                confirmVariant="danger"
                onConfirm={() => {
                    setConfirmAllOpen(false);
                    runRemoveAction({ type: "all" });
                }}
                onCancel={() => setConfirmAllOpen(false)}
            />
        </>
    );
}

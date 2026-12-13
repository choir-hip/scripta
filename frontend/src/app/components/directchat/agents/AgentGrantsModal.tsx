"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Bot } from "lucide-react";
import { Modal } from "@/app/components/modals/Modal";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import {
    SkeletonLine,
    TABLE_CHECKBOX_CLASS,
} from "@/app/components/shared/TablePrimitive";
import { EmptyState } from "@/app/components/ui/empty-state";
import {
    formatThreadAddress,
    mapBackendGrantError,
} from "@/app/lib/chat/agentActions";
import type {
    AgentThreadGrant,
    ListAgentThreadGrantsParams,
} from "@/app/lib/mikeApi";
import { cn } from "@/app/lib/utils";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import {
    formatAllowedKinds,
    formatGrantExpiryDate,
    formatGrantLimitsText,
    formatGrantStateText,
} from "./agentLabels";

export interface AgentGrantsModalProps {
    readonly open: boolean;
    readonly onClose: () => void;
    readonly listGrants: (
        params?: ListAgentThreadGrantsParams,
        signal?: AbortSignal,
    ) => Promise<AgentThreadGrant[]>;
    readonly revokeGrant?: (
        grantId: string,
        signal?: AbortSignal,
    ) => Promise<AgentThreadGrant>;
    readonly onRevoked?: (grant: AgentThreadGrant) => void;
}

const CHECKBOX_CLASS = cn(
    TABLE_CHECKBOX_CLASS,
    "mr-2 h-3.5 w-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2",
);

export function AgentGrantsModal(props: AgentGrantsModalProps) {
    if (!props.open) return null;
    return <AgentGrantsModalContent {...props} />;
}

function AgentGrantsModalContent({
    open,
    onClose,
    listGrants,
    revokeGrant,
    onRevoked,
}: AgentGrantsModalProps) {
    const includeRevokedId = useId();
    const [includeRevoked, setIncludeRevoked] = useState(false);
    const [grants, setGrants] = useState<AgentThreadGrant[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [pendingRevoke, setPendingRevoke] = useState<AgentThreadGrant | null>(
        null,
    );
    const [revoking, setRevoking] = useState(false);
    const [revokeError, setRevokeError] = useState<string | null>(null);

    const mountedRef = useRef(true);
    const fetchEpochRef = useRef(0);
    const abortRef = useRef<AbortController | null>(null);
    const listGrantsRef = useRef(listGrants);

    useEffect(() => {
        listGrantsRef.current = listGrants;
    }, [listGrants]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            abortRef.current?.abort();
        };
    }, []);

    const loadGrants = useCallback(async (withRevoked: boolean) => {
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        const epoch = ++fetchEpochRef.current;

        setLoading(true);
        setError(null);
        try {
            const rows = await listGrantsRef.current(
                withRevoked ? { includeRevoked: true } : undefined,
                controller.signal,
            );
            if (
                !mountedRef.current ||
                controller.signal.aborted ||
                fetchEpochRef.current !== epoch
            ) {
                return;
            }
            setGrants(rows);
            setLoading(false);
        } catch (err: unknown) {
            if (
                !mountedRef.current ||
                controller.signal.aborted ||
                fetchEpochRef.current !== epoch
            ) {
                return;
            }
            setError(mapBackendGrantError(err).message);
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void loadGrants(includeRevoked);
    }, [includeRevoked, loadGrants]);

    async function handleConfirmRevoke() {
        if (!pendingRevoke || !revokeGrant || revoking) return;
        const target = pendingRevoke;
        setRevoking(true);
        setRevokeError(null);
        try {
            const updated = await revokeGrant(target.id);
            if (!mountedRef.current) return;
            setPendingRevoke(null);
            setGrants((prev) =>
                includeRevoked
                    ? prev.map((g) => (g.id === updated.id ? updated : g))
                    : prev.filter((g) => g.id !== updated.id),
            );
            onRevoked?.(updated);
        } catch (err: unknown) {
            if (!mountedRef.current) return;
            setRevokeError(mapBackendGrantError(err).message);
        } finally {
            if (mountedRef.current) {
                setRevoking(false);
            }
        }
    }

    function handleClose() {
        if (revoking) return;
        abortRef.current?.abort();
        setPendingRevoke(null);
        setRevokeError(null);
        onClose();
    }

    return (
        <>
            <Modal
                open={open}
                onClose={handleClose}
                size="lg"
                breadcrumbs={["Agent grants"]}
                className="h-auto max-h-[min(720px,calc(100vh-2rem))]"
                headerAction={
                    <TextButtonUI
                        size="sm"
                        disabled={loading || revoking}
                        onClick={() => void loadGrants(includeRevoked)}
                    >
                        Refresh
                    </TextButtonUI>
                }
                cancelAction={{ label: "Close", onClick: handleClose }}
            >
                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pb-5 pt-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs text-gray-600">
                            Write-only artifact delivery access granted to your
                            agents.
                        </p>
                        <label
                            htmlFor={includeRevokedId}
                            className="flex cursor-pointer items-center text-xs text-gray-700"
                        >
                            <input
                                id={includeRevokedId}
                                type="checkbox"
                                checked={includeRevoked}
                                disabled={revoking}
                                onChange={(e) =>
                                    setIncludeRevoked(e.target.checked)
                                }
                                className={CHECKBOX_CLASS}
                            />
                            <span>Show revoked</span>
                        </label>
                    </div>

                    {error && (
                        <div
                            role="alert"
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-red-50 px-3.5 py-2.5 text-xs text-red-700 [overflow-wrap:anywhere]"
                        >
                            <span className="min-w-0 flex-1">{error}</span>
                            <TextButtonUI
                                size="xs"
                                onClick={() => void loadGrants(includeRevoked)}
                            >
                                Try again
                            </TextButtonUI>
                        </div>
                    )}

                    {loading ? (
                        <div
                            role="status"
                            aria-label="Loading agent grants"
                            className="space-y-3"
                        >
                            {[0, 1].map((idx) => (
                                <GlassCardUI key={idx}>
                                    <div className="space-y-2 p-4">
                                        <div className="flex items-center justify-between gap-2">
                                            <SkeletonLine className="h-4 w-40" />
                                            <SkeletonLine className="h-3 w-16" />
                                        </div>
                                        <SkeletonLine className="h-3 w-3/4" />
                                        <SkeletonLine className="h-3 w-1/2" />
                                    </div>
                                </GlassCardUI>
                            ))}
                        </div>
                    ) : grants.length === 0 ? (
                        <div className="py-6">
                            <EmptyState
                                icon={<Bot className="text-gray-400" />}
                                title="No agent grants"
                                description="Add your agent from a room's Members panel to let it deliver artifacts there."
                            />
                        </div>
                    ) : (
                        <ul className="space-y-3">
                            {grants.map((grant) => {
                                const address =
                                    formatThreadAddress(grant.room_id) ??
                                    grant.room_id;
                                const canRevoke =
                                    Boolean(revokeGrant) &&
                                    grant.state !== "revoked";
                                return (
                                    <li key={grant.id}>
                                        <GlassCardUI>
                                            <div className="flex flex-col gap-2 p-4 text-xs">
                                                <div className="flex flex-wrap items-baseline justify-between gap-2">
                                                    <span className="min-w-0 text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                                        {grant.label}
                                                    </span>
                                                    <span className="shrink-0 font-medium text-gray-700">
                                                        {formatGrantStateText(
                                                            grant,
                                                        )}
                                                    </span>
                                                </div>

                                                <p className="min-w-0 font-mono text-[11px] text-gray-700 [overflow-wrap:anywhere]">
                                                    {address}
                                                </p>

                                                <p className="text-gray-600 [overflow-wrap:anywhere]">
                                                    Allowed:{" "}
                                                    {formatAllowedKinds(
                                                        grant.kinds,
                                                    )}
                                                </p>

                                                <div className="flex flex-wrap items-center justify-between gap-2 text-gray-500">
                                                    <span>
                                                        {formatGrantLimitsText(
                                                            grant,
                                                        )}{" "}
                                                        ·{" "}
                                                        {grant.standing
                                                            ? "Automatic delivery"
                                                            : "Asks each time"}{" "}
                                                        · Expires{" "}
                                                        {formatGrantExpiryDate(
                                                            grant.expires_at,
                                                        )}
                                                    </span>
                                                    {canRevoke && (
                                                        <PillButtonUI
                                                            tone="white"
                                                            size="xs"
                                                            onClick={() => {
                                                                setRevokeError(
                                                                    null,
                                                                );
                                                                setPendingRevoke(
                                                                    grant,
                                                                );
                                                            }}
                                                        >
                                                            Revoke
                                                        </PillButtonUI>
                                                    )}
                                                </div>
                                            </div>
                                        </GlassCardUI>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </div>
            </Modal>

            <ConfirmPopup
                open={pendingRevoke !== null}
                title="Revoke agent grant?"
                message={
                    revokeError ? (
                        <span
                            role="alert"
                            className="block rounded-lg bg-red-50 px-2.5 py-1.5 text-red-700 [overflow-wrap:anywhere]"
                        >
                            {revokeError}
                        </span>
                    ) : pendingRevoke ? (
                        `Your agent will stop delivering artifacts to ${pendingRevoke.label}. Past artifacts remain in history.`
                    ) : undefined
                }
                confirmLabel="Revoke"
                confirmVariant="danger"
                confirmStatus={revoking ? "loading" : "idle"}
                onConfirm={() => void handleConfirmRevoke()}
                onCancel={() => {
                    if (revoking) return;
                    setRevokeError(null);
                    setPendingRevoke(null);
                }}
            />
        </>
    );
}

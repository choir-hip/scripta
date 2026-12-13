"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Bot, Check, Copy, Loader2, ShieldAlert } from "lucide-react";
import type { ArtifactEmbedKind } from "@mike/contracts";
import { Modal } from "@/app/components/modals/Modal";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import { TABLE_CHECKBOX_CLASS } from "@/app/components/shared/TablePrimitive";
import { FieldLabel, FormTextInput } from "@/app/components/ui/form-field";
import {
    mapBackendGrantError,
    type AgentMemberSummary,
    type AgentRoomSummary,
} from "@/app/lib/chat/agentActions";
import type { AgentThreadGrant } from "@/app/lib/mikeApi";
import { userFacingApiError } from "@/app/lib/userFacingError";
import { cn } from "@/app/lib/utils";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { ToggleSwitchUI } from "@/shared/ui/ToggleSwitchUI";
import type { ChatAgentActions } from "../types";
import { EMBED_KIND_OPTIONS } from "./agentLabels";

export interface AgentsSectionProps {
    readonly roomId: string;
    readonly defaultRoomLabel: string;
    readonly isDirect: boolean;
    readonly summary: AgentRoomSummary;
    readonly hideAgents: boolean;
    readonly onToggleHideAgents: (hide: boolean) => void;
    readonly agentActions?: ChatAgentActions;
    readonly acceptingAgentIdentityId?: string | null;
    readonly onAcceptAgentIdentityChange?: (agentUserId: string) => void;
    readonly onAgentUpdated?: () => void;
}

const DEFAULT_KINDS: readonly ArtifactEmbedKind[] = EMBED_KIND_OPTIONS.map(
    (option) => option.kind,
);

const CHECKBOX_CLASS = cn(
    TABLE_CHECKBOX_CLASS,
    "mr-2 h-3.5 w-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2",
);

export function AgentsSection({
    roomId,
    defaultRoomLabel,
    isDirect,
    summary,
    hideAgents,
    onToggleHideAgents,
    agentActions,
    acceptingAgentIdentityId = null,
    onAcceptAgentIdentityChange,
    onAgentUpdated,
}: AgentsSectionProps) {
    const labelInputId = useId();
    const hideAgentsId = useId();

    const [copyState, setCopyState] = useState<{
        readonly roomId: string;
        readonly status: "idle" | "copied" | "error";
    }>({ roomId, status: "idle" });

    const [addOpen, setAddOpen] = useState(false);
    const [roomLabel, setRoomLabel] = useState(defaultRoomLabel);
    const [selectedKinds, setSelectedKinds] = useState<readonly ArtifactEmbedKind[]>(
        DEFAULT_KINDS,
    );
    const [standing, setStanding] = useState(false);
    const [addSubmitting, setAddSubmitting] = useState(false);
    const [addError, setAddError] = useState<string | null>(null);

    const [pendingRemove, setPendingRemove] = useState<AgentMemberSummary | null>(
        null,
    );
    const [removing, setRemoving] = useState(false);
    const [removeError, setRemoveError] = useState<string | null>(null);

    const mountedRef = useRef(true);
    const roomIdRef = useRef(roomId);
    const addOpRef = useRef(0);
    const removeOpRef = useRef(0);
    const copyTimerRef = useRef<number | null>(null);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (copyTimerRef.current !== null) {
                window.clearTimeout(copyTimerRef.current);
            }
        };
    }, []);

    useEffect(() => {
        roomIdRef.current = roomId;
        addOpRef.current += 1;
        removeOpRef.current += 1;
        setAddOpen(false);
        setAddSubmitting(false);
        setPendingRemove(null);
        setRemoving(false);
        setAddError(null);
        setRemoveError(null);
    }, [roomId]);

    const activeCopyStatus =
        copyState.roomId === roomId ? copyState.status : "idle";

    const canAddSupport = Boolean(agentActions?.addOwnAgent);
    const principalMissing = agentActions?.ownPrincipal === null;
    const ownPrincipalUserId = agentActions?.ownPrincipal?.agentUserId ?? null;
    const ownAgentAlreadyAdded =
        ownPrincipalUserId !== null &&
        summary.ownGrantedAgents.includes(ownPrincipalUserId);
    const addDisabled = principalMissing || ownAgentAlreadyAdded;

    async function handleCopyAddress() {
        if (!summary.threadAddress) return;
        if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
            copyTimerRef.current = null;
        }
        try {
            if (!navigator.clipboard?.writeText) {
                throw new Error("clipboard unavailable");
            }
            await navigator.clipboard.writeText(summary.threadAddress);
            if (!mountedRef.current || roomIdRef.current !== roomId) return;
            setCopyState({ roomId, status: "copied" });
            copyTimerRef.current = window.setTimeout(() => {
                if (mountedRef.current) {
                    setCopyState((prev) =>
                        prev.roomId === roomId
                            ? { roomId, status: "idle" }
                            : prev,
                    );
                }
            }, 2500);
        } catch {
            if (!mountedRef.current || roomIdRef.current !== roomId) return;
            setCopyState({ roomId, status: "error" });
        }
    }

    function openAddModal() {
        setRoomLabel(defaultRoomLabel.slice(0, 120));
        setSelectedKinds(DEFAULT_KINDS);
        setStanding(false);
        setAddError(null);
        setAddOpen(true);
    }

    function toggleKind(kind: ArtifactEmbedKind) {
        setAddError(null);
        setSelectedKinds((prev) =>
            prev.includes(kind)
                ? prev.filter((k) => k !== kind)
                : [...prev, kind],
        );
    }

    async function handleAddAgent() {
        if (!agentActions?.addOwnAgent || addSubmitting) return;
        const trimmedLabel = roomLabel.trim();
        if (trimmedLabel.length === 0) {
            setAddError("Enter a short room label.");
            return;
        }
        if (selectedKinds.length === 0) {
            setAddError("Select at least one artifact type.");
            return;
        }
        const op = ++addOpRef.current;
        setAddSubmitting(true);
        setAddError(null);
        try {
            const res = await agentActions.addOwnAgent({
                roomId,
                label: trimmedLabel,
                kinds: selectedKinds,
                standing,
                existingAgents: summary.ownGrantedAgents,
                isDirect,
            });
            if (
                !mountedRef.current ||
                roomIdRef.current !== roomId ||
                addOpRef.current !== op
            ) {
                return;
            }
            if (!res.ok) {
                setAddError(res.message);
                return;
            }
            setAddOpen(false);
            onAgentUpdated?.();
        } catch (err: unknown) {
            if (
                !mountedRef.current ||
                roomIdRef.current !== roomId ||
                addOpRef.current !== op
            ) {
                return;
            }
            setAddError(
                userFacingApiError(
                    err,
                    "Could not add your agent right now. Please try again.",
                ),
            );
        } finally {
            if (
                mountedRef.current &&
                roomIdRef.current === roomId &&
                addOpRef.current === op
            ) {
                setAddSubmitting(false);
            }
        }
    }

    async function handleConfirmRemove() {
        if (!pendingRemove || !agentActions?.removeOwnAgent || removing) return;
        const target = pendingRemove;
        const op = ++removeOpRef.current;
        setRemoving(true);
        setRemoveError(null);
        try {
            let grantId: string | null = null;
            if (agentActions.listGrants) {
                let grants: AgentThreadGrant[];
                try {
                    grants = await agentActions.listGrants({ roomId });
                } catch (err: unknown) {
                    if (
                        !mountedRef.current ||
                        roomIdRef.current !== roomId ||
                        removeOpRef.current !== op
                    ) {
                        return;
                    }
                    setRemoveError(mapBackendGrantError(err).message);
                    return;
                }
                if (
                    !mountedRef.current ||
                    roomIdRef.current !== roomId ||
                    removeOpRef.current !== op
                ) {
                    return;
                }
                const candidates = grants.filter(
                    (g) => g.room_id === roomId && g.state !== "revoked",
                );
                const ownPrincipalId = agentActions.ownPrincipal?.principalId;
                const live =
                    (ownPrincipalId
                        ? candidates.find(
                              (g) => g.principal_id === ownPrincipalId,
                          )
                        : undefined) ?? candidates[0];
                grantId = live?.id ?? null;
            }
            const res = await agentActions.removeOwnAgent({
                roomId,
                agentUserId: target.agentUserId,
                grantId,
                existingAgents: summary.ownGrantedAgents,
                isDirect,
            });
            if (
                !mountedRef.current ||
                roomIdRef.current !== roomId ||
                removeOpRef.current !== op
            ) {
                return;
            }
            if (!res.ok) {
                setRemoveError(res.message);
                return;
            }
            setPendingRemove(null);
            onAgentUpdated?.();
        } catch (err: unknown) {
            if (
                !mountedRef.current ||
                roomIdRef.current !== roomId ||
                removeOpRef.current !== op
            ) {
                return;
            }
            setRemoveError(
                userFacingApiError(
                    err,
                    "Could not remove this agent right now. Please try again.",
                ),
            );
        } finally {
            if (
                mountedRef.current &&
                roomIdRef.current === roomId &&
                removeOpRef.current === op
            ) {
                setRemoving(false);
            }
        }
    }

    return (
        <section
            aria-label="Agents"
            className="mt-4 space-y-3 border-t border-gray-200 pt-3"
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-gray-500">
                    Agents ({summary.agents.length})
                </h3>
                {canAddSupport && (
                    <TextButtonUI
                        size="sm"
                        disabled={addDisabled}
                        onClick={openAddModal}
                    >
                        <Bot aria-hidden="true" className="h-3.5 w-3.5" />
                        Add my agent
                    </TextButtonUI>
                )}
            </div>

            {canAddSupport && principalMissing && (
                <p className="text-xs text-gray-500">
                    No agent is set up on this account yet.
                </p>
            )}
            {canAddSupport && ownAgentAlreadyAdded && (
                <p className="text-xs text-gray-500">
                    Your agent is already in this room.
                </p>
            )}

            {summary.agents.length === 0 ? (
                <p className="text-xs text-gray-500">No agents in this room.</p>
            ) : (
                <ul className="space-y-2">
                    {summary.agents.map((agent) => {
                        const accepting =
                            acceptingAgentIdentityId === agent.agentUserId;
                        return (
                            <li
                                key={agent.agentUserId}
                                className="flex flex-col gap-1 rounded-lg bg-gray-100/70 p-2 text-xs"
                            >
                                <span className="font-medium text-gray-900 [overflow-wrap:anywhere]">
                                    {agent.ownerLabel}
                                </span>
                                <span className="text-gray-600 [overflow-wrap:anywhere]">
                                    {agent.agentUserId}
                                </span>
                                {agent.runtimeLabel && (
                                    <span className="text-gray-600">
                                        {agent.runtimeLabel}
                                    </span>
                                )}
                                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                                    <span
                                        className={cn(
                                            "flex items-center gap-1 text-[11px]",
                                            agent.identityState === "changed"
                                                ? "text-red-700"
                                                : "text-gray-500",
                                        )}
                                    >
                                        {agent.identityState === "changed" && (
                                            <ShieldAlert
                                                aria-hidden="true"
                                                className="h-3 w-3 shrink-0"
                                            />
                                        )}
                                        <span>{agent.identityLabel}</span>
                                    </span>
                                    <div className="flex flex-wrap items-center gap-2">
                                        {agent.identityState === "changed" &&
                                            onAcceptAgentIdentityChange && (
                                                <TextButtonUI
                                                    size="xs"
                                                    loading={accepting}
                                                    disabled={
                                                        acceptingAgentIdentityId !==
                                                        null
                                                    }
                                                    onClick={() =>
                                                        onAcceptAgentIdentityChange(
                                                            agent.agentUserId,
                                                        )
                                                    }
                                                >
                                                    Accept new agent identity
                                                </TextButtonUI>
                                            )}
                                        {agent.canRemove &&
                                            agentActions?.removeOwnAgent && (
                                                <TextButtonUI
                                                    size="xs"
                                                    onClick={() => {
                                                        setRemoveError(null);
                                                        setPendingRemove(agent);
                                                    }}
                                                >
                                                    Remove
                                                </TextButtonUI>
                                            )}
                                    </div>
                                </div>
                            </li>
                        );
                    })}
                </ul>
            )}

            {summary.threadAddress && (
                <div className="space-y-1.5 rounded-lg bg-gray-100/70 p-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-gray-700">
                            Thread address
                        </span>
                        <PillButtonUI
                            tone="white"
                            size="xs"
                            onClick={() => void handleCopyAddress()}
                        >
                            {activeCopyStatus === "copied" ? (
                                <Check
                                    aria-hidden="true"
                                    className="h-3 w-3 shrink-0"
                                />
                            ) : (
                                <Copy
                                    aria-hidden="true"
                                    className="h-3 w-3 shrink-0"
                                />
                            )}
                            Copy address
                        </PillButtonUI>
                    </div>
                    <p className="min-w-0 font-mono text-[11px] text-gray-700 [overflow-wrap:anywhere]">
                        {summary.threadAddress}
                    </p>
                    {activeCopyStatus !== "idle" && (
                        <p
                            role="status"
                            className={cn(
                                "text-[11px]",
                                activeCopyStatus === "copied"
                                    ? "text-gray-600"
                                    : "text-red-700",
                            )}
                        >
                            {activeCopyStatus === "copied"
                                ? "Address copied"
                                : "Could not copy address"}
                        </p>
                    )}
                </div>
            )}

            <div className="pt-1">
                <label
                    htmlFor={hideAgentsId}
                    className="flex cursor-pointer items-center gap-1 text-xs text-gray-700"
                >
                    <input
                        id={hideAgentsId}
                        type="checkbox"
                        checked={hideAgents}
                        onChange={(e) => onToggleHideAgents(e.target.checked)}
                        className={CHECKBOX_CLASS}
                    />
                    <span>Hide agents</span>
                </label>
            </div>

            <Modal
                open={addOpen}
                onClose={() => {
                    if (!addSubmitting) setAddOpen(false);
                }}
                breadcrumbs={["Add my agent", defaultRoomLabel]}
                size="md"
                className="h-auto max-h-[min(680px,calc(100vh-2rem))]"
                cancelAction={{
                    label: "Cancel",
                    onClick: () => setAddOpen(false),
                    disabled: addSubmitting,
                }}
                primaryAction={{
                    label: addSubmitting ? "Adding…" : "Add agent",
                    icon: addSubmitting ? (
                        <Loader2
                            aria-hidden="true"
                            className="h-4 w-4 animate-spin"
                        />
                    ) : undefined,
                    disabled:
                        addSubmitting ||
                        roomLabel.trim().length === 0 ||
                        selectedKinds.length === 0,
                    "aria-busy": addSubmitting || undefined,
                    onClick: () => void handleAddAgent(),
                }}
            >
                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto py-3">
                    <p className="text-xs leading-relaxed text-gray-600">
                        Your agent can deliver structured artifact cards into
                        this room. It cannot read conversation messages.
                    </p>

                    <div>
                        <FieldLabel htmlFor={labelInputId}>
                            Room label
                        </FieldLabel>
                        <FormTextInput
                            id={labelInputId}
                            value={roomLabel}
                            maxLength={120}
                            disabled={addSubmitting}
                            onChange={(e) => {
                                setAddError(null);
                                setRoomLabel(e.target.value);
                            }}
                            placeholder="Short label for your agent"
                        />
                    </div>

                    <fieldset className="space-y-2">
                        <legend className="text-sm font-medium text-gray-700">
                            Allowed artifact types
                        </legend>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            {EMBED_KIND_OPTIONS.map((option) => (
                                <label
                                    key={option.kind}
                                    className="flex cursor-pointer items-center text-xs text-gray-700"
                                >
                                    <input
                                        type="checkbox"
                                        checked={selectedKinds.includes(
                                            option.kind,
                                        )}
                                        disabled={addSubmitting}
                                        onChange={() => toggleKind(option.kind)}
                                        className={CHECKBOX_CLASS}
                                    />
                                    <span>{option.label}</span>
                                </label>
                            ))}
                        </div>
                    </fieldset>

                    <div className="space-y-1">
                        <ToggleSwitchUI
                            checked={standing}
                            disabled={addSubmitting}
                            onCheckedChange={(next) => {
                                setAddError(null);
                                setStanding(next);
                            }}
                        >
                            Allow deliveries without asking each time
                        </ToggleSwitchUI>
                        <p className="text-xs text-gray-500">
                            {standing
                                ? "Deliveries to this room run automatically within rate limits."
                                : "Each delivery waits for your approval first."}
                        </p>
                    </div>

                    <p className="text-xs text-gray-500">
                        Rate limit: 10 per hour · 40 per day. Access expires in
                        90 days.
                    </p>

                    {addError && (
                        <div
                            role="alert"
                            className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700 [overflow-wrap:anywhere]"
                        >
                            {addError}
                        </div>
                    )}
                </div>
            </Modal>

            <ConfirmPopup
                open={pendingRemove !== null}
                title="Remove agent?"
                message={
                    removeError ? (
                        <span
                            role="alert"
                            className="block rounded-lg bg-red-50 px-2.5 py-1.5 text-red-700 [overflow-wrap:anywhere]"
                        >
                            {removeError}
                        </span>
                    ) : (
                        "Your agent will no longer be able to deliver artifacts to this room. Artifacts already sent remain in history."
                    )
                }
                confirmLabel="Remove"
                confirmVariant="danger"
                confirmStatus={removing ? "loading" : "idle"}
                onConfirm={() => void handleConfirmRemove()}
                onCancel={() => {
                    if (removing) return;
                    setRemoveError(null);
                    setPendingRemove(null);
                }}
            />
        </section>
    );
}

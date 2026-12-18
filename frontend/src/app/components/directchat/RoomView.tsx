"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
    AlertTriangle,
    ArrowDown,
    ArrowLeft,
    Bell,
    BellOff,
    Bot,
    CheckCircle2,
    Lock,
    MessageSquare,
    MoreHorizontal,
    PanelRight,
    ShieldAlert,
    SquarePen,
    UserPlus,
    Users,
} from "lucide-react";
import type { SafetyBlockKind } from "@mike/contracts";
import {
    buildAgentRoomSummary,
    buildAgentSystemNotices,
    type AgentSystemNotice,
} from "@/app/lib/chat/agentActions";
import {
    buildEmbedLabelIndex,
    type ReplyTargetInfo,
} from "@/app/lib/chat/embeds/replyLabel";
import type { EmbedOriginConfig } from "@/app/lib/chat/embeds/originPolicy";
import { isAgentUser } from "@/app/lib/chat/eventKinds";
import { isFederatedId, type RoomActionResult } from "@/app/lib/chat/roomActions";
import {
    extractMatrixServer,
    isEntryBlocked,
    isSenderBlocked,
    mapSafetyError,
    readMutedRooms,
    toggleMutedRoom,
} from "@/app/lib/chat/safetyActions";
import type {
    EmbedReplyRef,
    MemberState,
    RoomAgentState,
    RoomSummary,
    SyncStatus,
    TimelineEntry,
    TimelineView,
} from "@/app/lib/chat/model";
import type { SendRefusal, SendTextOptions } from "@/app/lib/chat/client";
import { EmptyState } from "@/app/components/ui/empty-state";
import {
    DropdownMenu,
    DropdownMenuTrigger,
} from "@/app/components/ui/dropdown-menu";
import {
    LiquidDropdownContent,
    LiquidDropdownItem,
} from "@/app/components/ui/liquid-dropdown";
import {
    LIQUID_GLASS_FLAT_CLASS,
    LIQUID_GLASS_SELECTED_CLASS,
    LIQUID_GLASS_TRANSLUCENT_ACTION_CLASS,
} from "@/app/components/ui/liquid-surface";
import { GlassIconButtonUI } from "@/shared/ui/GlassIconButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import { cn } from "@/app/lib/utils";
import { AgentsSection } from "./agents/AgentsSection";
import type { AgentIdentityChangedItem } from "./agents/AgentIdentityChangeBanner";
import { resolveDecryptedRender } from "./eventKindRegistry";
import { composerBlockedReason, MessageComposer } from "./MessageComposer";
import { MessageItem } from "./MessageItem";
import { ReportModal, type ReportTarget } from "./safety/ReportModal";
import { ShareContextModal, type ShareContextTarget } from "./safety/ShareContextModal";
import { StatusBanners } from "./StatusBanners";
import {
    encryptionStateMessage,
    formatDaySeparator,
    roomDisplayTitle,
    roomOtherMemberName,
} from "./messages";
import type {
    ArtifactEmbedResolver,
    ChatAgentActions,
    ChatSafetyActions,
    MemberIdentityStatus,
} from "./types";

interface RoomViewProps {
    room: RoomSummary;
    ownUserId: string;
    members: readonly MemberState[];
    timeline: TimelineView | null;
    status: SyncStatus;
    draft: string;
    onDraftChange: (value: string) => void;
    onSend: (
        text: string,
        options?: SendTextOptions,
    ) => { readonly ok: true; readonly key: string } | { readonly ok: false; readonly code: SendRefusal };
    onRetrySend: (key: string) => void;
    onDiscardSend: (key: string) => void;
    onLoadOlder: () => Promise<{ readonly ok: boolean }>;
    onAcknowledgeContentLoss: () => void;
    onBack?: () => void;
    newDeviceNotice?: boolean;
    onDismissNewDeviceNotice?: () => void;
    identityChangedUsers?: readonly string[];
    identityChangedVerifiedUsers?: readonly string[];
    memberIdentity?: Readonly<Record<string, MemberIdentityStatus>>;
    onAcceptIdentityChange?: (userIds: readonly string[]) => void;
    onShowIdentityDetails?: (userIds: readonly string[]) => void;
    onVerifyMember?: (userId: string) => void;
    onInviteMember?: (roomId: string) => void;
    onLeaveRoom?: (
        roomId: string,
    ) => void | Promise<RoomActionResult | void>;
    agentIdentityChangedUsers?: readonly string[];
    onAcceptAgentIdentityChange?: (
        agentUserId: string,
    ) => void | Promise<unknown>;
    agentActions?: ChatAgentActions;
    safetyActions?: ChatSafetyActions;
    onShowBlockedUsers?: () => void;
    isMuted?: boolean;
    onToggleMute?: () => void;
    hideAgents?: boolean;
    onToggleHideAgents?: (hide: boolean) => void;
    resolveArtifactEmbed?: ArtifactEmbedResolver;
    embedOriginConfig?: EmbedOriginConfig;
    timelineLoading?: boolean;
    onNewChat?: () => void;
    onToggleSidePanel?: () => void;
    sidePanelOpen?: boolean;
    onShowDevices?: () => void;
    onShowAgentGrants?: () => void;
    onShowHelp?: () => void;
}

function dayKey(ts: number | null): string | null {
    if (ts === null || !Number.isFinite(ts)) return null;
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function isHiddenAgentEntry(
    entry: TimelineEntry,
    resolveArtifactEmbed?: ArtifactEmbedResolver,
): boolean {
    if (entry.state.s !== "decrypted") return false;
    const rendered = resolveDecryptedRender(
        entry,
        entry.state.content,
        entry.state.senderKind,
        resolveArtifactEmbed,
    );
    switch (rendered.kind) {
        case "embed":
        case "agent-artifact":
        case "agent-prose-refused":
            return true;
        case "agent-refused":
            return (
                entry.state.senderKind === "agent" &&
                rendered.reason !== "claims-agent"
            );
        default:
            return false;
    }
}

function failedIdentityUsers(entries: readonly TimelineEntry[]): string[] {
    const out = new Set<string>();
    for (const entry of entries) {
        if (
            entry.state.s === "failed" &&
            entry.state.failure.code === "identity-needs-acknowledgement"
        ) {
            for (const user of entry.state.failure.users) out.add(user);
        }
    }
    return [...out];
}

export function RoomView({
    room,
    ownUserId,
    members,
    timeline,
    status,
    draft,
    onDraftChange,
    onSend,
    onRetrySend,
    onDiscardSend,
    onLoadOlder,
    onAcknowledgeContentLoss,
    onBack,
    newDeviceNotice = false,
    onDismissNewDeviceNotice,
    identityChangedUsers = [],
    identityChangedVerifiedUsers = [],
    memberIdentity = {},
    onAcceptIdentityChange,
    onShowIdentityDetails,
    onVerifyMember,
    onInviteMember,
    onLeaveRoom,
    agentIdentityChangedUsers = [],
    onAcceptAgentIdentityChange,
    agentActions,
    safetyActions,
    onShowBlockedUsers,
    isMuted: isMutedProp,
    onToggleMute,
    hideAgents: hideAgentsProp,
    onToggleHideAgents,
    resolveArtifactEmbed,
    embedOriginConfig,
    timelineLoading = false,
    onNewChat,
    onToggleSidePanel,
    sidePanelOpen = false,
    onShowDevices,
    onShowAgentGrants,
    onShowHelp,
}: RoomViewProps) {
    const [membersOpen, setMembersOpen] = useState(false);
    const [loadingOlder, setLoadingOlder] = useState(false);
    const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
    const [leaving, setLeaving] = useState(false);
    const [leaveError, setLeaveError] = useState<string | null>(null);
    const [localHideAgents, setLocalHideAgents] = useState<
        Readonly<Record<string, boolean>>
    >({});
    const [localMutedRoomIds, setLocalMutedRoomIds] = useState<ReadonlySet<string>>(
        () => (isMutedProp === undefined ? readMutedRooms(ownUserId) : new Set()),
    );
    const [reportTarget, setReportTarget] = useState<ReportTarget | null>(null);
    const [pendingBlock, setPendingBlock] = useState<{
        readonly blockKind: SafetyBlockKind;
        readonly target: string;
        readonly label: string;
    } | null>(null);
    const [blocking, setBlocking] = useState(false);
    const [blockError, setBlockError] = useState<string | null>(null);
    const [shareTarget, setShareTarget] = useState<ShareContextTarget | null>(
        null,
    );
    const [acceptingAgentId, setAcceptingAgentId] = useState<string | null>(null);
    const [agentIdentityError, setAgentIdentityError] = useState<string | null>(
        null,
    );
    const [agentNoticesByRoom, setAgentNoticesByRoom] = useState<
        Readonly<Record<string, readonly AgentSystemNotice[]>>
    >({});
    const [scrollBottomRoomId, setScrollBottomRoomId] = useState<string | null>(
        null,
    );
    const [replyState, setReplyState] = useState<{
        readonly roomId: string;
        readonly target: ReplyTargetInfo;
    } | null>(null);
    const replyTarget =
        replyState?.roomId === room.roomId ? replyState.target : null;
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const nearBottomRef = useRef(true);
    const mountedRef = useRef(true);
    const roomIdRef = useRef(room.roomId);
    const acceptAgentOpRef = useRef(0);
    const prevRoomIdRef = useRef(room.roomId);
    const prevAgentsByRoomRef = useRef<Record<string, RoomAgentState>>({});
    const showScrollBottom = scrollBottomRoomId === room.roomId;

    const isDirect = room.directWith !== null;
    const otherDisplayName = roomOtherMemberName(room, members);
    const title = roomDisplayTitle(room);
    const humanMembers = useMemo(
        () => members.filter((m) => !isAgentUser(m.userId, room.agents)),
        [members, room.agents],
    );
    const memberNames = useMemo(() => {
        const map: Record<string, string | null> = {};
        for (const m of members) map[m.userId] = m.displayName;
        return map;
    }, [members]);
    const agentSummary = useMemo(
        () => buildAgentRoomSummary(room, ownUserId, memberNames, memberIdentity),
        [room, ownUserId, memberNames, memberIdentity],
    );
    const hideAgents =
        hideAgentsProp ?? Boolean(localHideAgents[room.roomId]);
    const effectiveMuted = isMutedProp ?? localMutedRoomIds.has(room.roomId);
    const blocks = useMemo(
        () => safetyActions?.blocks ?? [],
        [safetyActions?.blocks],
    );
    const memberCount = room.joinedCount ?? humanMembers.length;
    const entries = useMemo(() => timeline?.entries ?? [], [timeline]);
    const embedLabels = useMemo(
        () => buildEmbedLabelIndex(entries),
        [entries],
    );
    const hasBlockedHiddenEntries = useMemo(
        () => entries.some((entry) => isEntryBlocked(entry, blocks)),
        [entries, blocks],
    );
    const visibleEntries = useMemo(
        () =>
            entries.filter(
                (entry) =>
                    !isEntryBlocked(entry, blocks) &&
                    (!hideAgents ||
                        !isHiddenAgentEntry(entry, resolveArtifactEmbed)),
            ),
        [entries, blocks, hideAgents, resolveArtifactEmbed],
    );

    const mergedIdentityChanged = useMemo(() => {
        const set = new Set<string>();
        for (const u of identityChangedUsers) {
            if (!isAgentUser(u, room.agents)) set.add(u);
        }
        for (const u of failedIdentityUsers(entries)) {
            if (!isAgentUser(u, room.agents)) set.add(u);
        }
        return [...set];
    }, [identityChangedUsers, entries, room.agents]);

    const mergedAgentIdentityChanged = useMemo(() => {
        const byId = new Map<string, AgentIdentityChangedItem>();
        for (const agent of agentSummary.identityChangedAgents) {
            byId.set(agent.agentUserId, {
                agentUserId: agent.agentUserId,
                ownerLabel: agent.ownerLabel,
            });
        }
        for (const uid of agentIdentityChangedUsers) {
            if (!byId.has(uid)) {
                byId.set(uid, {
                    agentUserId: uid,
                    ownerLabel: "An agent (owner not confirmed)",
                });
            }
        }
        return [...byId.values()];
    }, [agentSummary.identityChangedAgents, agentIdentityChangedUsers]);

    const encryptionMessage = encryptionStateMessage(room.encryption);
    const isEncrypted = room.encryption.status === "hybrid";

    useEffect(() => {
        const prev = prevAgentsByRoomRef.current[room.roomId];
        prevAgentsByRoomRef.current[room.roomId] = room.agents;
        if (!prev) return;
        const addedNotices = buildAgentSystemNotices(
            prev,
            room.agents,
            memberNames,
        );
        if (addedNotices.length === 0) return;
        setAgentNoticesByRoom((current) => {
            const existing = current[room.roomId] ?? [];
            return {
                ...current,
                [room.roomId]: [...existing, ...addedNotices],
            };
        });
    }, [room.roomId, room.agents, memberNames]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    useEffect(() => {
        roomIdRef.current = room.roomId;
        acceptAgentOpRef.current += 1;
        setAcceptingAgentId(null);
        setAgentIdentityError(null);
        setReplyState(null);
        setReportTarget(null);
        setPendingBlock(null);
        setBlockError(null);
        setShareTarget(null);
    }, [room.roomId]);

    const visibleAgentNotices = useMemo(() => {
        const list = agentNoticesByRoom[room.roomId] ?? [];
        if (list.length === 0) return list;
        return list.filter(
            (notice) =>
                !entries.some(
                    (entry) =>
                        entry.state.s === "member" &&
                        entry.state.userId === notice.agentUserId &&
                        ((notice.kind === "added" &&
                            entry.state.membership === "join") ||
                            (notice.kind === "removed" &&
                                (entry.state.membership === "leave" ||
                                    entry.state.membership === "ban"))),
                ),
        );
    }, [agentNoticesByRoom, room.roomId, entries]);

    function handleToggleMute() {
        if (onToggleMute) {
            onToggleMute();
            return;
        }
        setLocalMutedRoomIds(toggleMutedRoom(ownUserId, room.roomId));
    }

    async function handleConfirmBlock() {
        if (!pendingBlock || !safetyActions || blocking) return;
        const targetRoomId = room.roomId;
        setBlocking(true);
        setBlockError(null);
        try {
            await safetyActions.createBlock({
                blockKind: pendingBlock.blockKind,
                target: pendingBlock.target,
            });
            if (!mountedRef.current || roomIdRef.current !== targetRoomId) {
                return;
            }
            setPendingBlock(null);
        } catch (err: unknown) {
            if (!mountedRef.current || roomIdRef.current !== targetRoomId) {
                return;
            }
            setBlockError(
                mapSafetyError(
                    err,
                    "Could not block right now. Please try again.",
                ),
            );
        } finally {
            if (mountedRef.current) {
                setBlocking(false);
            }
        }
    }

    const directRemoteServer =
        isDirect &&
        room.directWith &&
        room.directWith !== ownUserId &&
        isFederatedId(ownUserId, room.directWith)
            ? extractMatrixServer(room.directWith)
            : null;
    const shareBlockedReason = composerBlockedReason(
        room,
        status,
        mergedIdentityChanged.length > 0,
    );

    function handleToggleHideAgents(nextHide: boolean) {
        if (onToggleHideAgents) {
            onToggleHideAgents(nextHide);
            return;
        }
        setLocalHideAgents((prev) => ({
            ...prev,
            [room.roomId]: nextHide,
        }));
    }

    function handleAcceptAgentIdentity(agentUserId: string) {
        if (!onAcceptAgentIdentityChange || acceptingAgentId !== null) return;
        const targetRoomId = room.roomId;
        const op = ++acceptAgentOpRef.current;
        setAcceptingAgentId(agentUserId);
        setAgentIdentityError(null);
        void Promise.resolve(onAcceptAgentIdentityChange(agentUserId))
            .then((res) => {
                if (
                    !mountedRef.current ||
                    roomIdRef.current !== targetRoomId ||
                    acceptAgentOpRef.current !== op
                ) {
                    return;
                }
                if (
                    res &&
                    typeof res === "object" &&
                    "ok" in res &&
                    res.ok === false &&
                    "message" in res &&
                    typeof res.message === "string"
                ) {
                    setAgentIdentityError(res.message);
                }
            })
            .catch(() => {
                if (
                    !mountedRef.current ||
                    roomIdRef.current !== targetRoomId ||
                    acceptAgentOpRef.current !== op
                ) {
                    return;
                }
                setAgentIdentityError(
                    "Could not accept this agent's identity. Please try again.",
                );
            })
            .finally(() => {
                if (
                    mountedRef.current &&
                    roomIdRef.current === targetRoomId &&
                    acceptAgentOpRef.current === op
                ) {
                    setAcceptingAgentId(null);
                }
            });
    }

    useEffect(() => {
        const el = scrollRef.current;
        const roomChanged = prevRoomIdRef.current !== room.roomId;
        if (roomChanged) {
            prevRoomIdRef.current = room.roomId;
            nearBottomRef.current = true;
        }
        if (!el) return;
        if (roomChanged || nearBottomRef.current) {
            el.scrollTop = el.scrollHeight;
        }
    }, [entries.length, room.roomId]);

    function handleScroll() {
        const el = scrollRef.current;
        if (!el) return;
        const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
        nearBottomRef.current = distance < 120;
        setScrollBottomRoomId(distance > 160 ? room.roomId : null);
    }

    function scrollToBottom() {
        const el = scrollRef.current;
        if (!el) return;
        el.scrollTop = el.scrollHeight;
        nearBottomRef.current = true;
        setScrollBottomRoomId(null);
    }

    async function handleLoadOlder() {
        if (loadingOlder) return;
        setLoadingOlder(true);
        try {
            await onLoadOlder();
        } finally {
            setLoadingOlder(false);
        }
    }

    return (
        <section
            aria-label={isDirect ? `Direct message with ${title}` : title}
            className="relative flex h-full min-h-0 flex-1 flex-col"
        >
            {/* Header */}
            <header className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-gray-200 px-4 py-3">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    {onBack && (
                        <GlassIconButtonUI
                            aria-label="Back to rooms"
                            onClick={onBack}
                            className="mt-0.5 md:hidden"
                        >
                            <ArrowLeft
                                aria-hidden="true"
                                className="h-3.5 w-3.5"
                            />
                        </GlassIconButtonUI>
                    )}
                    <div className="min-w-0 flex-1 space-y-1">
                        {isDirect ? (
                            <div className="space-y-0.5">
                                {otherDisplayName && (
                                    <h2 className="text-sm font-semibold text-gray-900 [overflow-wrap:anywhere]">
                                        {otherDisplayName}
                                    </h2>
                                )}
                                <p className="text-sm font-medium text-gray-800 [overflow-wrap:anywhere]">
                                    {room.directWith}
                                </p>
                            </div>
                        ) : (
                            <div className="space-y-0.5">
                                <div className="flex flex-wrap items-baseline gap-2">
                                    <h2 className="text-sm font-semibold text-gray-900 [overflow-wrap:anywhere]">
                                        {title}
                                    </h2>
                                    <span className="text-xs text-gray-500">
                                        {memberCount}{" "}
                                        {memberCount === 1
                                            ? "member"
                                            : "members"}
                                    </span>
                                </div>
                                <p className="text-[11px] text-gray-500">
                                    Room names are visible to the servers.
                                </p>
                            </div>
                        )}

                        <div
                            className={cn(
                                "flex items-center gap-1.5 text-xs",
                                isEncrypted
                                    ? "text-gray-600"
                                    : "text-amber-800",
                            )}
                        >
                            {isEncrypted ? (
                                <Lock
                                    aria-hidden="true"
                                    className="h-3 w-3 shrink-0"
                                />
                            ) : (
                                <AlertTriangle
                                    aria-hidden="true"
                                    className="h-3 w-3 shrink-0"
                                />
                            )}
                            <span>{encryptionMessage}</span>
                        </div>
                    </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                    {onNewChat && (
                        <GlassIconButtonUI
                            aria-label="New chat"
                            title="New chat"
                            onClick={onNewChat}
                        >
                            <SquarePen aria-hidden="true" className="h-3.5 w-3.5" />
                        </GlassIconButtonUI>
                    )}
                    {onToggleSidePanel && (
                        <GlassIconButtonUI
                            aria-label="Room details"
                            title="Room details"
                            aria-pressed={sidePanelOpen}
                            onClick={onToggleSidePanel}
                            className={sidePanelOpen ? LIQUID_GLASS_SELECTED_CLASS : undefined}
                        >
                            <PanelRight aria-hidden="true" className="h-3.5 w-3.5" />
                        </GlassIconButtonUI>
                    )}
                    {(onShowDevices || onShowAgentGrants || onShowBlockedUsers || onShowHelp) && (
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <GlassIconButtonUI
                                    aria-label="Chat options"
                                    title="Chat options"
                                >
                                    <MoreHorizontal
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5"
                                    />
                                </GlassIconButtonUI>
                            </DropdownMenuTrigger>
                            <LiquidDropdownContent align="end">
                                {onShowDevices && (
                                    <LiquidDropdownItem onSelect={onShowDevices}>
                                        Devices
                                    </LiquidDropdownItem>
                                )}
                                {onShowAgentGrants && (
                                    <LiquidDropdownItem onSelect={onShowAgentGrants}>
                                        Agent grants
                                    </LiquidDropdownItem>
                                )}
                                {onShowBlockedUsers && (
                                    <LiquidDropdownItem onSelect={onShowBlockedUsers}>
                                        Blocked users &amp; servers
                                    </LiquidDropdownItem>
                                )}
                                {onShowHelp && (
                                    <LiquidDropdownItem onSelect={onShowHelp}>
                                        Browser storage &amp; licences
                                    </LiquidDropdownItem>
                                )}
                            </LiquidDropdownContent>
                        </DropdownMenu>
                    )}
                    <GlassIconButtonUI
                        aria-label={effectiveMuted ? "Unmute room" : "Mute room"}
                        aria-pressed={effectiveMuted}
                        title={effectiveMuted ? "Unmute room" : "Mute room"}
                        onClick={handleToggleMute}
                        className={
                            effectiveMuted ? LIQUID_GLASS_SELECTED_CLASS : undefined
                        }
                    >
                        {effectiveMuted ? (
                            <BellOff aria-hidden="true" className="h-3.5 w-3.5" />
                        ) : (
                            <Bell aria-hidden="true" className="h-3.5 w-3.5" />
                        )}
                    </GlassIconButtonUI>

                    <GlassIconButtonUI
                        aria-label="Members"
                        aria-pressed={membersOpen}
                        title="Members"
                        onClick={() => setMembersOpen((open) => !open)}
                        className={
                            membersOpen ? LIQUID_GLASS_SELECTED_CLASS : undefined
                        }
                    >
                        <Users aria-hidden="true" className="h-3.5 w-3.5" />
                    </GlassIconButtonUI>

                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <GlassIconButtonUI
                                aria-label="Room options"
                                title="Room options"
                            >
                                <MoreHorizontal
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5"
                                />
                            </GlassIconButtonUI>
                        </DropdownMenuTrigger>
                        <LiquidDropdownContent align="end">
                            <LiquidDropdownItem
                                onSelect={() => setMembersOpen((open) => !open)}
                            >
                                {membersOpen ? "Hide members" : "Show members"}
                            </LiquidDropdownItem>
                            {!isDirect && onInviteMember && (
                                <LiquidDropdownItem
                                    onSelect={() => onInviteMember(room.roomId)}
                                >
                                    Invite member
                                </LiquidDropdownItem>
                            )}
                            <LiquidDropdownItem onSelect={handleToggleMute}>
                                {effectiveMuted ? "Unmute room" : "Mute room"}
                            </LiquidDropdownItem>
                            {isDirect &&
                                room.directWith &&
                                room.directWith !== ownUserId &&
                                safetyActions && (
                                    <>
                                        <LiquidDropdownItem
                                            onSelect={() =>
                                                setReportTarget({
                                                    targetKind: "user",
                                                    roomId: room.roomId,
                                                    reportedMatrixUserId:
                                                        room.directWith,
                                                    reportedDisplayName:
                                                        otherDisplayName,
                                                })
                                            }
                                        >
                                            Report user
                                        </LiquidDropdownItem>
                                        <LiquidDropdownItem
                                            onSelect={() => {
                                                setBlockError(null);
                                                setPendingBlock({
                                                    blockKind: "user",
                                                    target: room.directWith!,
                                                    label:
                                                        otherDisplayName ||
                                                        room.directWith!,
                                                });
                                            }}
                                            className="text-red-700 focus:text-red-700"
                                        >
                                            Block user
                                        </LiquidDropdownItem>
                                        {directRemoteServer && (
                                            <LiquidDropdownItem
                                                onSelect={() => {
                                                    setBlockError(null);
                                                    setPendingBlock({
                                                        blockKind: "server",
                                                        target: directRemoteServer,
                                                        label: directRemoteServer,
                                                    });
                                                }}
                                                className="text-red-700 focus:text-red-700"
                                            >
                                                Block server
                                            </LiquidDropdownItem>
                                        )}
                                    </>
                                )}
                            {onLeaveRoom && (
                                <LiquidDropdownItem
                                    onSelect={() => {
                                        setLeaveError(null);
                                        setLeaveConfirmOpen(true);
                                    }}
                                    className="text-red-700 focus:text-red-700"
                                >
                                    Leave room
                                </LiquidDropdownItem>
                            )}
                            {/* S8 safety slot: Report / Block entries will mount here. */}
                        </LiquidDropdownContent>
                    </DropdownMenu>
                </div>
            </header>

            <StatusBanners
                status={status}
                newDeviceNotice={newDeviceNotice}
                onDismissNewDeviceNotice={onDismissNewDeviceNotice}
                onAcknowledgeContentLoss={onAcknowledgeContentLoss}
                identityChangedUsers={mergedIdentityChanged}
                identityChangedVerifiedUsers={identityChangedVerifiedUsers}
                onAcceptIdentityChange={
                    onAcceptIdentityChange
                        ? (users) => onAcceptIdentityChange(users)
                        : undefined
                }
                onShowIdentityDetails={
                    onShowIdentityDetails
                        ? (users) => onShowIdentityDetails(users)
                        : undefined
                }
                agentIdentityChanged={mergedAgentIdentityChanged}
                acceptingAgentIdentityId={acceptingAgentId}
                agentIdentityError={agentIdentityError}
                onAcceptAgentIdentityChange={
                    onAcceptAgentIdentityChange
                        ? handleAcceptAgentIdentity
                        : undefined
                }
            />

            <div className="relative flex min-h-0 flex-1">
                {/* Timeline */}
                <div
                    ref={scrollRef}
                    onScroll={handleScroll}
                    className={cn(
                        "min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-4",
                        membersOpen && "hidden md:block",
                    )}
                >
                    {timelineLoading ? (
                        <div
                            role="status"
                            aria-label="Loading messages"
                            className="space-y-4"
                        >
                            {["w-3/5", "w-2/5", "w-3/4", "w-1/2"].map(
                                (widthClass, index) => (
                                    <div
                                        key={index}
                                        className={cn(
                                            "flex max-w-md flex-col gap-2 rounded-2xl p-3.5",
                                            LIQUID_GLASS_FLAT_CLASS,
                                            index % 2 === 1
                                                ? "ml-auto"
                                                : "mr-auto",
                                        )}
                                    >
                                        <SkeletonLine className="h-2.5 w-32" />
                                        <SkeletonLine className={widthClass} />
                                    </div>
                                ),
                            )}
                        </div>
                    ) : (
                        <div className="mx-auto flex w-full max-w-4xl flex-col gap-3">
                            {timeline?.hasOlder ? (
                                <div className="flex justify-center pb-2">
                                    <TextButtonUI
                                        size="sm"
                                        loading={loadingOlder}
                                        onClick={() => void handleLoadOlder()}
                                    >
                                        Load older messages
                                    </TextButtonUI>
                                </div>
                            ) : (
                                <p className="py-2 text-center text-xs text-gray-500">
                                    This browser can read messages from now on.
                                    It cannot show earlier ones. New members and
                                    new devices cannot read messages sent before
                                    they joined or were approved.
                                </p>
                            )}

                            {hasBlockedHiddenEntries && (
                                <div
                                    role="status"
                                    className="flex flex-wrap items-center gap-1.5 rounded-xl bg-gray-100/70 px-3 py-1.5 text-xs text-gray-600"
                                >
                                    <span>
                                        Messages from blocked users or servers
                                        are hidden.
                                    </span>
                                    {onShowBlockedUsers && (
                                        <TextButtonUI
                                            size="xs"
                                            onClick={onShowBlockedUsers}
                                        >
                                            Manage blocked
                                        </TextButtonUI>
                                    )}
                                </div>
                            )}

                            {hideAgents && (
                                <div
                                    role="status"
                                    className="flex flex-wrap items-center gap-1.5 rounded-xl bg-gray-100/70 px-3 py-1.5 text-xs text-gray-600"
                                >
                                    <span>
                                        Agent artifacts hidden in this room —
                                    </span>
                                    <TextButtonUI
                                        size="xs"
                                        onClick={() =>
                                            handleToggleHideAgents(false)
                                        }
                                    >
                                        Show
                                    </TextButtonUI>
                                </div>
                            )}

                            {entries.length === 0 &&
                            visibleAgentNotices.length === 0 ? (
                                <div className="py-10">
                                    <EmptyState
                                        icon={
                                            <MessageSquare className="text-gray-400" />
                                        }
                                        title="No messages yet"
                                        description="Send an encrypted message to start the conversation."
                                    />
                                </div>
                            ) : visibleEntries.length === 0 &&
                              visibleAgentNotices.length === 0 ? null : (
                                <>
                                    {visibleEntries.map((entry, index) => {
                                        const currentDay = dayKey(entry.ts);
                                        const prevDay =
                                            index > 0
                                                ? dayKey(
                                                      visibleEntries[index - 1]
                                                          .ts,
                                                  )
                                                : null;
                                        const showSeparator =
                                            currentDay !== null &&
                                            currentDay !== prevDay &&
                                            entry.ts !== null;
                                        const entryReplyTo:
                                            | EmbedReplyRef
                                            | undefined =
                                            entry.state.s === "decrypted" &&
                                            entry.state.content.kind === "text"
                                                ? entry.state.content.replyTo
                                                : entry.state.s === "pending" ||
                                                    entry.state.s === "sent" ||
                                                    entry.state.s === "failed"
                                                  ? entry.state.replyTo
                                                  : undefined;
                                        const replyTargetLabel = entryReplyTo
                                            ? (embedLabels.get(
                                                  entryReplyTo.eventId,
                                              ) ?? null)
                                            : null;

                                        return (
                                            <div
                                                key={entry.key}
                                                className="flex flex-col gap-3"
                                            >
                                                {showSeparator &&
                                                    entry.ts !== null && (
                                                        <div className="my-1 flex items-center gap-3 text-[11px] text-gray-500">
                                                            <span className="h-px flex-1 bg-gray-200/80" />
                                                            <span>
                                                                {formatDaySeparator(
                                                                    entry.ts,
                                                                )}
                                                            </span>
                                                            <span className="h-px flex-1 bg-gray-200/80" />
                                                        </div>
                                                    )}
                                                <MessageItem
                                                    entry={entry}
                                                    ownUserId={ownUserId}
                                                    members={members}
                                                    roomAgents={room.agents}
                                                    resolveArtifactEmbed={
                                                        resolveArtifactEmbed
                                                    }
                                                    embedOriginConfig={
                                                        embedOriginConfig
                                                    }
                                                    replyTargetLabel={
                                                        replyTargetLabel
                                                    }
                                                    onReplyToEmbed={
                                                        room.membership ===
                                                        "join"
                                                            ? (target) =>
                                                                  setReplyState(
                                                                      {
                                                                          roomId: room.roomId,
                                                                          target,
                                                                      },
                                                                  )
                                                            : undefined
                                                    }
                                                    onRetrySend={onRetrySend}
                                                    onDiscardSend={onDiscardSend}
                                                    onReviewIdentityChange={
                                                        onShowIdentityDetails
                                                    }
                                                    onReportTarget={
                                                        safetyActions
                                                            ? (target) =>
                                                                  setReportTarget(
                                                                      {
                                                                          ...target,
                                                                          roomId: room.roomId,
                                                                      },
                                                                  )
                                                            : undefined
                                                    }
                                                    onShareContext={
                                                        room.membership ===
                                                        "join"
                                                            ? (target) =>
                                                                  setShareTarget(
                                                                      target,
                                                                  )
                                                            : undefined
                                                    }
                                                />
                                            </div>
                                        );
                                    })}
                                    {visibleAgentNotices.map((notice, idx) => (
                                        <div
                                            key={`${notice.key}:${idx}`}
                                            className="flex items-start gap-2 rounded-xl px-3 py-2 text-xs text-gray-500"
                                        >
                                            <Bot
                                                aria-hidden="true"
                                                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                            />
                                            <span className="min-w-0 [overflow-wrap:anywhere]">
                                                {notice.text}
                                            </span>
                                        </div>
                                    ))}
                                </>
                            )}
                        </div>
                    )}
                </div>

                {showScrollBottom && (
                    <div
                        className={cn(
                            "pointer-events-none absolute right-5 bottom-4",
                            membersOpen && "hidden md:block",
                        )}
                    >
                        <GlassIconButtonUI
                            aria-label="Scroll to latest messages"
                            onClick={scrollToBottom}
                            className={cn(
                                "pointer-events-auto h-8 w-8",
                                LIQUID_GLASS_TRANSLUCENT_ACTION_CLASS,
                            )}
                        >
                            <ArrowDown
                                aria-hidden="true"
                                className="h-4 w-4"
                            />
                        </GlassIconButtonUI>
                    </div>
                )}

                {membersOpen && (
                    <aside
                        aria-label="Room members"
                        className="w-full shrink-0 overflow-y-auto p-3 md:w-64 md:border-l md:border-gray-200"
                    >
                        <div className="mb-2 flex items-center justify-between gap-2">
                            <h3 className="text-xs font-semibold text-gray-500">
                                Members ({humanMembers.length})
                            </h3>
                            {!isDirect && onInviteMember && (
                                <TextButtonUI
                                    size="sm"
                                    onClick={() => onInviteMember(room.roomId)}
                                >
                                    <UserPlus
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5"
                                    />
                                    Invite
                                </TextButtonUI>
                            )}
                        </div>
                        <ul className="space-y-2">
                            {humanMembers.map((member) => {
                                const identity =
                                    memberIdentity[member.userId] ??
                                    "unverified";
                                return (
                                    <li
                                        key={member.userId}
                                        className="flex flex-col gap-0.5 rounded-lg p-2 text-xs"
                                    >
                                        {member.displayName && (
                                            <span className="font-medium text-gray-900 [overflow-wrap:anywhere]">
                                                {member.displayName}
                                            </span>
                                        )}
                                        <span className="text-gray-700 [overflow-wrap:anywhere]">
                                            {member.userId}
                                        </span>
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <span className="flex items-center gap-1 text-[11px] text-gray-500">
                                                {identity === "verified" ? (
                                                    <>
                                                        <CheckCircle2
                                                            aria-hidden="true"
                                                            className="h-3 w-3 shrink-0 text-gray-600"
                                                        />
                                                        <span>Verified</span>
                                                    </>
                                                ) : identity === "changed" ? (
                                                    <>
                                                        <ShieldAlert
                                                            aria-hidden="true"
                                                            className="h-3 w-3 shrink-0 text-red-700"
                                                        />
                                                        <span className="text-red-700">
                                                            Identity changed
                                                        </span>
                                                    </>
                                                ) : (
                                                    <span>Not verified</span>
                                                )}
                                            </span>
                                            {member.userId !== ownUserId &&
                                                member.membership === "join" &&
                                                (identity === "changed" ? (
                                                    onShowIdentityDetails && (
                                                        <TextButtonUI
                                                            size="xs"
                                                            onClick={() =>
                                                                onShowIdentityDetails([
                                                                    member.userId,
                                                                ])
                                                            }
                                                        >
                                                            Details
                                                        </TextButtonUI>
                                                    )
                                                ) : identity === "unverified" ? (
                                                    onVerifyMember && (
                                                        <TextButtonUI
                                                            size="xs"
                                                            onClick={() =>
                                                                onVerifyMember(
                                                                    member.userId,
                                                                )
                                                            }
                                                        >
                                                            Verify
                                                        </TextButtonUI>
                                                    )
                                                ) : null)}
                                        </div>
                                        {member.userId !== ownUserId &&
                                            safetyActions && (
                                                <div className="flex flex-wrap items-center gap-2 pt-1">
                                                    {isSenderBlocked(
                                                        member.userId,
                                                        blocks,
                                                    ) && (
                                                        <span className="text-[11px] text-gray-500">
                                                            Blocked
                                                        </span>
                                                    )}
                                                    <TextButtonUI
                                                        size="xs"
                                                        onClick={() =>
                                                            setReportTarget({
                                                                targetKind:
                                                                    "user",
                                                                roomId: room.roomId,
                                                                reportedMatrixUserId:
                                                                    member.userId,
                                                                reportedDisplayName:
                                                                    member.displayName,
                                                            })
                                                        }
                                                    >
                                                        Report
                                                    </TextButtonUI>
                                                    <TextButtonUI
                                                        size="xs"
                                                        onClick={() => {
                                                            setBlockError(null);
                                                            setPendingBlock({
                                                                blockKind:
                                                                    "user",
                                                                target: member.userId,
                                                                label:
                                                                    member.displayName ||
                                                                    member.userId,
                                                            });
                                                        }}
                                                    >
                                                        Block user
                                                    </TextButtonUI>
                                                    {isFederatedId(
                                                        ownUserId,
                                                        member.userId,
                                                    ) &&
                                                        (() => {
                                                            const server =
                                                                extractMatrixServer(
                                                                    member.userId,
                                                                );
                                                            if (!server) {
                                                                return null;
                                                            }
                                                            return (
                                                                <TextButtonUI
                                                                    size="xs"
                                                                    onClick={() => {
                                                                        setBlockError(
                                                                            null,
                                                                        );
                                                                        setPendingBlock(
                                                                            {
                                                                                blockKind:
                                                                                    "server",
                                                                                target: server,
                                                                                label: server,
                                                                            },
                                                                        );
                                                                    }}
                                                                >
                                                                    Block server
                                                                </TextButtonUI>
                                                            );
                                                        })()}
                                                </div>
                                            )}
                                    </li>
                                );
                            })}
                        </ul>

                        <AgentsSection
                            roomId={room.roomId}
                            defaultRoomLabel={
                                isDirect
                                    ? otherDisplayName || "Direct message"
                                    : title
                            }
                            isDirect={isDirect}
                            summary={agentSummary}
                            hideAgents={hideAgents}
                            onToggleHideAgents={handleToggleHideAgents}
                            agentActions={agentActions}
                            acceptingAgentIdentityId={acceptingAgentId}
                            onAcceptAgentIdentityChange={
                                onAcceptAgentIdentityChange
                                    ? handleAcceptAgentIdentity
                                    : undefined
                            }
                        />
                    </aside>
                )}
            </div>

            <MessageComposer
                room={room}
                status={status}
                draft={draft}
                onDraftChange={onDraftChange}
                onSend={onSend}
                replyTarget={replyTarget}
                onCancelReply={() => setReplyState(null)}
                identityChangePaused={mergedIdentityChanged.length > 0}
            />

            <ConfirmPopup
                open={leaveConfirmOpen}
                title="Leave room?"
                message={
                    leaveError ? (
                        <span role="alert" className="text-red-700">
                            {leaveError}
                        </span>
                    ) : (
                        "You will stop receiving new messages from this room. Past messages on this browser remain hidden unless you rejoin and receive new ones."
                    )
                }
                confirmLabel="Leave room"
                confirmVariant="danger"
                confirmStatus={leaving ? "loading" : "idle"}
                onConfirm={() => {
                    if (leaving) return;
                    if (!onLeaveRoom) {
                        setLeaveConfirmOpen(false);
                        return;
                    }
                    setLeaving(true);
                    setLeaveError(null);
                    void Promise.resolve(onLeaveRoom(room.roomId))
                        .then((res) => {
                            if (res && "ok" in res && !res.ok) {
                                setLeaveError(res.message);
                                return;
                            }
                            setLeaveConfirmOpen(false);
                        })
                        .catch(() => {
                            setLeaveError(
                                "Could not leave this room. Please try again.",
                            );
                        })
                        .finally(() => {
                            setLeaving(false);
                        });
                }}
                onCancel={() => {
                    if (leaving) return;
                    setLeaveError(null);
                    setLeaveConfirmOpen(false);
                }}
            />

            <ConfirmPopup
                open={pendingBlock !== null}
                title={
                    pendingBlock?.blockKind === "server"
                        ? "Block server?"
                        : "Block user?"
                }
                message={
                    blockError ? (
                        <span
                            role="alert"
                            className="block rounded-lg bg-red-50 px-2.5 py-1.5 text-red-700 [overflow-wrap:anywhere]"
                        >
                            {blockError}
                        </span>
                    ) : pendingBlock?.blockKind === "server" ? (
                        `Messages, embeds, and invites from anyone on ${pendingBlock.label} will be hidden immediately.`
                    ) : pendingBlock ? (
                        `Messages, embeds, and invites from ${pendingBlock.label} will be hidden immediately.`
                    ) : undefined
                }
                confirmLabel={
                    pendingBlock?.blockKind === "server"
                        ? "Block server"
                        : "Block user"
                }
                confirmVariant="danger"
                confirmStatus={blocking ? "loading" : "idle"}
                onConfirm={() => void handleConfirmBlock()}
                onCancel={() => {
                    if (blocking) return;
                    setBlockError(null);
                    setPendingBlock(null);
                }}
            />

            {safetyActions && (
                <ReportModal
                    open={reportTarget !== null}
                    target={reportTarget}
                    onClose={() => setReportTarget(null)}
                    onSubmitReport={(request, signal) =>
                        safetyActions.submitReport(request, signal)
                    }
                />
            )}

            <ShareContextModal
                open={shareTarget !== null}
                target={shareTarget}
                blockedReason={shareBlockedReason}
                onClose={() => setShareTarget(null)}
                onSendRoomNotice={(notice) => onSend(notice)}
            />
        </section>
    );
}

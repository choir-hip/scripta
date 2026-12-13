"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
    AlertTriangle,
    ArrowDown,
    ArrowLeft,
    CheckCircle2,
    Lock,
    MessageSquare,
    MoreHorizontal,
    ShieldAlert,
    UserPlus,
    Users,
} from "lucide-react";
import type { RoomActionResult } from "@/app/lib/chat/roomActions";
import type {
    MemberState,
    RoomSummary,
    SyncStatus,
    TimelineEntry,
    TimelineView,
} from "@/app/lib/chat/model";
import type { SendRefusal } from "@/app/lib/chat/client";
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
import { MessageComposer } from "./MessageComposer";
import { MessageItem } from "./MessageItem";
import { StatusBanners } from "./StatusBanners";
import {
    encryptionStateMessage,
    formatDaySeparator,
    roomDisplayTitle,
    roomOtherMemberName,
} from "./messages";
import type { ArtifactEmbedResolver, MemberIdentityStatus } from "./types";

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
    resolveArtifactEmbed?: ArtifactEmbedResolver;
    timelineLoading?: boolean;
}

function dayKey(ts: number | null): string | null {
    if (ts === null || !Number.isFinite(ts)) return null;
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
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
    resolveArtifactEmbed,
    timelineLoading = false,
}: RoomViewProps) {
    const [membersOpen, setMembersOpen] = useState(false);
    const [loadingOlder, setLoadingOlder] = useState(false);
    const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
    const [leaving, setLeaving] = useState(false);
    const [leaveError, setLeaveError] = useState<string | null>(null);
    const [scrollBottomRoomId, setScrollBottomRoomId] = useState<string | null>(
        null,
    );
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const nearBottomRef = useRef(true);
    const prevRoomIdRef = useRef(room.roomId);
    const showScrollBottom = scrollBottomRoomId === room.roomId;

    const isDirect = room.directWith !== null;
    const otherDisplayName = roomOtherMemberName(room, members);
    const title = roomDisplayTitle(room);
    const memberCount = room.joinedCount ?? members.length;
    const entries = useMemo(() => timeline?.entries ?? [], [timeline]);

    const mergedIdentityChanged = useMemo(() => {
        const set = new Set(identityChangedUsers);
        for (const u of failedIdentityUsers(entries)) set.add(u);
        return [...set];
    }, [identityChangedUsers, entries]);

    const encryptionMessage = encryptionStateMessage(room.encryption);
    const isEncrypted = room.encryption.status === "hybrid";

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
                        <div className="flex flex-col gap-3">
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

                            {entries.length === 0 ? (
                                <div className="py-10">
                                    <EmptyState
                                        icon={
                                            <MessageSquare className="text-gray-400" />
                                        }
                                        title="No messages yet"
                                        description="Send an encrypted message to start the conversation."
                                    />
                                </div>
                            ) : (
                                entries.map((entry, index) => {
                                    const currentDay = dayKey(entry.ts);
                                    const prevDay =
                                        index > 0
                                            ? dayKey(entries[index - 1].ts)
                                            : null;
                                    const showSeparator =
                                        currentDay !== null &&
                                        currentDay !== prevDay &&
                                        entry.ts !== null;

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
                                                resolveArtifactEmbed={
                                                    resolveArtifactEmbed
                                                }
                                                onRetrySend={onRetrySend}
                                                onDiscardSend={onDiscardSend}
                                                onReviewIdentityChange={
                                                    onShowIdentityDetails
                                                }
                                            />
                                        </div>
                                    );
                                })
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
                                Members ({members.length})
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
                            {members.map((member) => {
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
                                    </li>
                                );
                            })}
                        </ul>
                    </aside>
                )}
            </div>

            <MessageComposer
                room={room}
                status={status}
                draft={draft}
                onDraftChange={onDraftChange}
                onSend={onSend}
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
        </section>
    );
}

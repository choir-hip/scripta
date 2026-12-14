"use client";

import { useMemo, useState } from "react";
import type { SafetyBlockEntry } from "@mike/contracts";
import {
    Lock,
    MessageSquare,
    MoreHorizontal,
    SquarePen,
    Users,
} from "lucide-react";
import type { MemberState, RoomSummary, SyncStatus } from "@/app/lib/chat/model";
import { isInviteBlocked } from "@/app/lib/chat/safetyActions";
import { SearchBar } from "@/app/components/ui/search-bar";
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
    LIQUID_GLASS_HOVER_CLASS,
    LIQUID_GLASS_SELECTED_CLASS,
} from "@/app/components/ui/liquid-surface";
import { GlassIconButtonUI } from "@/shared/ui/GlassIconButtonUI";
import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { cn } from "@/app/lib/utils";
import { InviteCard } from "./InviteCard";
import {
    formatRoomTimestamp,
    roomDisplayTitle,
    roomOtherMemberName,
} from "./messages";

interface RoomListProps {
    rooms: readonly RoomSummary[];
    membersByRoom: (roomId: string) => readonly MemberState[];
    selectedRoomId: string | null;
    status: SyncStatus;
    loading?: boolean;
    onSelectRoom: (roomId: string) => void;
    onNewChat?: () => void;
    onAcceptInvite?: (roomId: string) => void;
    onDeclineInvite?: (roomId: string) => void;
    inviteBusy?: Readonly<Record<string, "accept" | "decline">>;
    inviteErrors?: Readonly<Record<string, string>>;
    onShowDevices?: () => void;
    onShowAgentGrants?: () => void;
    onShowBlockedUsers?: () => void;
    onShowHelp?: () => void;
    blockedEntries?: readonly SafetyBlockEntry[];
    mutedRoomIds?: ReadonlySet<string>;
}

export function RoomList({
    rooms,
    membersByRoom,
    selectedRoomId,
    status,
    loading = false,
    onSelectRoom,
    onNewChat,
    onAcceptInvite,
    onDeclineInvite,
    inviteBusy,
    inviteErrors,
    onShowDevices,
    onShowAgentGrants,
    onShowBlockedUsers,
    onShowHelp,
    blockedEntries = [],
    mutedRoomIds,
}: RoomListProps) {
    const [query, setQuery] = useState("");
    const normalizedQuery = query.trim().toLowerCase();

    const { invites, joined } = useMemo(() => {
        const inviteList: RoomSummary[] = [];
        const joinedList: RoomSummary[] = [];
        for (const room of rooms) {
            if (room.membership === "invite") {
                if (isInviteBlocked(room, blockedEntries)) continue;
                if (normalizedQuery) {
                    const hay = `${room.invite?.inviter ?? ""} ${room.invite?.inviterDisplayName ?? ""}`.toLowerCase();
                    if (!hay.includes(normalizedQuery)) continue;
                }
                inviteList.push(room);
            } else if (room.membership === "join") {
                if (normalizedQuery) {
                    const members = membersByRoom(room.roomId);
                    const otherName = roomOtherMemberName(room, members) ?? "";
                    const title = roomDisplayTitle(room);
                    const hay = `${title} ${otherName} ${room.directWith ?? ""}`.toLowerCase();
                    if (!hay.includes(normalizedQuery)) continue;
                }
                joinedList.push(room);
            }
        }
        return { invites: inviteList, joined: joinedList };
    }, [rooms, membersByRoom, normalizedQuery, blockedEntries]);

    return (
        <aside
            aria-label="Conversations"
            className="flex h-full min-h-0 flex-col border-b border-gray-200 md:border-r md:border-b-0"
        >
            <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-3 pb-2">
                <h1 className="font-serif text-xl font-medium text-gray-900">
                    Chat
                </h1>
                <div className="flex items-center gap-1.5">
                    {onNewChat && (
                        <GlassIconButtonUI
                            aria-label="New chat"
                            title="New chat"
                            onClick={onNewChat}
                        >
                            <SquarePen
                                aria-hidden="true"
                                className="h-3.5 w-3.5"
                            />
                        </GlassIconButtonUI>
                    )}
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
                            <LiquidDropdownItem asChild>
                                <a
                                    href="/licences/chat-crypto/THIRD-PARTY-NOTICES.txt"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                >
                                    Open-source licences
                                </a>
                            </LiquidDropdownItem>
                        </LiquidDropdownContent>
                    </DropdownMenu>
                </div>
            </div>

            <div className="shrink-0 px-3 pb-2">
                <SearchBar
                    size="sm"
                    value={query}
                    onValueChange={setQuery}
                    label="Filter conversations"
                    placeholder="Search conversations…"
                />
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {loading ? (
                    <div
                        role="status"
                        aria-label="Loading conversations"
                        className="space-y-2 px-1 py-1"
                    >
                        {["w-3/4", "w-3/5", "w-4/5", "w-2/3"].map(
                            (widthClass, idx) => (
                                <div
                                    key={idx}
                                    className="flex items-start gap-2.5 rounded-xl px-2.5 py-2"
                                >
                                    <SkeletonLine className="mt-0.5 h-6 w-6 shrink-0 rounded-lg" />
                                    <div className="min-w-0 flex-1 space-y-1.5">
                                        <div className="flex items-center justify-between gap-2">
                                            <SkeletonLine className="h-3.5 w-1/2" />
                                            <SkeletonLine className="h-2.5 w-10" />
                                        </div>
                                        <SkeletonLine
                                            className={cn("h-2.5", widthClass)}
                                        />
                                    </div>
                                </div>
                            ),
                        )}
                    </div>
                ) : (
                    <div className="flex flex-col gap-3">
                        {invites.length > 0 && (
                            <section aria-label="Invites" className="space-y-2 px-1">
                                <h2 className="px-1 text-xs font-semibold text-gray-500">
                                    Invites
                                </h2>
                                <div className="space-y-2">
                                    {invites.map((inviteRoom) => (
                                        <InviteCard
                                            key={inviteRoom.roomId}
                                            room={inviteRoom}
                                            onAccept={onAcceptInvite}
                                            onDecline={onDeclineInvite}
                                            busyAction={
                                                inviteBusy?.[inviteRoom.roomId] ??
                                                null
                                            }
                                            error={
                                                inviteErrors?.[inviteRoom.roomId] ??
                                                null
                                            }
                                        />
                                    ))}
                                </div>
                            </section>
                        )}

                        {joined.length > 0 ? (
                            <section aria-label="Rooms" className="space-y-1">
                                {invites.length > 0 && (
                                    <h2 className="px-2 text-xs font-semibold text-gray-500">
                                        Rooms
                                    </h2>
                                )}
                                {joined.map((room) => {
                                    const isSelected =
                                        selectedRoomId === room.roomId;
                                    const isDirect = room.directWith !== null;
                                    const members = membersByRoom(room.roomId);
                                    const otherName = roomOtherMemberName(
                                        room,
                                        members,
                                    );
                                    const title = roomDisplayTitle(room);
                                    const timeLabel = formatRoomTimestamp(
                                        room.lastActivityTs,
                                    );
                                    const unreadCount = room.unread.local;
                                    const hasHint =
                                        unreadCount === 0 &&
                                        (room.unread.serverHint ?? 0) > 0;
                                    const isMuted = Boolean(
                                        mutedRoomIds?.has(room.roomId),
                                    );

                                    return (
                                        <button
                                            key={room.roomId}
                                            type="button"
                                            aria-current={
                                                isSelected ? "page" : undefined
                                            }
                                            onClick={() =>
                                                onSelectRoom(room.roomId)
                                            }
                                            className={cn(
                                                "flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2",
                                                isSelected
                                                    ? `${LIQUID_GLASS_SELECTED_CLASS} text-gray-900`
                                                    : `text-gray-700 ${LIQUID_GLASS_HOVER_CLASS}`,
                                            )}
                                        >
                                            <span
                                                aria-hidden="true"
                                                className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-gray-600"
                                            >
                                                {isDirect ? (
                                                    <Lock className="h-3.5 w-3.5" />
                                                ) : (
                                                    <Users className="h-3.5 w-3.5" />
                                                )}
                                            </span>
                                            <div className="min-w-0 flex-1 space-y-0.5">
                                                <div className="flex items-start justify-between gap-2">
                                                    <span className="min-w-0 flex-1 text-xs font-medium text-gray-900 [overflow-wrap:anywhere]">
                                                        {isDirect && otherName
                                                            ? otherName
                                                            : title}
                                                    </span>
                                                    {timeLabel && (
                                                        <span className="shrink-0 text-[11px] text-gray-500">
                                                            {timeLabel}
                                                        </span>
                                                    )}
                                                </div>
                                                {isDirect && otherName && (
                                                    <p className="min-w-0 text-xs text-gray-600 [overflow-wrap:anywhere]">
                                                        {room.directWith}
                                                    </p>
                                                )}
                                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-500">
                                                    <span>
                                                        {isDirect
                                                            ? "Direct message"
                                                            : `${room.joinedCount ?? members.length} members`}
                                                        {isMuted ? " · Muted" : ""}
                                                    </span>
                                                    {unreadCount > 0 ? (
                                                        <span
                                                            aria-label={`${unreadCount} unread messages`}
                                                            className="font-semibold text-blue-700"
                                                        >
                                                            {unreadCount} unread
                                                        </span>
                                                    ) : hasHint ? (
                                                        <span className="text-gray-500">
                                                            New activity
                                                        </span>
                                                    ) : null}
                                                </div>
                                            </div>
                                        </button>
                                    );
                                })}
                            </section>
                        ) : (
                            invites.length === 0 && (
                                <div className="px-2 py-6">
                                    <EmptyState
                                        icon={
                                            <MessageSquare className="text-gray-400" />
                                        }
                                        title={
                                            normalizedQuery
                                                ? "No matching conversations"
                                                : "No conversations yet"
                                        }
                                        description={
                                            normalizedQuery
                                                ? "Try searching by another name or full chat address."
                                                : "Encrypted direct messages and group rooms will appear here."
                                        }
                                    />
                                </div>
                            )
                        )}

                        {(status.roomsNotShown > 0 ||
                            status.invitesNotShown > 0) && (
                            <div className="space-y-1 px-2 pt-2 text-xs text-gray-500">
                                {status.roomsNotShown > 0 && (
                                    <p>
                                        {status.roomsNotShown} more rooms are not
                                        shown.
                                    </p>
                                )}
                                {status.invitesNotShown > 0 && (
                                    <p>
                                        {status.invitesNotShown} more invites are
                                        not shown.
                                    </p>
                                )}
                            </div>
                        )}
                    </div>
                )}
            </div>
        </aside>
    );
}

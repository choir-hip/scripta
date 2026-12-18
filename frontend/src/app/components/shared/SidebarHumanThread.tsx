"use client";

import { Lock, MessageSquare, UserPlus, Users } from "lucide-react";
import { serverOfId } from "@/app/lib/chat/roomActions";
import type { MemberState, RoomSummary } from "@/app/lib/chat/model";
import {
    formatRoomTimestamp,
    roomDisplayTitle,
    roomOtherMemberName,
} from "@/app/components/directchat/messages";
import {
    LIQUID_GLASS_HOVER_CLASS,
    LIQUID_GLASS_SELECTED_CLASS,
} from "@/app/components/ui/liquid-surface";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { cn } from "@/app/lib/utils";

interface SidebarHumanThreadProps {
    room: RoomSummary;
    members: readonly MemberState[];
    isActive: boolean;
    busyAction?: "accept" | "decline" | null;
    error?: string | null;
    isMuted?: boolean;
    onSelect: () => void;
    onAccept?: () => void;
    onDecline?: () => void;
}

/** A human chat room or invite in the same left-sidebar thread list as assistant threads. */
export function SidebarHumanThread({
    room,
    members,
    isActive,
    busyAction = null,
    error = null,
    isMuted = false,
    onSelect,
    onAccept,
    onDecline,
}: SidebarHumanThreadProps) {
    if (room.membership === "invite") {
        const invite = room.invite;
        const inviter = invite?.inviterDisplayName ?? invite?.inviter ?? "Unknown sender";
        const inviterServer = invite?.inviter ? serverOfId(invite.inviter) : null;
        return (
            <div className="space-y-1 rounded-xl px-2.5 py-2 text-xs">
                <button
                    type="button"
                    onClick={onSelect}
                    aria-current={isActive ? "page" : undefined}
                    className="flex w-full items-start gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2"
                >
                    <UserPlus aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-500" />
                    <span className="min-w-0 flex-1">
                        <span className="block text-[11px] text-gray-500">
                            {invite?.isDirect ? "Direct message invite" : "Group invite"}
                        </span>
                        <span className="block font-medium text-gray-800 [overflow-wrap:anywhere]">
                            {inviter}
                        </span>
                        {invite?.inviter && invite.inviter !== inviter && (
                            <span className="block text-[11px] text-gray-500 [overflow-wrap:anywhere]">
                                {invite.inviter}
                            </span>
                        )}
                        {inviterServer && (
                            <span className="block text-[11px] text-gray-500 [overflow-wrap:anywhere]">
                                Server: {inviterServer}
                            </span>
                        )}
                    </span>
                </button>
                {error && (
                    <p role="alert" className="text-[11px] text-red-700 [overflow-wrap:anywhere]">
                        {error}
                    </p>
                )}
                {(onAccept || onDecline) && (
                    <div className="flex items-center gap-1.5 pl-5.5">
                        {onAccept && (
                            <PillButtonUI
                                tone="black"
                                size="xs"
                                loading={busyAction === "accept"}
                                disabled={busyAction !== null}
                                onClick={onAccept}
                            >
                                Accept
                            </PillButtonUI>
                        )}
                        {onDecline && (
                            <TextButtonUI
                                size="xs"
                                loading={busyAction === "decline"}
                                disabled={busyAction !== null}
                                onClick={onDecline}
                            >
                                Decline
                            </TextButtonUI>
                        )}
                    </div>
                )}
            </div>
        );
    }

    const isDirect = room.directWith !== null;
    const otherName = roomOtherMemberName(room, members);
    const title = isDirect && otherName ? otherName : roomDisplayTitle(room);
    const timeLabel = formatRoomTimestamp(room.lastActivityTs);
    const unread = room.unread.local;
    const hasHint = unread === 0 && (room.unread.serverHint ?? 0) > 0;

    return (
        <button
            type="button"
            onClick={onSelect}
            aria-current={isActive ? "page" : undefined}
            title={isDirect ? room.directWith ?? title : title}
            className={cn(
                "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2",
                isActive
                    ? `${LIQUID_GLASS_SELECTED_CLASS} text-gray-900`
                    : `text-gray-700 ${LIQUID_GLASS_HOVER_CLASS}`,
            )}
        >
            {isDirect ? (
                <Lock aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-gray-500" />
            ) : (
                <Users aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-gray-500" />
            )}
            <span className="min-w-0 flex-1 truncate font-medium">
                {title}
            </span>
            {isMuted && (
                <span className="shrink-0 text-[10px] text-gray-500">· Muted</span>
            )}
            {unread > 0 ? (
                <span
                    aria-label={`${unread} unread messages`}
                    className="shrink-0 rounded-full bg-blue-600 px-1.5 text-[10px] font-semibold text-white"
                >
                    {unread}
                </span>
            ) : hasHint ? (
                <MessageSquare aria-label="New activity" className="h-3 w-3 shrink-0 text-gray-500" />
            ) : timeLabel ? (
                <span className="shrink-0 text-[10px] text-gray-400">{timeLabel}</span>
            ) : null}
        </button>
    );
}

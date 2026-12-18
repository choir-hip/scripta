"use client";

import { Lock, UserPlus, X } from "lucide-react";
import type { MemberState, RoomSummary } from "@/app/lib/chat/model";
import {
    LIQUID_GLASS_FLAT_CLASS,
    LIQUID_GLASS_FLOAT_CLASS,
} from "@/app/components/ui/liquid-surface";
import { GlassIconButtonUI } from "@/shared/ui/GlassIconButtonUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { cn } from "@/app/lib/utils";
import { roomDisplayTitle, roomOtherMemberName } from "./messages";
import type { MemberIdentityStatus } from "./types";

interface ChatRoomPanelProps {
    room: RoomSummary;
    members: readonly MemberState[];
    ownUserId: string;
    memberIdentity?: Readonly<Record<string, MemberIdentityStatus>>;
    onClose: () => void;
    onInviteMember?: () => void;
}

function identityLabel(status: MemberIdentityStatus | undefined): string {
    if (status === "verified") return "Verified";
    if (status === "changed") return "Security key changed";
    if (status === "unverified") return "Not verified";
    return "";
}

/**
 * Human chat's right side panel, using the same floating glass panel frame
 * and responsive slide behavior as the Assistant document side panel.
 */
export function ChatRoomPanel({
    room,
    members,
    ownUserId,
    memberIdentity,
    onClose,
    onInviteMember,
}: ChatRoomPanelProps) {
    const isDirect = room.directWith !== null;
    const otherName = roomOtherMemberName(room, members);
    const title = isDirect && otherName ? otherName : roomDisplayTitle(room);
    const identityName = (userId: string) =>
        members.find((member) => member.userId === userId)?.displayName ?? null;

    return (
        <div
            data-swipe-scope="chat-room-panel"
            className="fixed inset-0 z-40 flex justify-center outline-none p-3 max-md:pt-[calc(env(safe-area-inset-top,0px)+0.75rem)] max-md:pb-[calc(env(safe-area-inset-bottom,0px)+0.75rem)] md:relative md:inset-auto md:z-auto md:my-3 md:mr-3 md:block md:h-[calc(100%-1.5rem)] md:w-80 md:shrink-0 md:p-0"
        >
            <div
                className={cn(
                    "flex h-full min-h-0 w-full flex-col overflow-hidden rounded-2xl",
                    LIQUID_GLASS_FLOAT_CLASS,
                )}
            >
                <header className="flex shrink-0 items-center justify-between gap-2 border-b border-gray-200/70 px-4 py-3">
                    <h2 className="font-serif text-base font-medium text-gray-900">
                        Room details
                    </h2>
                    <GlassIconButtonUI
                        aria-label="Close room details"
                        onClick={onClose}
                    >
                        <X aria-hidden="true" className="h-3.5 w-3.5" />
                    </GlassIconButtonUI>
                </header>

                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
                    <section className="space-y-1">
                        <p className="text-xs text-gray-500">
                            {isDirect ? "Direct message" : "Group room"}
                        </p>
                        <h3 className="text-sm font-semibold text-gray-900 [overflow-wrap:anywhere]">
                            {title}
                        </h3>
                        {isDirect && room.directWith && (
                            <p className="text-xs text-gray-600 [overflow-wrap:anywhere]">
                                {room.directWith}
                            </p>
                        )}
                        <p className="flex items-center gap-1.5 pt-1 text-xs text-gray-600">
                            <Lock aria-hidden="true" className="h-3 w-3 shrink-0" />
                            Messages in this room are end-to-end encrypted.
                        </p>
                    </section>

                    <section aria-label="Room members" className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                            <h3 className="text-xs font-semibold text-gray-500">
                                Members ({members.length})
                            </h3>
                            {!isDirect && onInviteMember && (
                                <PillButtonUI
                                    type="button"
                                    tone="black"
                                    size="xs"
                                    onClick={onInviteMember}
                                >
                                    <UserPlus
                                        aria-hidden="true"
                                        className="mr-1 h-3 w-3"
                                    />
                                    Invite
                                </PillButtonUI>
                            )}
                        </div>
                        <ul className="space-y-1.5">
                            {members.map((member) => {
                                const label =
                                    identityName(member.userId) ??
                                    member.displayName;
                                const identity = identityLabel(
                                    memberIdentity?.[member.userId],
                                );
                                return (
                                    <li
                                        key={member.userId}
                                        className={cn(
                                            "rounded-xl px-3 py-2",
                                            LIQUID_GLASS_FLAT_CLASS,
                                        )}
                                    >
                                        {label && (
                                            <p className="text-xs font-medium text-gray-900 [overflow-wrap:anywhere]">
                                                {label}
                                                {member.userId === ownUserId
                                                    ? " (you)"
                                                    : ""}
                                            </p>
                                        )}
                                        <p className="text-xs text-gray-600 [overflow-wrap:anywhere]">
                                            {member.userId}
                                        </p>
                                        {identity && (
                                            <p className="pt-0.5 text-[11px] text-gray-500">
                                                {identity}
                                            </p>
                                        )}
                                    </li>
                                );
                            })}
                        </ul>
                    </section>
                </div>
            </div>
        </div>
    );
}

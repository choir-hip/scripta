"use client";

import { UserPlus } from "lucide-react";
import type { RoomSummary } from "@/app/lib/chat/model";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";

interface InviteCardProps {
    room: RoomSummary;
    onAccept?: (roomId: string) => void;
    onDecline?: (roomId: string) => void;
}

/**
 * Consent-before-contact invite card (design D.3).
 * Shows ONLY who invited (display name and full Matrix ID) and DM vs. group;
 * never renders room topic, messages, or inviter avatar prior to acceptance.
 */
export function InviteCard({ room, onAccept, onDecline }: InviteCardProps) {
    const invite = room.invite;
    const inviterId = invite?.inviter ?? "Unknown sender";
    const inviterDisplay = invite?.inviterDisplayName;
    const kindLabel = invite?.isDirect ? "Direct message invite" : "Group invite";

    return (
        <GlassCardUI>
            <div className="flex flex-col gap-2 p-3">
                <div className="flex items-start gap-2">
                    <UserPlus
                        aria-hidden="true"
                        className="mt-0.5 h-4 w-4 shrink-0 text-gray-500"
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="text-xs text-gray-500">{kindLabel}</p>
                        {inviterDisplay && (
                            <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                {inviterDisplay}
                            </p>
                        )}
                        <p className="text-xs text-gray-700 [overflow-wrap:anywhere]">
                            {inviterId}
                        </p>
                    </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                    <PillButtonUI
                        tone="black"
                        size="xs"
                        disabled={!onAccept}
                        onClick={() => onAccept?.(room.roomId)}
                    >
                        Accept
                    </PillButtonUI>
                    <TextButtonUI
                        size="sm"
                        disabled={!onDecline}
                        onClick={() => onDecline?.(room.roomId)}
                    >
                        Decline
                    </TextButtonUI>
                </div>
            </div>
        </GlassCardUI>
    );
}

"use client";

import { useState, type FormEvent, type KeyboardEvent } from "react";
import { ArrowUp } from "lucide-react";
import type { RoomSummary, SyncStatus } from "@/app/lib/chat/model";
import type { SendRefusal } from "@/app/lib/chat/client";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { LIQUID_GLASS_TRANSLUCENT_CLASS } from "@/app/components/ui/liquid-surface";
import { cn } from "@/app/lib/utils";
import { sendRefusalMessage } from "./messages";

interface MessageComposerProps {
    room: RoomSummary;
    status: SyncStatus;
    draft: string;
    onDraftChange: (value: string) => void;
    onSend: (
        text: string,
    ) => { readonly ok: true; readonly key: string } | { readonly ok: false; readonly code: SendRefusal };
    identityChangePaused?: boolean;
}

function composerBlockedReason(
    room: RoomSummary,
    status: SyncStatus,
    identityChangePaused: boolean,
): string | null {
    if (room.membership !== "join") {
        return "You can't send messages until you join this room.";
    }
    if (room.encryption.status === "none") {
        return "This room isn't encrypted, so messages can't be sent from this app.";
    }
    if (room.encryption.status === "pending") {
        return "Checking encryption settings for this room…";
    }
    if (room.encryption.status === "unsupported") {
        return "This room uses encryption this app doesn't support.";
    }
    if (status.phase === "storage-full") {
        return "Storage on this device is full. Free some space to keep reading and sending.";
    }
    if (identityChangePaused) {
        return "Sending is paused until you accept the identity change above.";
    }
    return null;
}

/**
 * Plain-text human chat composer (design D.6 & D.7).
 * Intentionally separate from the assistant composer:
 * - `@` is completely inert (no mention picker, no autocomplete, no bot summon).
 * - Draft text lives strictly in memory; never written to browser storage.
 */
export function MessageComposer({
    room,
    status,
    draft,
    onDraftChange,
    onSend,
    identityChangePaused = false,
}: MessageComposerProps) {
    const [refusal, setRefusal] = useState<string | null>(null);
    const blockedReason = composerBlockedReason(
        room,
        status,
        identityChangePaused,
    );
    const disabled = blockedReason !== null;
    const canSubmit = !disabled && draft.trim().length > 0;

    function submit() {
        if (disabled) return;
        const result = onSend(draft);
        if (result.ok) {
            onDraftChange("");
            setRefusal(null);
        } else {
            setRefusal(sendRefusalMessage(result.code));
        }
    }

    function handleSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        submit();
    }

    function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            submit();
        }
    }

    return (
        <div className="shrink-0 px-4 pt-2 pb-4">
            {blockedReason && (
                <p className="mb-2 text-xs text-gray-600">{blockedReason}</p>
            )}
            {refusal && !blockedReason && (
                <p role="alert" className="mb-2 text-xs text-red-700">
                    {refusal}
                </p>
            )}
            <form
                onSubmit={handleSubmit}
                className={cn(
                    "flex items-end gap-2 rounded-2xl px-3 py-2",
                    LIQUID_GLASS_TRANSLUCENT_CLASS,
                )}
            >
                <textarea
                    rows={1}
                    value={draft}
                    disabled={disabled}
                    aria-label="Message"
                    placeholder={
                        disabled
                            ? "Sending unavailable"
                            : "Write a message…"
                    }
                    onChange={(event) => {
                        if (refusal) setRefusal(null);
                        onDraftChange(event.target.value);
                    }}
                    onKeyDown={handleKeyDown}
                    className="max-h-40 min-h-8 flex-1 resize-none bg-transparent py-1 text-sm text-gray-900 outline-none placeholder:text-gray-400 focus-visible:ring-2 focus-visible:ring-blue-500/40 disabled:cursor-not-allowed disabled:opacity-60"
                />
                <PillButtonUI
                    type="submit"
                    tone="black"
                    size="icon-xs"
                    disabled={!canSubmit}
                    aria-label="Send message"
                    className="h-7 w-7 shrink-0 p-0"
                >
                    <ArrowUp aria-hidden="true" className="h-3.5 w-3.5" />
                </PillButtonUI>
            </form>
            {(draft.trim().length > 0 || status.unsentAtRisk > 0) && (
                <p className="mt-1.5 text-[11px] text-gray-500">
                    {status.unsentAtRisk > 0
                        ? `${status.unsentAtRisk} message${status.unsentAtRisk === 1 ? "" : "s"} not saved yet. Leaving this page will lose unsent text.`
                        : "Unsent text stays in memory only and will be lost if you close this tab."}
                </p>
            )}
        </div>
    );
}

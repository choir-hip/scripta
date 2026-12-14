"use client";

import { ShieldAlert } from "lucide-react";
import type { AgentRefusalReason } from "@/app/lib/chat/model";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { formatRoomTimestamp } from "../messages";

export interface AgentRefusedLineProps {
    readonly reason: AgentRefusalReason;
    readonly ts?: number | null;
    readonly onReport?: () => void;
}

/**
 * Closed-vocabulary message table for refused agent/unattributed items (§D.2).
 * Never interpolates any string, URL, title, or raw reason code from the event.
 */
function agentRefusalMessage(reason: AgentRefusalReason): string {
    switch (reason) {
        case "unknown-sender":
            return "This message couldn't be linked to a verified sender device and isn't shown.";
        case "identity-changed":
            return "This agent's identity changed, so its message isn't shown.";
        case "unsigned-device":
            return "This agent device hasn't been approved, so its message isn't shown.";
        case "unknown-device":
            return "This agent device isn't recognized, so its message isn't shown.";
        case "insecure-source":
            return "This agent message came from an unverified source and isn't shown.";
        case "own-origin-url":
            return "An agent sent a link to this app, which isn't allowed here.";
        case "wrong-type":
        case "claims-agent":
        case "unknown-version":
        case "invalid-schema":
        case "content-too-large":
        case "extra-field":
        case "missing-field":
        case "invalid-kind":
        case "invalid-url":
        case "invalid-title":
        case "invalid-mime-type":
        case "invalid-version":
        case "invalid-access":
        case "invalid-size":
        case "invalid-attribution":
        case "principal-mismatch":
            return "An agent sent something this app doesn't show.";
    }
}

/**
 * Quiet plain-text system/notice line for refused agent events.
 * Zero strings, URLs, titles, or content from the refused event ever enter here.
 */
export function AgentRefusedLine({ reason, ts, onReport }: AgentRefusedLineProps) {
    const timeLabel = ts !== undefined ? formatRoomTimestamp(ts) : "";
    const message = agentRefusalMessage(reason);

    return (
        <div className="flex items-start justify-between gap-2 rounded-xl px-3 py-2 text-xs text-gray-500">
            <div className="flex min-w-0 items-start gap-2">
                <ShieldAlert
                    aria-hidden="true"
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                    {message}
                </span>
            </div>
            {(timeLabel || onReport) && (
                <div className="flex shrink-0 items-center gap-2">
                    {onReport && (
                        <TextButtonUI size="xs" onClick={onReport}>
                            Report
                        </TextButtonUI>
                    )}
                    {timeLabel && (
                        <span className="text-[11px] text-gray-400">
                            {timeLabel}
                        </span>
                    )}
                </div>
            )}
        </div>
    );
}

// Pure helpers for S6 F4 version-pinned replies to artifact embeds (§E.6):
// validates reply pins, extracts display titles/hosts from loaded embeds,
// and formats "Re: ..." / "Replying to ..." labels without ever reading
// text from the reply's own body.

import type { ArtifactEmbedContent } from "@mike/contracts";
import { own } from "../matrix/http";
import { isEventId } from "../matrix/validate";
import type { EmbedReplyRef, TimelineEntry } from "../model";
import { isObject } from "../roomState";
import { formatEmbedHost } from "./punycode";

export const MAX_PINNED_VERSION = 0x7fffffff;

export interface ReplyTargetInfo {
    readonly eventId: string;
    readonly label: string;
    readonly versionN: number | null;
}

export function isPinnedVersion(value: unknown): value is number {
    return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= 1 &&
        value <= MAX_PINNED_VERSION
    );
}

export function isValidEmbedReplyRef(value: unknown): value is EmbedReplyRef {
    if (!isObject(value)) return false;
    const eventId = own(value, "eventId");
    const pinnedVersion = own(value, "pinnedVersion");
    return (
        isEventId(eventId) &&
        (pinnedVersion === null || isPinnedVersion(pinnedVersion))
    );
}

export function embedDisplayLabel(
    embed: Pick<ArtifactEmbedContent, "title" | "url">,
): string {
    if (embed.title !== null && embed.title.length > 0) return embed.title;
    const host = formatEmbedHost(embed.url);
    return host.length > 0 ? host : "an artifact";
}

export function buildEmbedLabelIndex(
    entries: readonly TimelineEntry[],
): ReadonlyMap<string, string> {
    const labels = new Map<string, string>();
    for (const entry of entries) {
        if (
            entry.eventId !== null &&
            entry.state.s === "decrypted" &&
            entry.state.senderKind === "agent" &&
            entry.state.content.kind === "embed"
        ) {
            labels.set(
                entry.eventId,
                embedDisplayLabel(entry.state.content.embed),
            );
        }
    }
    return labels;
}

export function resolveReplyEmbedLabel(
    entries: readonly TimelineEntry[],
    eventId: string,
): string | null {
    for (const entry of entries) {
        if (entry.eventId !== eventId) continue;
        if (
            entry.state.s !== "decrypted" ||
            entry.state.senderKind !== "agent" ||
            entry.state.content.kind !== "embed"
        ) {
            return null;
        }
        return embedDisplayLabel(entry.state.content.embed);
    }
    return null;
}

export function formatReplyLabel(
    replyTo: EmbedReplyRef,
    embedTargetLabel: string | null,
): string {
    const target =
        embedTargetLabel !== null && embedTargetLabel.length > 0
            ? embedTargetLabel
            : "an artifact";
    return replyTo.pinnedVersion !== null
        ? `Re: ${target}, version ${replyTo.pinnedVersion}`
        : `Re: ${target}`;
}

export function formatReplyingBanner(
    target: Pick<ReplyTargetInfo, "label" | "versionN">,
): string {
    return target.versionN !== null
        ? `Replying to ${target.label}, version ${target.versionN}`
        : `Replying to ${target.label}`;
}

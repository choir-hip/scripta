import type { ArtifactEmbedKind } from "@mike/contracts";
import type { AgentGrantRevokeReason, AgentThreadGrant } from "@/app/lib/mikeApi";

export const EMBED_KIND_OPTIONS: ReadonlyArray<{
    readonly kind: ArtifactEmbedKind;
    readonly label: string;
}> = [
    { kind: "document", label: "Documents" },
    { kind: "image", label: "Images" },
    { kind: "video", label: "Video" },
    { kind: "audio", label: "Audio" },
    { kind: "interactive_code", label: "Interactive code" },
    { kind: "external", label: "External links" },
];

const EMBED_KIND_LABEL_MAP: Readonly<Record<ArtifactEmbedKind, string>> = {
    document: "Documents",
    image: "Images",
    video: "Video",
    audio: "Audio",
    interactive_code: "Interactive code",
    external: "External links",
};

const REVOKE_REASON_LABELS: Readonly<Record<AgentGrantRevokeReason, string>> = {
    owner: "by you",
    removed: "removed from room",
    "owner-left": "owner left",
    offboarding: "offboarding",
    "account-deleted": "account deleted",
    "identity-changed": "identity changed",
    expired: "expired",
};

export function formatAllowedKinds(kinds: readonly ArtifactEmbedKind[]): string {
    if (kinds.length === EMBED_KIND_OPTIONS.length) {
        return "All artifact types";
    }
    return kinds.map((kind) => EMBED_KIND_LABEL_MAP[kind] ?? kind).join(", ");
}

export function formatGrantStateText(grant: Pick<AgentThreadGrant, "state" | "revoke_reason">): string {
    if (grant.state === "active") return "Active";
    if (grant.state === "pending") return "Pending";
    if (grant.revoke_reason && Object.hasOwn(REVOKE_REASON_LABELS, grant.revoke_reason)) {
        return `Revoked (${REVOKE_REASON_LABELS[grant.revoke_reason]})`;
    }
    return "Revoked";
}

export function formatGrantLimitsText(
    grant: Pick<AgentThreadGrant, "max_per_hour" | "max_per_day">,
): string {
    return `${grant.max_per_hour}/hr · ${grant.max_per_day}/day`;
}

export function formatGrantExpiryDate(iso: string): string {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return "Unavailable";
    return parsed.toLocaleDateString([], {
        year: "numeric",
        month: "short",
        day: "numeric",
    });
}

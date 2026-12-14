"use client";

import { useState } from "react";
import { Check, Send } from "lucide-react";
import type {
    ArtifactEmbedKind,
    AskInputItem,
    DeliverEmbedResponse,
} from "@mike/contracts";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { deliverToAgentThread } from "@/app/lib/mikeApi";
import { knownErrorCodeMessage } from "@/app/lib/userFacingError";

type DeliverToThreadRequestItem = Extract<
    AskInputItem,
    { kind: "deliver_to_thread" }
>;

const KIND_LABELS: Record<ArtifactEmbedKind, string> = {
    document: "Document",
    image: "Image",
    video: "Video",
    audio: "Audio",
    interactive_code: "Interactive page",
    external: "External link",
};

const DELIVER_THREAD_ERRORS: Record<string, string> = {
    agent_threads_unavailable: "Thread delivery is not available right now.",
    grant_not_found: "This thread grant could not be found.",
    grant_revoked: "This thread grant has been revoked.",
    grant_not_active: "This thread grant is not active yet.",
    grant_expired: "This thread grant has expired.",
    kind_not_allowed: "This thread grant does not allow that kind of item.",
    own_origin_not_allowed: "App URLs cannot be delivered to a thread.",
    publication_not_found:
        "That published link is no longer live or accessible.",
    rate_limit_grant_hourly:
        "Hourly delivery limit reached for this thread. Try again later.",
    rate_limit_grant_daily:
        "Daily delivery limit reached for this thread. Try again later.",
    rate_limit_principal_daily:
        "Daily delivery limit reached for your agent. Try again later.",
    txn_id_conflict:
        "This request conflicts with an earlier delivery. Please ask again.",
    owner_account_inactive: "Your chat account is not active.",
    principal_inactive: "Your agent identity is not active.",
    invalid_url: "This link cannot be delivered.",
    invalid_title: "This title cannot be delivered.",
};

/**
 * Approval card for `deliver_to_thread`: shows the owner's thread label,
 * embed kind, title/host, optional purpose, and any living-link warning
 * before calling the owner-authenticated delivery endpoint.
 */
export function DeliverToThreadRequestField({
    item,
    delivered,
    disabled,
    onDelivered,
    onDecline,
}: {
    item: DeliverToThreadRequestItem;
    delivered?: DeliverEmbedResponse;
    disabled?: boolean;
    onDelivered: (response: DeliverEmbedResponse) => void;
    onDecline?: () => void;
}) {
    const [sending, setSending] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const displayTitle =
        item.title && item.title.trim().length > 0 ? item.title : item.host;
    const hostLabel = item.is_own_publication
        ? "Your published link"
        : item.host;
    const purpose = item.purpose.trim();
    const kindLabel = KIND_LABELS[item.embed_kind];

    const allow = async () => {
        if (disabled || sending || delivered) return;
        setSending(true);
        setError(null);
        try {
            const response = await deliverToAgentThread(item.grant_id, {
                txnId: item.id,
                kind: item.embed_kind,
                url: item.url,
                ...(item.is_own_publication ? {} : { title: item.title }),
            });
            onDelivered(response);
        } catch (failure) {
            setError(
                knownErrorCodeMessage(
                    failure,
                    DELIVER_THREAD_ERRORS,
                    "Could not deliver this item to the thread. Please try again.",
                ),
            );
        } finally {
            setSending(false);
        }
    };

    return (
        <div className="space-y-3 font-sans text-sm">
            <div className="space-y-1.5 rounded-lg bg-gray-100/70 px-3 py-2.5">
                <div className="flex items-start gap-2 text-xs text-gray-500">
                    <Send
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-500"
                        aria-hidden
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">
                            Thread: {item.grant_label}
                        </p>
                        <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">
                            {kindLabel}
                            {item.version_n !== null
                                ? ` · Version ${item.version_n}`
                                : ""}
                        </p>
                    </div>
                </div>
                <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                    {displayTitle}
                </p>
                <p className="text-xs text-gray-600 [overflow-wrap:anywhere]">
                    {hostLabel}
                </p>
                {purpose && (
                    <p className="text-xs text-gray-600 [overflow-wrap:anywhere]">
                        {purpose}
                    </p>
                )}
            </div>

            {item.living && !delivered && (
                <p className="text-xs leading-relaxed text-amber-800 [overflow-wrap:anywhere] dark:text-amber-300">
                    Living link: later edits to this document will be visible to
                    everyone in the thread. If you prefer a fixed snapshot,
                    freeze or publish a fixed version first.
                </p>
            )}

            {error && (
                <p
                    role="alert"
                    className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 [overflow-wrap:anywhere]"
                >
                    {error}
                </p>
            )}

            {delivered ? (
                <p className="flex items-center gap-1.5 text-xs text-gray-700">
                    <Check className="h-3.5 w-3.5" aria-hidden />
                    Sent to thread
                </p>
            ) : (
                <div className="flex flex-wrap items-center justify-end gap-3">
                    {onDecline && (
                        <TextButtonUI
                            size="xs"
                            type="button"
                            onClick={onDecline}
                            disabled={disabled || sending}
                        >
                            Decline
                        </TextButtonUI>
                    )}
                    <PillButtonUI
                        tone="black"
                        size="xs"
                        type="button"
                        onClick={() => {
                            void allow();
                        }}
                        disabled={disabled || sending}
                        loading={sending}
                        className="max-w-full font-sans"
                    >
                        Allow
                    </PillButtonUI>
                </div>
            )}
        </div>
    );
}

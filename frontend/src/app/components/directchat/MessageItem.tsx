"use client";

import {
    AlertTriangle,
    AudioLines,
    Bot,
    CheckCircle2,
    Code2,
    ExternalLink,
    FileText,
    HardDrive,
    Image as ImageIcon,
    Loader2,
    Lock,
    ShieldAlert,
    ShieldOff,
    Video,
} from "lucide-react";
import type { EmbedOriginConfig } from "@/app/lib/chat/embeds/originPolicy";
import {
    embedDisplayLabel,
    formatReplyLabel,
    type ReplyTargetInfo,
} from "@/app/lib/chat/embeds/replyLabel";
import { agentMemberEventMessage } from "@/app/lib/chat/agentActions";
import { isAgentUser } from "@/app/lib/chat/eventKinds";
import type { MemberState, RoomAgentState, TimelineEntry } from "@/app/lib/chat/model";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { LIQUID_GLASS_FLAT_CLASS } from "@/app/components/ui/liquid-surface";
import { cn } from "@/app/lib/utils";
import { AgentRefusedLine } from "./embeds/AgentRefusedLine";
import { ArtifactEmbedCard } from "./embeds/ArtifactEmbedCard";
import type { ReportTarget } from "./safety/ReportModal";
import type { ShareContextTarget } from "./safety/ShareContextModal";
import {
    artifactKindLabel,
    resolveDecryptedRender,
    safeExternalHref,
} from "./eventKindRegistry";
import {
    cautionMessage,
    formatRoomTimestamp,
    memberEventMessage,
    sendFailureMessage,
    senderTrustDisplay,
    undecryptableMessage,
} from "./messages";
import type { ArtifactEmbedPayload, ArtifactEmbedResolver, ArtifactKind } from "./types";

interface MessageItemProps {
    entry: TimelineEntry;
    ownUserId: string;
    members: readonly MemberState[];
    roomAgents?: RoomAgentState;
    resolveArtifactEmbed?: ArtifactEmbedResolver;
    embedOriginConfig?: EmbedOriginConfig;
    replyTargetLabel?: string | null;
    onReplyToEmbed?: (target: ReplyTargetInfo) => void;
    onRetrySend?: (key: string) => void;
    onDiscardSend?: (key: string) => void;
    onReviewIdentityChange?: (users: readonly string[]) => void;
    onReportTarget?: (target: Omit<ReportTarget, "roomId">) => void;
    onShareContext?: (target: ShareContextTarget) => void;
}

function ArtifactKindIcon({ kind }: { kind: ArtifactKind }) {
    switch (kind) {
        case "document":
            return <FileText aria-hidden="true" className="h-4 w-4 shrink-0" />;
        case "image":
            return <ImageIcon aria-hidden="true" className="h-4 w-4 shrink-0" />;
        case "video":
            return <Video aria-hidden="true" className="h-4 w-4 shrink-0" />;
        case "audio":
            return <AudioLines aria-hidden="true" className="h-4 w-4 shrink-0" />;
        case "interactive_code":
            return <Code2 aria-hidden="true" className="h-4 w-4 shrink-0" />;
        case "external":
            return (
                <ExternalLink aria-hidden="true" className="h-4 w-4 shrink-0" />
            );
    }
}

function AgentArtifactCard({
    payload,
    ts,
    caution,
    onReport,
}: {
    payload: ArtifactEmbedPayload;
    ts: number | null;
    caution: string | null;
    onReport?: () => void;
}) {
    const href = payload.url ? safeExternalHref(payload.url) : null;
    const timeLabel = formatRoomTimestamp(ts);
    const kindLabel = artifactKindLabel(payload.artifactKind);

    return (
        <div
            data-sender-kind="agent"
            data-artifact-kind={payload.artifactKind}
            className="max-w-xl"
        >
            <GlassCardUI>
                <div className="flex flex-col gap-2 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
                        <div className="flex min-w-0 items-center gap-1.5">
                            <Bot
                                aria-hidden="true"
                                className="h-3.5 w-3.5 shrink-0 text-gray-600"
                            />
                            <span className="font-medium text-gray-700">
                                Agent artifact
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="min-w-0 [overflow-wrap:anywhere]">
                                {payload.agentAttribution}
                            </span>
                        </div>
                        {timeLabel && (
                            <span className="shrink-0 text-[11px]">
                                {timeLabel}
                            </span>
                        )}
                    </div>

                    <div className="flex items-start gap-2.5 rounded-lg bg-gray-100/70 px-3 py-2">
                        <span className="mt-0.5 text-gray-600">
                            <ArtifactKindIcon kind={payload.artifactKind} />
                        </span>
                        <div className="min-w-0 flex-1 space-y-0.5">
                            <p className="text-[11px] font-medium text-gray-500">
                                {kindLabel}
                                {payload.version
                                    ? ` · v${payload.version}`
                                    : ""}
                                {payload.mimeType
                                    ? ` · ${payload.mimeType}`
                                    : ""}
                            </p>
                            <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                {payload.title}
                            </p>
                            {href ? (
                                <a
                                    href={href}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 text-xs text-blue-700 underline underline-offset-2 [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                                >
                                    <span>{href}</span>
                                </a>
                            ) : (
                                <p className="text-xs text-gray-500">
                                    Structured artifact embed placeholder
                                </p>
                            )}
                        </div>
                    </div>

                    {caution && (
                        <div className="flex items-start gap-1.5 text-xs text-amber-800">
                            <AlertTriangle
                                aria-hidden="true"
                                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                            />
                            <span>{caution}</span>
                        </div>
                    )}

                    {onReport && (
                        <div className="flex flex-wrap items-center gap-2">
                            <TextButtonUI size="xs" onClick={onReport}>
                                Report
                            </TextButtonUI>
                        </div>
                    )}
                </div>
            </GlassCardUI>
        </div>
    );
}

function NoticeLine({
    icon,
    text,
    tone = "muted",
    ts,
}: {
    icon: React.ReactNode;
    text: string;
    tone?: "muted" | "warning" | "error";
    ts?: number | null;
}) {
    const timeLabel = ts !== undefined ? formatRoomTimestamp(ts) : "";
    return (
        <div
            className={cn(
                "flex items-start justify-between gap-2 rounded-xl px-3 py-2 text-xs",
                tone === "error"
                    ? "bg-red-50 text-red-700"
                    : tone === "warning"
                      ? "bg-amber-50 text-amber-800"
                      : "text-gray-500",
            )}
        >
            <div className="flex min-w-0 items-start gap-2">
                <span className="mt-0.5 shrink-0">{icon}</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
            </div>
            {timeLabel && (
                <span className="shrink-0 text-[11px] text-gray-400">
                    {timeLabel}
                </span>
            )}
        </div>
    );
}

export function MessageItem({
    entry,
    ownUserId,
    members,
    roomAgents,
    resolveArtifactEmbed,
    embedOriginConfig,
    replyTargetLabel = null,
    onReplyToEmbed,
    onRetrySend,
    onDiscardSend,
    onReviewIdentityChange,
    onReportTarget,
    onShareContext,
}: MessageItemProps) {
    const isOwn = entry.sender === ownUserId;
    const senderMember = members.find((m) => m.userId === entry.sender);
    const senderDisplayName = senderMember?.displayName ?? null;
    const state = entry.state;

    switch (state.s) {
        case "decrypted": {
            const caution = cautionMessage(state.caution);
            const rendered = resolveDecryptedRender(
                entry,
                state.content,
                state.senderKind,
                resolveArtifactEmbed,
            );

            if (rendered.kind === "embed") {
                const embedEventId = entry.eventId;
                return (
                    <ArtifactEmbedCard
                        embed={rendered.embed}
                        ownerConfirmed={rendered.ownerConfirmed}
                        members={members}
                        trust={state.trust}
                        ts={entry.ts}
                        caution={caution}
                        originConfig={embedOriginConfig}
                        onReply={
                            onReplyToEmbed && embedEventId
                                ? () =>
                                      onReplyToEmbed({
                                          eventId: embedEventId,
                                          label: embedDisplayLabel(
                                              rendered.embed,
                                          ),
                                          versionN: rendered.embed.version.n,
                                      })
                                : undefined
                        }
                        onReport={
                            onReportTarget && embedEventId
                                ? () =>
                                      onReportTarget({
                                          targetKind: "embed",
                                          eventId: embedEventId,
                                          reportedMatrixUserId: entry.sender,
                                          reportedDisplayName: null,
                                          frankedContent: {
                                              embedUrl: rendered.embed.url,
                                              embedTitle: rendered.embed.title,
                                              embedKind: rendered.embed.kind,
                                          },
                                      })
                                : undefined
                        }
                    />
                );
            }

            if (rendered.kind === "agent-refused") {
                const refusedEventId = entry.eventId;
                return (
                    <AgentRefusedLine
                        reason={rendered.reason}
                        ts={entry.ts}
                        onReport={
                            onReportTarget && refusedEventId
                                ? () =>
                                      onReportTarget({
                                          targetKind: "embed",
                                          eventId: refusedEventId,
                                          reportedMatrixUserId: entry.sender,
                                          reportedDisplayName: null,
                                          frankedContent: null,
                                      })
                                : undefined
                        }
                    />
                );
            }

            if (rendered.kind === "agent-artifact") {
                const artifactEventId = entry.eventId;
                return (
                    <AgentArtifactCard
                        payload={rendered.payload}
                        ts={entry.ts}
                        caution={caution}
                        onReport={
                            onReportTarget && artifactEventId
                                ? () =>
                                      onReportTarget({
                                          targetKind: "embed",
                                          eventId: artifactEventId,
                                          reportedMatrixUserId: entry.sender,
                                          reportedDisplayName: null,
                                          frankedContent: {
                                              embedUrl: rendered.payload.url || null,
                                              embedTitle: rendered.payload.title,
                                              embedKind: rendered.payload.artifactKind,
                                          },
                                      })
                                : undefined
                        }
                    />
                );
            }

            if (rendered.kind === "agent-prose-refused") {
                return (
                    <NoticeLine
                        icon={
                            <ShieldAlert
                                aria-hidden="true"
                                className="h-3.5 w-3.5"
                            />
                        }
                        text={rendered.reason}
                        tone="warning"
                        ts={entry.ts}
                    />
                );
            }

            if (rendered.kind === "unknown-sender-refused") {
                return (
                    <NoticeLine
                        icon={
                            <ShieldAlert
                                aria-hidden="true"
                                className="h-3.5 w-3.5"
                            />
                        }
                        text={rendered.reason}
                        tone="warning"
                        ts={entry.ts}
                    />
                );
            }

            if (rendered.kind === "unsupported") {
                return (
                    <NoticeLine
                        icon={
                            <Lock
                                aria-hidden="true"
                                className="h-3.5 w-3.5"
                            />
                        }
                        text={rendered.message}
                        ts={entry.ts}
                    />
                );
            }

            const trustInfo = senderTrustDisplay(state.trust, state.shield);
            const timeLabel = formatRoomTimestamp(entry.ts);
            const replyLabel = rendered.replyTo
                ? formatReplyLabel(rendered.replyTo, replyTargetLabel)
                : null;

            return (
                <article
                    aria-label={`Message from ${senderDisplayName ?? entry.sender}`}
                    className={cn(
                        "flex max-w-xl flex-col gap-1.5 rounded-2xl px-3.5 py-2.5",
                        LIQUID_GLASS_FLAT_CLASS,
                        isOwn ? "ml-auto" : "mr-auto",
                    )}
                >
                    <header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
                        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                            {senderDisplayName && (
                                <span className="font-medium text-gray-900 [overflow-wrap:anywhere]">
                                    {senderDisplayName}
                                </span>
                            )}
                            <span className="min-w-0 text-gray-500 [overflow-wrap:anywhere]">
                                {entry.sender}
                            </span>
                        </div>
                        {timeLabel && (
                            <span className="shrink-0 text-[11px] text-gray-500">
                                {timeLabel}
                            </span>
                        )}
                    </header>

                    {replyLabel && (
                        <p className="text-xs break-words text-gray-500 [overflow-wrap:anywhere]">
                            {replyLabel}
                        </p>
                    )}

                    <p className="text-sm whitespace-pre-wrap text-gray-900 [overflow-wrap:anywhere]">
                        {rendered.segments.map((segment, index) =>
                            segment.type === "link" && segment.href ? (
                                <a
                                    key={index}
                                    href={segment.href}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-blue-700 underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                                >
                                    {segment.text}
                                </a>
                            ) : (
                                <span key={index}>{segment.text}</span>
                            ),
                        )}
                    </p>

                    {(trustInfo.label !== null ||
                        caution !== null ||
                        Boolean(onShareContext) ||
                        Boolean(onReportTarget && !isOwn && entry.eventId)) && (
                        <footer className="flex flex-col gap-1 pt-0.5 text-xs">
                            {trustInfo.label !== null && (
                                <div
                                    className={cn(
                                        "flex items-center gap-1.5",
                                        trustInfo.level === "verified"
                                            ? "text-gray-500"
                                            : trustInfo.level === "warning"
                                              ? "text-red-700"
                                              : "text-gray-500",
                                    )}
                                >
                                    {trustInfo.level === "verified" ? (
                                        <CheckCircle2
                                            aria-hidden="true"
                                            className="h-3.5 w-3.5 shrink-0 text-gray-500"
                                        />
                                    ) : (
                                        <AlertTriangle
                                            aria-hidden="true"
                                            className="h-3.5 w-3.5 shrink-0"
                                        />
                                    )}
                                    <span>{trustInfo.label}</span>
                                </div>
                            )}

                            {caution !== null && (
                                <div className="flex items-start gap-1.5 text-amber-800">
                                    <AlertTriangle
                                        aria-hidden="true"
                                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                    />
                                    <span>{caution}</span>
                                </div>
                            )}

                            {(onShareContext ||
                                (onReportTarget && !isOwn && entry.eventId)) && (
                                <div className="flex flex-wrap items-center gap-3 pt-0.5">
                                    {onShareContext && (
                                        <TextButtonUI
                                            size="xs"
                                            onClick={() =>
                                                onShareContext({
                                                    sender: entry.sender,
                                                    senderDisplayName,
                                                    body: rendered.body,
                                                })
                                            }
                                        >
                                            Share to private assistant
                                        </TextButtonUI>
                                    )}
                                    {onReportTarget && !isOwn && entry.eventId && (
                                        <TextButtonUI
                                            size="xs"
                                            onClick={() =>
                                                onReportTarget({
                                                    targetKind: "message",
                                                    eventId: entry.eventId,
                                                    reportedMatrixUserId:
                                                        entry.sender,
                                                    reportedDisplayName:
                                                        senderDisplayName,
                                                    frankedContent: {
                                                        body: rendered.body,
                                                    },
                                                })
                                            }
                                        >
                                            Report
                                        </TextButtonUI>
                                    )}
                                </div>
                            )}
                        </footer>
                    )}
                </article>
            );
        }

        case "pending": {
            const replyLabel = state.replyTo
                ? formatReplyLabel(state.replyTo, replyTargetLabel)
                : null;
            const phaseLabel =
                state.phase === "queued"
                    ? "Queued"
                    : state.phase === "encrypting"
                      ? "Encrypting…"
                      : state.phase === "sending"
                        ? "Sending…"
                        : "Waiting…";
            return (
                <article
                    aria-label="Outgoing message"
                    className={cn(
                        "ml-auto flex max-w-xl flex-col gap-1 rounded-2xl px-3.5 py-2.5 opacity-85",
                        LIQUID_GLASS_FLAT_CLASS,
                    )}
                >
                    {replyLabel && (
                        <p className="text-xs break-words text-gray-500 [overflow-wrap:anywhere]">
                            {replyLabel}
                        </p>
                    )}
                    <p className="text-sm whitespace-pre-wrap text-gray-900 [overflow-wrap:anywhere]">
                        {state.text ?? "Sending message…"}
                    </p>
                    <div className="flex items-center gap-1.5 text-xs text-gray-500">
                        <Loader2
                            aria-hidden="true"
                            className="h-3 w-3 shrink-0 animate-spin"
                        />
                        <span>{phaseLabel}</span>
                    </div>
                </article>
            );
        }

        case "sent": {
            const replyLabel = state.replyTo
                ? formatReplyLabel(state.replyTo, replyTargetLabel)
                : null;
            return (
                <article
                    aria-label="Sent message"
                    className={cn(
                        "ml-auto flex max-w-xl flex-col gap-1 rounded-2xl px-3.5 py-2.5",
                        LIQUID_GLASS_FLAT_CLASS,
                    )}
                >
                    {replyLabel && (
                        <p className="text-xs break-words text-gray-500 [overflow-wrap:anywhere]">
                            {replyLabel}
                        </p>
                    )}
                    <p className="text-sm whitespace-pre-wrap text-gray-900 [overflow-wrap:anywhere]">
                        {state.text ?? "Message sent"}
                    </p>
                    <span className="text-xs text-gray-500">Sent</span>
                </article>
            );
        }

        case "failed": {
            const replyLabel = state.replyTo
                ? formatReplyLabel(state.replyTo, replyTargetLabel)
                : null;
            const reason = sendFailureMessage(state.failure);
            const blockedUsers =
                state.failure.code === "identity-needs-acknowledgement"
                    ? state.failure.users
                    : null;
            return (
                <article
                    aria-label="Failed message"
                    className={cn(
                        "ml-auto flex max-w-xl flex-col gap-2 rounded-2xl px-3.5 py-2.5",
                        LIQUID_GLASS_FLAT_CLASS,
                    )}
                >
                    {replyLabel && (
                        <p className="text-xs break-words text-gray-500 [overflow-wrap:anywhere]">
                            {replyLabel}
                        </p>
                    )}
                    <p className="text-sm whitespace-pre-wrap text-gray-900 [overflow-wrap:anywhere]">
                        {state.text ?? "Unsent message"}
                    </p>
                    <div className="flex items-start gap-1.5 text-xs text-red-700">
                        <AlertTriangle
                            aria-hidden="true"
                            className="mt-0.5 h-3.5 w-3.5 shrink-0"
                        />
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                            {reason}
                        </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        {blockedUsers && onReviewIdentityChange && (
                            <PillButtonUI
                                tone="white"
                                size="xs"
                                onClick={() =>
                                    onReviewIdentityChange(blockedUsers)
                                }
                            >
                                Review change
                            </PillButtonUI>
                        )}
                        {onRetrySend && (
                            <PillButtonUI
                                tone="black"
                                size="xs"
                                onClick={() => onRetrySend(entry.key)}
                            >
                                Retry
                            </PillButtonUI>
                        )}
                        {onDiscardSend && (
                            <TextButtonUI
                                size="sm"
                                onClick={() => onDiscardSend(entry.key)}
                            >
                                Discard
                            </TextButtonUI>
                        )}
                    </div>
                </article>
            );
        }

        case "encrypted":
            return (
                <NoticeLine
                    icon={
                        <Loader2
                            aria-hidden="true"
                            className="h-3.5 w-3.5 animate-spin"
                        />
                    }
                    text="Decrypting message…"
                    ts={entry.ts}
                />
            );

        case "undecryptable":
            return (
                <NoticeLine
                    icon={
                        <AlertTriangle
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                        />
                    }
                    text={undecryptableMessage(
                        state.reason,
                        state.syncsWaited,
                        state.withheldCode,
                    )}
                    tone={state.reason === "missing-key" ? "muted" : "warning"}
                    ts={entry.ts}
                />
            );

        case "storage-full":
            return (
                <NoticeLine
                    icon={
                        <HardDrive
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                        />
                    }
                    text="Storage on this device is full. Free some space to keep reading and sending."
                    tone="error"
                    ts={entry.ts}
                />
            );

        case "replay-hidden":
            return (
                <NoticeLine
                    icon={
                        <AlertTriangle
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                        />
                    }
                    text="A repeated copy of a message was hidden."
                    ts={entry.ts}
                />
            );

        case "hidden-plaintext":
            return (
                <NoticeLine
                    icon={
                        <ShieldOff
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                        />
                    }
                    text="A message was sent without encryption and isn't shown."
                    tone="warning"
                    ts={entry.ts}
                />
            );

        case "redacted":
            return (
                <NoticeLine
                    icon={<Lock aria-hidden="true" className="h-3.5 w-3.5" />}
                    text="Message removed."
                    ts={entry.ts}
                />
            );

        case "member": {
            if (isAgentUser(state.userId, roomAgents)) {
                const memberNames: Record<string, string | null> = {};
                for (const m of members) memberNames[m.userId] = m.displayName;
                return (
                    <NoticeLine
                        icon={<Bot aria-hidden="true" className="h-3.5 w-3.5" />}
                        text={agentMemberEventMessage(
                            state.userId,
                            state.membership,
                            roomAgents,
                            memberNames,
                        )}
                        ts={entry.ts}
                    />
                );
            }
            return (
                <NoticeLine
                    icon={<Lock aria-hidden="true" className="h-3.5 w-3.5" />}
                    text={memberEventMessage(state.userId, state.membership)}
                    ts={entry.ts}
                />
            );
        }

        case "error":
            return (
                <NoticeLine
                    icon={
                        <AlertTriangle
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                        />
                    }
                    text="Something went wrong showing this message."
                    tone="warning"
                    ts={entry.ts}
                />
            );

        case "unknown":
            return (
                <NoticeLine
                    icon={<Lock aria-hidden="true" className="h-3.5 w-3.5" />}
                    text="This content can't be shown here yet."
                    ts={entry.ts}
                />
            );
    }
}

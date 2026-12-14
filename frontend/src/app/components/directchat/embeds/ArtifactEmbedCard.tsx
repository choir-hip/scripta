"use client";

import { useState } from "react";
import type { ArtifactEmbedContent, ArtifactEmbedKind } from "@mike/contracts";
import {
    AlertTriangle,
    AudioLines,
    Bot,
    Code2,
    ExternalLink,
    FileText,
    Image as ImageIcon,
    Video,
} from "lucide-react";
import type { SenderTrust } from "@/app/lib/chat/cryptoPortTypes";
import {
    classifyEmbedOrigin,
    formatEmbedHost,
    resolveEmbedRenderMode,
    type EmbedOriginConfig,
} from "@/app/lib/chat/embeds/originPolicy";
import type { MemberState } from "@/app/lib/chat/model";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { pillButtonUIClassName } from "@/shared/ui/PillButtonUI.styles";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { textButtonUIClassName } from "@/shared/ui/TextButtonUI.styles";
import { artifactKindLabel, safeExternalHref } from "../eventKindRegistry";
import { formatRoomTimestamp } from "../messages";
import { EmbedFrameHost } from "./EmbedFrameHost";
import { EmbedMediaHost } from "./EmbedMediaHost";

export interface ArtifactEmbedCardProps {
    readonly embed: ArtifactEmbedContent;
    readonly ownerConfirmed: boolean;
    readonly members: readonly MemberState[];
    readonly trust: SenderTrust;
    readonly ts: number | null;
    readonly caution: string | null;
    readonly originConfig?: EmbedOriginConfig;
    readonly onReply?: () => void;
    readonly onReport?: () => void;
}

type EmbedLoadState = "idle" | "loading" | "loaded" | "error";

function EmbedKindIcon({ kind }: { readonly kind: ArtifactEmbedKind }) {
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

function loadButtonLabel(kind: ArtifactEmbedKind): string {
    switch (kind) {
        case "image":
            return "Load image";
        case "video":
            return "Load video";
        case "audio":
            return "Load audio";
        case "interactive_code":
            return "Load interactive content";
        case "document":
        case "external":
            return "Load preview";
    }
}

function formatByteSize(bytes: number | null): string | null {
    if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return null;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) {
        const kb = bytes / 1024;
        return `${Number.isInteger(kb) ? kb : kb.toFixed(1)} KB`;
    }
    if (bytes < 1024 * 1024 * 1024) {
        const mb = bytes / (1024 * 1024);
        return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
    }
    const gb = bytes / (1024 * 1024 * 1024);
    return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
}

function formatVersionNote(embed: ArtifactEmbedContent): string | null {
    const { n, living } = embed.version;
    if (n !== null && living) {
        return `v${n} · Updates when document changes`;
    }
    if (n !== null && !living) {
        return `v${n} · Pinned version`;
    }
    if (living) {
        return "Updates when document changes";
    }
    return null;
}

function resolveOwnerHeader(
    ownerConfirmed: boolean,
    ownerUserId: string,
    members: readonly MemberState[],
): string {
    if (!ownerConfirmed) return "An agent (owner not confirmed)";
    const member = members.find((m) => m.userId === ownerUserId);
    const displayName = member?.displayName?.trim();
    return `Agent of ${displayName || ownerUserId}`;
}

/**
 * Uniform URL embed renderer for all six `x.artifact.embed` kinds (§E.1-E.6).
 * Never draws a human message bubble or any agent profile/display name/avatar.
 * Always initializes in `"idle"` state with zero network requests on arrival.
 */
export function ArtifactEmbedCard({
    embed,
    ownerConfirmed,
    members,
    trust,
    ts,
    caution,
    originConfig = {},
    onReply,
    onReport,
}: ArtifactEmbedCardProps) {
    const embedKey = `${embed.kind}:${embed.url}`;
    const [loadRecord, setLoadRecord] = useState<{
        readonly key: string;
        readonly state: EmbedLoadState;
    }>({ key: embedKey, state: "idle" });
    const loadState: EmbedLoadState =
        loadRecord.key === embedKey ? loadRecord.state : "idle";
    const setLoadState = (state: EmbedLoadState) =>
        setLoadRecord({ key: embedKey, state });

    const href = safeExternalHref(embed.url);
    const hostDisplay = formatEmbedHost(embed.url);
    const originClass = classifyEmbedOrigin(embed.url, originConfig);
    const renderMode = resolveEmbedRenderMode(embed, originClass, {
        urlStyle: originConfig.contentUrlStyle ?? null,
    });

    const headerLabel = resolveOwnerHeader(
        ownerConfirmed,
        embed.agent_attribution.on_behalf_of,
        members,
    );
    const timeLabel = formatRoomTimestamp(ts);
    const kindLabel = artifactKindLabel(embed.kind);
    const titleText = embed.title ?? hostDisplay;
    const versionNote = formatVersionNote(embed);
    const sizeLabel = formatByteSize(embed.size_bytes);
    const isUnverified = trust === "unverified";

    function startLoad() {
        if (!href) return;
        if (
            renderMode.kind === "media" &&
            (renderMode.mediaType === "video" || renderMode.mediaType === "audio")
        ) {
            // Video/audio use preload="none", so mount the native controls immediately.
            setLoadState("loaded");
            return;
        }
        setLoadState("loading");
    }

    function handleHide() {
        setLoadState("idle");
    }

    const openLinkClass = textButtonUIClassName({ size: "xs" });

    return (
        <div
            data-sender-kind="agent"
            data-artifact-kind={embed.kind}
            data-origin-class={originClass}
            className="max-w-xl"
        >
            <GlassCardUI>
                <div className="flex flex-col gap-2.5 p-3">
                    {/* Agent attribution header (never renders agent profile or avatar) */}
                    <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-gray-500">
                        <div className="flex min-w-0 items-center gap-1.5">
                            <Bot
                                aria-hidden="true"
                                className="h-3.5 w-3.5 shrink-0 text-gray-600"
                            />
                            <span className="min-w-0 font-medium text-gray-700 [overflow-wrap:anywhere]">
                                {headerLabel}
                            </span>
                        </div>
                        {timeLabel && (
                            <span className="shrink-0 text-[11px]">
                                {timeLabel}
                            </span>
                        )}
                    </div>

                    {/* Plain-text metadata block (no decorative pills) */}
                    <div className="flex items-start gap-2.5 rounded-lg bg-gray-100/70 px-3 py-2.5">
                        <span className="mt-0.5 text-gray-600">
                            <EmbedKindIcon kind={embed.kind} />
                        </span>
                        <div className="min-w-0 flex-1 space-y-1">
                            <p className="text-xs font-medium text-gray-600 [overflow-wrap:anywhere]">
                                {kindLabel}
                            </p>
                            <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                {titleText}
                            </p>
                            {hostDisplay && (
                                <p className="min-w-0 text-xs text-gray-600 [overflow-wrap:anywhere]">
                                    {hostDisplay}
                                </p>
                            )}
                            {(versionNote || sizeLabel) && (
                                <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">
                                    {[versionNote, sizeLabel]
                                        .filter(Boolean)
                                        .join(" · ")}
                                </p>
                            )}
                            {renderMode.loadsFromHostNotice && hostDisplay && (
                                <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">
                                    Loads from {hostDisplay}
                                </p>
                            )}
                            {isUnverified && (
                                <p className="text-xs text-gray-500">
                                    Not verified
                                </p>
                            )}
                        </div>
                    </div>

                    {/* Preview / Media host when activated (never mounted in idle or error) */}
                    {href &&
                        (loadState === "loading" || loadState === "loaded") &&
                        renderMode.kind === "iframe" && (
                            <EmbedFrameHost
                                url={href}
                                title={titleText}
                                isLoading={loadState === "loading"}
                                onLoad={() => setLoadState("loaded")}
                                onError={() => setLoadState("error")}
                            />
                        )}

                    {href &&
                        (loadState === "loading" || loadState === "loaded") &&
                        renderMode.kind === "media" && (
                            <EmbedMediaHost
                                mediaType={renderMode.mediaType}
                                url={href}
                                title={titleText}
                                isLoading={loadState === "loading"}
                                onLoad={() => setLoadState("loaded")}
                                onError={() => setLoadState("error")}
                            />
                        )}

                    {/* Dark-mode-safe error alert */}
                    {loadState === "error" && (
                        <div
                            role="alert"
                            className="flex flex-col gap-2 rounded-lg bg-red-50 px-3 py-2.5 text-xs text-red-700"
                        >
                            <span>Couldn&apos;t load this.</span>
                            <div className="flex flex-wrap items-center gap-2">
                                <PillButtonUI
                                    tone="white"
                                    size="xs"
                                    onClick={startLoad}
                                >
                                    Try again
                                </PillButtonUI>
                                {href && (
                                    <a
                                        href={href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className={openLinkClass}
                                    >
                                        Open in new tab
                                        <ExternalLink
                                            aria-hidden="true"
                                            className="h-3 w-3"
                                        />
                                    </a>
                                )}
                            </div>
                        </div>
                    )}

                    {/* Action bar */}
                    {href && loadState !== "error" && (
                        <div className="flex flex-wrap items-center gap-2">
                            {renderMode.kind === "link-out" ? (
                                <a
                                    href={href}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className={pillButtonUIClassName({
                                        tone: "white",
                                        size: "xs",
                                    })}
                                >
                                    Open in new tab
                                    <ExternalLink
                                        aria-hidden="true"
                                        className="h-3 w-3"
                                    />
                                </a>
                            ) : loadState === "idle" ? (
                                <>
                                    <PillButtonUI
                                        tone="white"
                                        size="xs"
                                        onClick={startLoad}
                                    >
                                        {loadButtonLabel(embed.kind)}
                                    </PillButtonUI>
                                    <a
                                        href={href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className={openLinkClass}
                                    >
                                        Open in new tab
                                        <ExternalLink
                                            aria-hidden="true"
                                            className="h-3 w-3"
                                        />
                                    </a>
                                </>
                            ) : (
                                <>
                                    <TextButtonUI
                                        size="xs"
                                        onClick={handleHide}
                                    >
                                        Hide
                                    </TextButtonUI>
                                    <a
                                        href={href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className={openLinkClass}
                                    >
                                        Open in new tab
                                        <ExternalLink
                                            aria-hidden="true"
                                            className="h-3 w-3"
                                        />
                                    </a>
                                </>
                            )}
                            {onReply && (
                                <TextButtonUI size="xs" onClick={onReply}>
                                    Reply
                                </TextButtonUI>
                            )}
                            {onReport && (
                                <TextButtonUI size="xs" onClick={onReport}>
                                    Report
                                </TextButtonUI>
                            )}
                        </div>
                    )}

                    {(!href || loadState === "error") && (onReply || onReport) && (
                        <div className="flex flex-wrap items-center gap-2">
                            {onReply && (
                                <TextButtonUI size="xs" onClick={onReply}>
                                    Reply
                                </TextButtonUI>
                            )}
                            {onReport && (
                                <TextButtonUI size="xs" onClick={onReport}>
                                    Report
                                </TextButtonUI>
                            )}
                        </div>
                    )}

                    {caution && (
                        <div className="flex items-start gap-1.5 text-xs text-amber-800">
                            <AlertTriangle
                                aria-hidden="true"
                                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                            />
                            <span>{caution}</span>
                        </div>
                    )}
                </div>
            </GlassCardUI>
        </div>
    );
}

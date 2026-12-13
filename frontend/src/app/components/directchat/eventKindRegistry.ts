import type { AgentRefusalReason, ContentKind, SenderKind, TimelineEntry } from "@/app/lib/chat/model";
import {
    ARTIFACT_KINDS,
    type ArtifactEmbedPayload,
    type ArtifactEmbedResolver,
    type ArtifactKind,
} from "./types";

export interface TextSegment {
    readonly type: "text" | "link";
    readonly text: string;
    readonly href?: string;
}

const URL_RE = /https?:\/\/[^\s<>"{}|\\^`[\]]+/g;
const TRAILING_PUNCT_RE = /[.,;:!?)]+$/;

/**
 * Splits plain message text into plain runs and safe http(s) URL segments.
 * Never parses HTML; links render as plain text anchors.
 */
export function splitTextWithLinks(text: string): TextSegment[] {
    const segments: TextSegment[] = [];
    const pushText = (value: string) => {
        if (!value) return;
        const last = segments[segments.length - 1];
        if (last && last.type === "text") {
            segments[segments.length - 1] = {
                type: "text",
                text: last.text + value,
            };
        } else {
            segments.push({ type: "text", text: value });
        }
    };
    let lastIndex = 0;
    URL_RE.lastIndex = 0;
    for (const match of text.matchAll(URL_RE)) {
        const start = match.index ?? 0;
        if (start > lastIndex) {
            pushText(text.slice(lastIndex, start));
        }
        let raw = match[0];
        const punct = TRAILING_PUNCT_RE.exec(raw);
        let trailing = "";
        if (punct) {
            // Preserve balanced closing parentheses inside URLs like Wikipedia links.
            const opens = (raw.match(/\(/g) ?? []).length;
            const closes = (raw.match(/\)/g) ?? []).length;
            if (punct[0] === ")" && opens >= closes) {
                trailing = "";
            } else {
                trailing = punct[0];
                raw = raw.slice(0, raw.length - trailing.length);
            }
        }
        const href = raw.length > 0 ? safeExternalHref(raw) : null;
        if (href !== null) {
            segments.push({ type: "link", text: raw, href });
            pushText(trailing);
        } else {
            pushText(raw + trailing);
        }
        lastIndex = start + match[0].length;
    }
    if (lastIndex < text.length) {
        pushText(text.slice(lastIndex));
    }
    return segments;
}

export type ResolvedDecryptedRender =
    | {
          readonly kind: "human-text";
          readonly body: string;
          readonly segments: readonly TextSegment[];
      }
    | {
          readonly kind: "agent-artifact";
          readonly payload: ArtifactEmbedPayload;
      }
    | {
          readonly kind: "agent-prose-refused";
          readonly reason: string;
      }
    | {
          readonly kind: "unknown-sender-refused";
          readonly reason: string;
      }
    | {
          readonly kind: "unsupported";
          readonly type: string;
          readonly message: string;
      };

const AGENT_PROSE_REFUSAL_TEXT =
    "Agent chat messages are refused: agents may only share structured artifacts.";

const AGENT_REFUSED_TEXT = "An agent sent something this app doesn't show.";

const UNKNOWN_SENDER_REFUSAL_TEXT =
    "This message couldn't be linked to a verified sender device and isn't shown.";

function inferArtifactKind(type: string): ArtifactKind | null {
    if (type === "x.artifact.embed") return "external";
    if (!type.startsWith("x.artifact.")) return null;
    const suffix = type.slice("x.artifact.".length);
    return (ARTIFACT_KINDS as readonly string[]).includes(suffix)
        ? (suffix as ArtifactKind)
        : null;
}

function renderTextKind(
    content: Extract<ContentKind, { kind: "text" }>,
    senderKind: SenderKind,
): ResolvedDecryptedRender {
    // Defense in depth (design D.7): human prose renderer refuses non-human senders.
    if (senderKind === "agent") {
        return {
            kind: "agent-prose-refused",
            reason: AGENT_PROSE_REFUSAL_TEXT,
        };
    }
    if (senderKind !== "human") {
        return {
            kind: "unknown-sender-refused",
            reason: UNKNOWN_SENDER_REFUSAL_TEXT,
        };
    }
    return {
        kind: "human-text",
        body: content.body,
        segments: splitTextWithLinks(content.body),
    };
}

function renderAgentContentKind(
    entry: TimelineEntry,
    content: Extract<ContentKind, { kind: "agent-content" }>,
    senderKind: SenderKind,
    resolveArtifactEmbed?: ArtifactEmbedResolver,
): ResolvedDecryptedRender {
    // Refuse unattributed senders before artifact resolution or inference so an
    // unknown sender carrying x.artifact.* never renders as an agent artifact.
    if (senderKind === "unknown") {
        return {
            kind: "unknown-sender-refused",
            reason: UNKNOWN_SENDER_REFUSAL_TEXT,
        };
    }

    // Try S6 resolver first when supplied.
    const resolved = resolveArtifactEmbed?.(entry, content) ?? null;
    if (resolved !== null) {
        return { kind: "agent-artifact", payload: resolved };
    }

    // If the event type explicitly identifies a structured artifact embed,
    // render the S6 placeholder card attributed to the sender.
    const inferredKind = inferArtifactKind(content.type);
    if (inferredKind !== null) {
        return {
            kind: "agent-artifact",
            payload: {
                artifactKind: inferredKind,
                title: artifactKindLabel(inferredKind),
                url: "",
                agentAttribution: entry.sender,
            },
        };
    }

    // Any conversational prose or notice from an agent is refused and never
    // rendered as chat text.
    return {
        kind: "agent-prose-refused",
        reason: AGENT_PROSE_REFUSAL_TEXT,
    };
}

export function artifactKindLabel(kind: ArtifactKind): string {
    switch (kind) {
        case "document":
            return "Document artifact";
        case "image":
            return "Image artifact";
        case "video":
            return "Video artifact";
        case "audio":
            return "Audio artifact";
        case "interactive_code":
            return "Interactive code artifact";
        case "external":
            return "External resource";
    }
}

function renderAgentRefusedKind(
    senderKind: SenderKind,
    reason: AgentRefusalReason,
): ResolvedDecryptedRender {
    if (senderKind === "unknown" || reason === "unknown-sender") {
        return {
            kind: "unknown-sender-refused",
            reason: UNKNOWN_SENDER_REFUSAL_TEXT,
        };
    }
    return {
        kind: "agent-prose-refused",
        reason: AGENT_REFUSED_TEXT,
    };
}

function renderEmbedKind(
    content: Extract<ContentKind, { kind: "embed" }>,
    senderKind: SenderKind,
): ResolvedDecryptedRender {
    if (senderKind === "unknown") {
        return {
            kind: "unknown-sender-refused",
            reason: UNKNOWN_SENDER_REFUSAL_TEXT,
        };
    }
    if (senderKind !== "agent") {
        return {
            kind: "agent-prose-refused",
            reason: AGENT_REFUSED_TEXT,
        };
    }
    const { embed, ownerConfirmed } = content;
    let host = "";
    try {
        host = new URL(embed.url).hostname;
    } catch {
        host = "";
    }
    return {
        kind: "agent-artifact",
        payload: {
            artifactKind: embed.kind,
            title: embed.title ?? host,
            url: embed.url,
            agentAttribution: ownerConfirmed
                ? `Agent of ${embed.agent_attribution.on_behalf_of}`
                : "An agent (owner not confirmed)",
            version: embed.version.n !== null ? String(embed.version.n) : null,
            mimeType: embed.mime_type,
        },
    };
}

/**
 * UI event-kind registry (design D.7): resolves a decrypted timeline entry
 * onto its concrete renderer descriptor, keyed by `ContentKind.kind` and
 * strictly gated by `senderKind`.
 */
export function resolveDecryptedRender(
    entry: TimelineEntry,
    content: ContentKind,
    senderKind: SenderKind,
    resolveArtifactEmbed?: ArtifactEmbedResolver,
): ResolvedDecryptedRender {
    switch (content.kind) {
        case "text":
            return renderTextKind(content, senderKind);
        case "embed":
            return renderEmbedKind(content, senderKind);
        case "agent-refused":
            return renderAgentRefusedKind(senderKind, content.reason);
        case "agent-content":
            return renderAgentContentKind(
                entry,
                content,
                senderKind,
                resolveArtifactEmbed,
            );
        case "unsupported":
            return {
                kind: "unsupported",
                type: content.type,
                message: "This content can't be shown here yet.",
            };
    }
}

export function safeExternalHref(url: string): string | null {
    try {
        const parsed = new URL(url);
        return parsed.protocol === "https:" || parsed.protocol === "http:"
            ? parsed.toString()
            : null;
    } catch {
        return null;
    }
}

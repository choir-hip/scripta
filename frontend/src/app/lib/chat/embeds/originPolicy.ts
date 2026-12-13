// Origin classification and click-to-load fetch/render policy for S6
// uniform URL embeds (§E.1, §E.3, §E.4, §E.5, O7, O8, O10).

import type { ArtifactEmbedContent } from "@mike/contracts";

export { describeEmbedHost, formatEmbedHost, type EmbedHostInfo } from "./punycode";

export type EmbedOriginClass = "content" | "trusted" | "external";

export type PublicationUrlStyle = "subdomain" | "path";

export interface EmbedOriginConfig {
    /** This install's configured publication content base URL, or null when unconfigured. */
    readonly contentBaseUrl?: string | null;
    /** Publication URL style ("subdomain" or "path"). Defaults to "subdomain" when contentBaseUrl is set. */
    readonly contentUrlStyle?: PublicationUrlStyle | null;
    /** Explicit list of trusted artifact origins (exact scheme + host + port). Default empty []. */
    readonly trustedOrigins?: readonly string[] | null;
    /** This app's own origin; never classified as content or trusted. */
    readonly ownOrigin?: string | null;
}

export interface ResolveEmbedRenderModeOptions {
    /** Active publication URL style; iframes are permitted only when `"subdomain"`. */
    readonly urlStyle?: PublicationUrlStyle | null;
}

export const EMBED_IFRAME_SANDBOX = "allow-scripts" as const;
export const EMBED_MAX_IMAGE_DIMENSION = 8192;

export type EmbedRenderMode =
    | {
          readonly kind: "iframe";
          readonly initialState: "idle";
          readonly originClass: "content";
          readonly sandbox: typeof EMBED_IFRAME_SANDBOX;
          readonly referrerPolicy: "no-referrer";
          readonly loading: "lazy";
          readonly allow: "";
          readonly loadsFromHostNotice: false;
      }
    | {
          readonly kind: "media";
          readonly mediaType: "image" | "video" | "audio";
          readonly initialState: "idle";
          readonly originClass: EmbedOriginClass;
          readonly referrerPolicy: "no-referrer";
          readonly loadsFromHostNotice: boolean;
      }
    | {
          readonly kind: "link-out";
          readonly initialState: "idle";
          readonly originClass: EmbedOriginClass;
          readonly rel: "noopener noreferrer";
          readonly target: "_blank";
          readonly loadsFromHostNotice: false;
      };

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function parseHttpsUrl(raw: string | null | undefined): URL | null {
    if (typeof raw !== "string" || raw.length === 0) return null;
    try {
        const parsed = new URL(raw);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
        return parsed;
    } catch {
        return null;
    }
}

function matchesContentOrigin(parsed: URL, config: EmbedOriginConfig): boolean {
    const base = parseHttpsUrl(config.contentBaseUrl);
    if (!base) return false;
    if (parsed.port !== base.port) return false;

    const basePath = base.pathname.replace(/\/+$/, "");
    if (basePath !== "" && !parsed.pathname.startsWith(`${basePath}/`)) return false;

    const style: PublicationUrlStyle = config.contentUrlStyle === "path" ? "path" : "subdomain";
    if (style === "path") {
        if (parsed.origin !== base.origin) return false;
        const afterBase = parsed.pathname.slice(basePath.length + 1);
        const token = afterBase.split("/", 1)[0];
        return token.length > 0;
    }

    const baseHost = base.hostname.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith(`.${baseHost}`)) return false;
    const subdomain = host.slice(0, -(baseHost.length + 1));
    return DNS_LABEL_RE.test(subdomain);
}

/**
 * Classifies a validated HTTPS embed URL into `"content"`, `"trusted"`, or
 * `"external"` (§E.1). Supports both `subdomain` and `path` publication styles.
 */
export function classifyEmbedOrigin(
    url: string,
    config: EmbedOriginConfig = {},
): EmbedOriginClass {
    const parsed = parseHttpsUrl(url);
    if (!parsed) return "external";

    const ownParsed = parseHttpsUrl(config.ownOrigin);
    if (ownParsed && parsed.origin === ownParsed.origin) return "external";

    if (matchesContentOrigin(parsed, config)) return "content";

    const trustedList = config.trustedOrigins ?? [];
    for (const entry of trustedList) {
        const trusted = parseHttpsUrl(entry);
        if (trusted && parsed.origin === trusted.origin) return "trusted";
    }

    return "external";
}

function isIframeEligible(
    embed: ArtifactEmbedContent,
    originClass: EmbedOriginClass,
    options: ResolveEmbedRenderModeOptions,
): boolean {
    if (originClass !== "content" || options.urlStyle !== "subdomain") return false;
    if (embed.access !== "open") return false;
    if (embed.kind === "interactive_code") return true;
    if (embed.kind === "document") {
        return embed.mime_type === "text/html" || embed.mime_type === "application/pdf";
    }
    return false;
}

/**
 * Resolves the render mode for an embed per §E.3 / §E.4 / §E.5 / O7 / O8 / O10.
 * Initial state is ALWAYS `"idle"` (click-to-load for every origin class).
 */
export function resolveEmbedRenderMode(
    embed: ArtifactEmbedContent,
    originClass: EmbedOriginClass,
    options: ResolveEmbedRenderModeOptions = {},
): EmbedRenderMode {
    if (embed.kind === "image" || embed.kind === "video" || embed.kind === "audio") {
        return {
            kind: "media",
            mediaType: embed.kind,
            initialState: "idle",
            originClass,
            referrerPolicy: "no-referrer",
            loadsFromHostNotice: originClass !== "content",
        };
    }

    if (isIframeEligible(embed, originClass, options)) {
        return {
            kind: "iframe",
            initialState: "idle",
            originClass: "content",
            sandbox: EMBED_IFRAME_SANDBOX,
            referrerPolicy: "no-referrer",
            loading: "lazy",
            allow: "",
            loadsFromHostNotice: false,
        };
    }

    return {
        kind: "link-out",
        initialState: "idle",
        originClass,
        rel: "noopener noreferrer",
        target: "_blank",
        loadsFromHostNotice: false,
    };
}

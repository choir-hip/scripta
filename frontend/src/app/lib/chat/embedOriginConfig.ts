import type { EmbedOriginConfig, PublicationUrlStyle } from "./embeds/originPolicy";

const PUBLICATION_BASE_URL_ENV = "PUBLICATION_BASE_URL";
const PUBLICATION_URL_STYLE_ENV = "PUBLICATION_URL_STYLE";
const FRONTEND_URL_ENV = "FRONTEND_URL";

type Env = Record<string, string | undefined>;

function normalizeHttpsBaseUrl(raw: string | undefined): string | null {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
            return null;
        }
        const path = parsed.pathname.replace(/\/+$/, "");
        return `${parsed.origin}${path}`;
    } catch {
        return null;
    }
}

function normalizeHttpOrigin(raw: string | undefined): string | null {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return null;
        }
        return parsed.origin;
    } catch {
        return null;
    }
}

/**
 * Reads runtime publication origin settings for chat URL embed classification
 * (S6 §E.1, §E.5). Uses computed env-object keys so Next.js evaluates them
 * per request after `connection()` rather than inlining at build time.
 */
export function readEmbedOriginConfig(env: Env = process.env): EmbedOriginConfig {
    const contentBaseUrl = normalizeHttpsBaseUrl(env[PUBLICATION_BASE_URL_ENV]);
    const rawStyle = env[PUBLICATION_URL_STYLE_ENV]?.trim().toLowerCase();
    const contentUrlStyle: PublicationUrlStyle | null =
        contentBaseUrl === null
            ? null
            : rawStyle === "path"
              ? "path"
              : "subdomain";
    const ownOrigin = normalizeHttpOrigin(env[FRONTEND_URL_ENV]);
    return {
        contentBaseUrl,
        contentUrlStyle,
        ownOrigin,
    };
}

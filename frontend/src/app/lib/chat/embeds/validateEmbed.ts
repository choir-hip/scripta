// Closed-schema validator for `x.artifact.embed` payloads (S6 Design D.1-D.4).
// Kept independent of backend/ runtime code per frontend build boundaries;
// parity with backend/src/modules/agent-threads/embedValidator.ts is verified
// against packages/contracts/fixtures/artifact-embed-vectors.json.

import type {
    ArtifactEmbedAccess,
    ArtifactEmbedContent,
    ArtifactEmbedKind,
    ArtifactEmbedRefusalReason,
    ArtifactEmbedRuntime,
} from "@mike/contracts";
import { isUserId } from "../matrix/validate";

export const ARTIFACT_EMBED_EVENT_TYPE = "x.artifact.embed" as const;

export const EMBED_LIMITS = {
    maxContentBytes: 4096,
    maxUrlBytes: 2048,
    maxTitleCodePoints: 80,
    maxVersionNumber: 0x7fffffff,
    maxDepth: 3,
} as const;

export interface ValidateEmbedOptions {
    /** Expected sender Matrix user ID (`outcome.sender`); enforces `principal === sender`. */
    readonly sender?: string;
    /** This app's own origin (`FRONTEND_URL` / `window.location.origin`); refuses `own-origin-url`. */
    readonly ownOrigin?: string | null;
}

export type EmbedValidationResult =
    | { readonly ok: true; readonly value: ArtifactEmbedContent }
    | { readonly ok: false; readonly reason: ArtifactEmbedRefusalReason };

const TOP_LEVEL_KEYS = [
    "v",
    "kind",
    "url",
    "title",
    "mime_type",
    "version",
    "access",
    "size_bytes",
    "agent_attribution",
] as const;
const TOP_LEVEL_KEY_SET: ReadonlySet<string> = new Set(TOP_LEVEL_KEYS);

const VERSION_KEYS = ["n", "living"] as const;
const VERSION_KEY_SET: ReadonlySet<string> = new Set(VERSION_KEYS);

const ATTRIBUTION_KEYS = ["principal", "on_behalf_of", "runtime"] as const;
const ATTRIBUTION_KEY_SET: ReadonlySet<string> = new Set(ATTRIBUTION_KEYS);

const VALID_KINDS: ReadonlySet<string> = new Set<ArtifactEmbedKind>([
    "document",
    "image",
    "video",
    "audio",
    "interactive_code",
    "external",
]);

const MIME_ALLOWLIST: Record<Exclude<ArtifactEmbedKind, "external">, ReadonlySet<string>> = {
    document: new Set(["application/pdf", "text/markdown", "text/plain", "text/html"]),
    image: new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]),
    video: new Set(["video/mp4", "video/webm", "video/quicktime"]),
    audio: new Set(["audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg"]),
    interactive_code: new Set(["text/html"]),
};

const ALL_ALLOWED_MIMES: ReadonlySet<string> = new Set(
    Object.values(MIME_ALLOWLIST).flatMap((set) => [...set]),
);

const VISIBLE_ASCII = /^[\x21-\x7e]+$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const DISALLOWED_TITLE_CHARS =
    /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/;

const textEncoder = new TextEncoder();

const fail = (reason: ArtifactEmbedRefusalReason): EmbedValidationResult => ({ ok: false, reason });

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function inspectStructure(node: unknown, depth: number, seen: Set<object>): boolean {
    if (node === null) return true;
    const t = typeof node;
    if (t === "string" || t === "number" || t === "boolean") return true;
    if (t !== "object") return false;
    if (depth > EMBED_LIMITS.maxDepth) return false;
    const obj = node as object;
    if (seen.has(obj)) return false;
    seen.add(obj);
    if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i += 1) {
            if (!inspectStructure(obj[i], depth + 1, seen)) return false;
        }
        seen.delete(obj);
        return true;
    }
    if (!isPlainObject(obj) || hasOwn(obj, "__proto__")) return false;
    for (const key of Object.keys(obj)) {
        if (!inspectStructure(obj[key], depth + 1, seen)) return false;
    }
    seen.delete(obj);
    return true;
}

function checkClosedKeys(
    obj: Record<string, unknown>,
    required: readonly string[],
    allowed: ReadonlySet<string>,
): "ok" | "missing-field" | "extra-field" {
    for (const key of required) {
        if (!hasOwn(obj, key)) return "missing-field";
    }
    for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) return "extra-field";
    }
    return "ok";
}

function validateUrl(url: unknown, ownOrigin?: string | null): "ok" | "invalid-url" | "own-origin-url" {
    if (typeof url !== "string" || url.length === 0 || url.length > EMBED_LIMITS.maxUrlBytes) {
        return "invalid-url";
    }
    if (!VISIBLE_ASCII.test(url) || url.includes("\\") || url.includes("#")) return "invalid-url";
    if (!/^https:\/\//i.test(url)) return "invalid-url";

    const afterScheme = url.slice(8);
    const authority = afterScheme.split(/[/?]/, 1)[0];
    if (
        authority.length === 0 ||
        authority.includes("@") ||
        authority.includes("[") ||
        authority.includes("]")
    ) {
        return "invalid-url";
    }
    const colonIdx = authority.indexOf(":");
    if (colonIdx !== -1) {
        if (authority.indexOf(":", colonIdx + 1) !== -1 || authority.slice(colonIdx + 1) !== "443") {
            return "invalid-url";
        }
    }

    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return "invalid-url";
    }

    const host = parsed.hostname.toLowerCase();
    if (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal")
    ) {
        return "invalid-url";
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return "invalid-url";

    const labels = host.split(".");
    if (labels.length < 2 || host.length > 253 || labels.some((label) => !DNS_LABEL.test(label))) {
        return "invalid-url";
    }

    if (ownOrigin) {
        try {
            if (parsed.origin === new URL(ownOrigin).origin) return "own-origin-url";
        } catch {
            // Ignore invalid ownOrigin option rather than accepting/rejecting on caller config error.
        }
    }
    return "ok";
}

function isValidTitle(title: unknown): title is string | null {
    if (title === null) return true;
    if (typeof title !== "string" || title.length === 0) return false;
    if (LONE_SURROGATE.test(title) || DISALLOWED_TITLE_CHARS.test(title)) return false;
    if (title.trim() !== title || title.normalize("NFC") !== title) return false;
    return [...title].length <= EMBED_LIMITS.maxTitleCodePoints;
}

function isValidMimeType(kind: ArtifactEmbedKind, mimeType: unknown): mimeType is string | null {
    if (mimeType === null) return true;
    if (typeof mimeType !== "string") return false;
    if (kind === "external") return ALL_ALLOWED_MIMES.has(mimeType);
    return MIME_ALLOWLIST[kind].has(mimeType);
}

function isValidAccess(access: unknown): access is ArtifactEmbedAccess {
    return access === "open" || access === "gated" || access === null;
}

function isValidRuntime(runtime: unknown): runtime is ArtifactEmbedRuntime {
    return runtime === "private-agent" || runtime === "computer";
}

/** Validate an untrusted `x.artifact.embed` event content object against D.1-D.4. */
export function validateEmbed(
    content: unknown,
    options: ValidateEmbedOptions = {},
): EmbedValidationResult {
    let serialized: string;
    try {
        if (!isPlainObject(content) || !inspectStructure(content, 1, new Set())) {
            return fail("invalid-schema");
        }
        serialized = JSON.stringify(content);
    } catch {
        return fail("invalid-schema");
    }
    if (textEncoder.encode(serialized).byteLength > EMBED_LIMITS.maxContentBytes) {
        return fail("content-too-large");
    }

    if (!hasOwn(content, "v")) return fail("missing-field");
    if (content.v !== 1) return fail("unknown-version");

    const topKeys = checkClosedKeys(content, TOP_LEVEL_KEYS, TOP_LEVEL_KEY_SET);
    if (topKeys !== "ok") return fail(topKeys);

    const rawKind = content.kind;
    if (typeof rawKind !== "string" || !VALID_KINDS.has(rawKind)) return fail("invalid-kind");
    const kind = rawKind as ArtifactEmbedKind;

    const urlStatus = validateUrl(content.url, options.ownOrigin);
    if (urlStatus !== "ok") return fail(urlStatus);
    const url = content.url as string;

    if (!isValidTitle(content.title)) return fail("invalid-title");
    const title = content.title;

    if (!isValidMimeType(kind, content.mime_type)) return fail("invalid-mime-type");
    const mimeType = content.mime_type;

    const rawVersion = content.version;
    if (!isPlainObject(rawVersion)) return fail("invalid-version");
    const versionKeys = checkClosedKeys(rawVersion, VERSION_KEYS, VERSION_KEY_SET);
    if (versionKeys !== "ok") return fail(versionKeys);
    const versionN = rawVersion.n;
    const versionLiving = rawVersion.living;
    if (
        versionN !== null &&
        (typeof versionN !== "number" ||
            !Number.isInteger(versionN) ||
            versionN < 1 ||
            versionN > EMBED_LIMITS.maxVersionNumber)
    ) {
        return fail("invalid-version");
    }
    if (typeof versionLiving !== "boolean") return fail("invalid-version");

    if (!isValidAccess(content.access)) return fail("invalid-access");
    const access = content.access;

    const sizeBytes = content.size_bytes;
    if (
        sizeBytes !== null &&
        (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
    ) {
        return fail("invalid-size");
    }

    const rawAttribution = content.agent_attribution;
    if (!isPlainObject(rawAttribution)) return fail("invalid-attribution");
    const attrKeys = checkClosedKeys(rawAttribution, ATTRIBUTION_KEYS, ATTRIBUTION_KEY_SET);
    if (attrKeys !== "ok") return fail(attrKeys);
    const principal = rawAttribution.principal;
    const onBehalfOf = rawAttribution.on_behalf_of;
    const runtime = rawAttribution.runtime;
    if (!isUserId(principal) || !isUserId(onBehalfOf) || !isValidRuntime(runtime)) {
        return fail("invalid-attribution");
    }
    if (options.sender !== undefined && principal !== options.sender) {
        return fail("principal-mismatch");
    }

    return {
        ok: true,
        value: {
            v: 1,
            kind,
            url,
            title,
            mime_type: mimeType,
            version: { n: versionN, living: versionLiving },
            access,
            size_bytes: sizeBytes,
            agent_attribution: {
                principal,
                on_behalf_of: onBehalfOf,
                runtime,
            },
        },
    };
}

export { validateEmbed as validateArtifactEmbed };

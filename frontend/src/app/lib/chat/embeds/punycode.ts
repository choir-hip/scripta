// Zero-dependency RFC 3492 Punycode decoder and safe host formatter for
// uniform URL embeds (S6 §E.2 / §D.1). Never returns path, query, or fragment.

const BASE = 36;
const TMIN = 1;
const TMAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;
const MAX_CODE_POINT = 0x10ffff;
const MAX_INT = 0x7fffffff;

// Disallow control, whitespace, URL delimiter, bidi control, or zero-width characters in decoded labels.
const UNSAFE_DECODED_CHAR =
    /[\u0000-\u0020\u007f-\u009f\s/:?#@\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/;

function adapt(deltaInput: number, numPoints: number, firstTime: boolean): number {
    let delta = firstTime ? Math.floor(deltaInput / DAMP) : deltaInput >> 1;
    delta += Math.floor(delta / numPoints);
    let k = 0;
    const limit = Math.floor(((BASE - TMIN) * TMAX) / 2);
    while (delta > limit) {
        delta = Math.floor(delta / (BASE - TMIN));
        k += BASE;
    }
    return k + Math.floor(((BASE - TMIN + 1) * delta) / (delta + SKEW));
}

function decodeDigit(code: number): number {
    if (code >= 48 && code <= 57) return code - 22; // '0'..'9' -> 26..35
    if (code >= 65 && code <= 90) return code - 65; // 'A'..'Z' -> 0..25
    if (code >= 97 && code <= 122) return code - 97; // 'a'..'z' -> 0..25
    return -1;
}

/**
 * Decodes the body of a single `xn--` Punycode label (the substring after `"xn--"`),
 * returning `null` if malformed, overflowing, or containing unsafe characters.
 */
export function decodePunycodeLabel(encoded: string): string | null {
    if (encoded.length === 0) return null;

    const lastDash = encoded.lastIndexOf("-");
    const output: string[] = [];
    let index = 0;

    if (lastDash !== -1) {
        for (let j = 0; j < lastDash; j += 1) {
            const code = encoded.charCodeAt(j);
            if (code >= 0x80) return null;
            output.push(encoded[j]);
        }
        index = lastDash + 1;
    }

    let n = INITIAL_N;
    let i = 0;
    let bias = INITIAL_BIAS;

    while (index < encoded.length) {
        const oldi = i;
        let w = 1;
        for (let k = BASE; ; k += BASE) {
            if (index >= encoded.length) return null;
            const digit = decodeDigit(encoded.charCodeAt(index));
            index += 1;
            if (digit < 0) return null;
            if (digit > Math.floor((MAX_INT - i) / w)) return null;
            i += digit * w;
            const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
            if (digit < t) break;
            w *= BASE - t;
        }

        const outLen = output.length + 1;
        bias = adapt(i - oldi, outLen, oldi === 0);
        n += Math.floor(i / outLen);
        i %= outLen;

        if (n > MAX_CODE_POINT || (n >= 0xd800 && n <= 0xdfff)) return null;
        output.splice(i, 0, String.fromCodePoint(n));
        i += 1;
    }

    const decoded = output.join("");
    if (UNSAFE_DECODED_CHAR.test(decoded)) return null;
    return decoded;
}

/** Decodes any `xn--` labels in a lowercase ASCII DNS hostname. */
export function decodePunycodeHostname(hostname: string): string {
    if (!hostname) return "";
    return hostname
        .split(".")
        .map((label) => {
            const lower = label.toLowerCase();
            if (!lower.startsWith("xn--")) return lower;
            const decoded = decodePunycodeLabel(lower.slice(4));
            return decoded ?? lower;
        })
        .join(".");
}

export interface EmbedHostInfo {
    readonly asciiHost: string;
    readonly decodedHost: string;
    readonly isPunycode: boolean;
    readonly display: string;
}

/**
 * Extracts and formats the host of an HTTP(S) URL for display, showing both
 * decoded Unicode and `xn--` punycode forms side-by-side when punycode is
 * present. Never returns path, query, or fragment strings.
 */
export function describeEmbedHost(url: string): EmbedHostInfo | null {
    if (typeof url !== "string" || url.length === 0) return null;
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const asciiHostname = parsed.hostname.toLowerCase();

    const portSuffix = parsed.port ? `:${parsed.port}` : "";
    const decodedHostname = decodePunycodeHostname(asciiHostname);
    const asciiHost = `${asciiHostname}${portSuffix}`;
    const decodedHost = `${decodedHostname}${portSuffix}`;
    const isPunycode = decodedHostname !== asciiHostname;
    const display = isPunycode ? `${decodedHost} (${asciiHost})` : asciiHost;

    return {
        asciiHost,
        decodedHost,
        isPunycode,
        display,
    };
}

/** Formats an embed URL's host for display without exposing path or query text. */
export function formatEmbedHost(url: string): string {
    return describeEmbedHost(url)?.display ?? "";
}

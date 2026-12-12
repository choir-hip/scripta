// The homeserver's address, as the backend bridge reports it, checked before
// anything is sent to it.

export interface BaseUrlPolicy {
    /**
     * Allow plain http to a loopback host (localhost, 127.0.0.0/8, ::1). For
     * local development only, as the backend allows for its own link to the
     * homeserver (backend/src/lib/matrixIdentityConfig.ts). Off by default.
     */
    readonly allowLoopbackHttp?: boolean;
}

/** A checked base URL: an origin and an optional plain path, without a trailing slash. */
export type HomeserverBase = string & { readonly __homeserverBase: unique symbol };

function isLoopbackHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

const SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;

/**
 * Accepts `https://host[:port][/plain/path]`. Refuses: another scheme; plain
 * http except to loopback when the policy allows it; credentials; a query or
 * fragment; percent-escapes, backslashes, dot segments, empty segments and
 * anything the URL parser would rewrite.
 */
export function checkHomeserverBase(raw: unknown, policy: BaseUrlPolicy = {}): HomeserverBase | null {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return null;
    // Visible ASCII only, and no "@" (credentials), "?" or "#" (a query or
    // fragment), "%" (escapes) or backslash anywhere.
    if (!/^[\x21-\x7e]+$/.test(raw) || /[\\%@?#]/.test(raw)) return null;
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.protocol === "http:") {
        if (!policy.allowLoopbackHttp || !isLoopbackHost(url.hostname)) return null;
    } else if (url.protocol !== "https:") {
        return null;
    }
    const path = url.pathname.replace(/\/$/, "");
    if (path !== "" && !path.slice(1).split("/").every((s) => SEGMENT.test(s))) return null;
    const base = `${url.origin}${path}`;
    // Whatever the parser normalised (case, a default port, a dot segment) must be what was given.
    if (raw.replace(/\/$/, "").toLowerCase() !== base.toLowerCase()) return null;
    return base as HomeserverBase;
}

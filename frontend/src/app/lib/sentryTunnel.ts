/**
 * The browser's error reports reach Sentry through this origin (so ad
 * blockers that block *.sentry.io do not hide them), by way of our own route
 * at SENTRY_TUNNEL_PATH, never a rewrite.
 *
 * Sentry's `tunnelRoute` build option used a Next rewrite, which proxies the
 * browser's request with every header it carried: the session cookie,
 * X-Forwarded-For / X-Real-IP from the reverse proxy, the user agent and the
 * referring page all reached Sentry's ingest. It also took the Sentry org and
 * project from the query string, so it proxied to any project. This route
 * forwards only the envelope's bytes, with a fixed header set, to the one
 * project this build is configured for, and answers with the status alone.
 * frontend/src/__tests__/sentryTunnel.config.test.ts fails if the rewrite
 * comes back.
 */

import { MIKE_SENTRY_DSN, resolveDsn } from "@/shared/lib/sentryEvent";

export const SENTRY_TUNNEL_PATH = "/monitoring";

/**
 * Browser error events are a few kilobytes (the privacy boundary keeps only
 * tags, frames and ids; replay and attachments are off). A megabyte leaves
 * room for long stacks and refuses anything that is not an error report.
 */
export const MAX_TUNNEL_ENVELOPE_BYTES = 1_000_000;

/** How long the route waits for Sentry before giving up. */
export const TUNNEL_UPSTREAM_TIMEOUT_MS = 10_000;

/**
 * Every header the route sends to Sentry, and their values. Nothing from the
 * browser's request is copied: no cookie, authorization, referer,
 * X-Forwarded-* or X-Real-IP, and not the visitor's user agent either. The
 * envelope does not need it (the privacy boundary already keeps only the
 * browser's name and version, from the event), and a full user-agent string
 * helps fingerprint a person, so a fixed one names the sender instead.
 */
export const TUNNEL_UPSTREAM_HEADERS: Readonly<Record<string, string>> = Object.freeze({
    "content-type": "application/x-sentry-envelope",
    "user-agent": "sentry-tunnel",
});

/** Content types the Sentry browser transport sends (none for byte bodies). */
const ACCEPTED_CONTENT_TYPES = new Set(["text/plain", "application/x-sentry-envelope"]);

/** Sentry's SaaS ingest hosts: o<org>.ingest[.<region>].sentry.io. */
const SAAS_INGEST_HOST = /^o\d+\.ingest(?:\.[a-z]{2})?\.sentry\.io$/;

export type TunnelTarget = {
    publicKey: string;
    host: string;
    projectId: string;
    /** Sentry's envelope endpoint for that project. */
    envelopeUrl: string;
};

/**
 * Where the tunnel forwards for this DSN, or null when the DSN is not a
 * Sentry SaaS DSN (a self-hosted or local Sentry is posted to directly, as
 * before: no ad blocker lists it) or does not parse.
 */
export function tunnelTarget(dsn: string | undefined): TunnelTarget | null {
    if (!dsn) return null;
    let url: URL;
    try {
        url = new URL(dsn);
    } catch {
        return null;
    }
    const projectId = url.pathname.replace(/^\//, "");
    if (
        url.protocol !== "https:" ||
        !url.username ||
        url.password ||
        url.port ||
        !SAAS_INGEST_HOST.test(url.hostname) ||
        !/^\d+$/.test(projectId)
    ) {
        return null;
    }
    return {
        publicKey: url.username,
        host: url.hostname,
        projectId,
        envelopeUrl: `https://${url.hostname}/api/${projectId}/envelope/`,
    };
}

/**
 * The DSN the browser bundle was built with, for the route. NEXT_PUBLIC_*
 * values are inlined at build time on the server as in the browser (so they
 * stay literal here), making this the resolution instrumentation-client.ts
 * makes: "" when reporting is disabled.
 */
export function configuredBrowserDsn(): string {
    return resolveDsn({
        disabled: process.env.NEXT_PUBLIC_SENTRY_DISABLED,
        dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
        fallback: MIKE_SENTRY_DSN.frontend,
    }).dsn;
}

/** The `tunnel` option for the browser SDK: our route, for SaaS DSNs only. */
export function browserTunnel(dsn: string | undefined): string | undefined {
    return tunnelTarget(dsn) ? SENTRY_TUNNEL_PATH : undefined;
}

const empty = (status: number) => new Response(null, { status });

/** The request body, or null once it passes `limit` bytes. */
async function readBounded(request: Request, limit: number): Promise<Uint8Array | null> {
    if (!request.body) return new Uint8Array();
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
            await reader.cancel();
            return null;
        }
        chunks.push(value);
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return body;
}

/** The DSN named in the envelope's first line, which must be a JSON object. */
function envelopeDsn(body: Uint8Array): string | null {
    const newline = body.indexOf(0x0a);
    const headerLine = new TextDecoder().decode(newline < 0 ? body : body.subarray(0, newline));
    try {
        const header: unknown = JSON.parse(headerLine);
        if (header && typeof header === "object" && !Array.isArray(header)) {
            const dsn = (header as { dsn?: unknown }).dsn;
            if (typeof dsn === "string") return dsn;
        }
    } catch {
        // Not an envelope.
    }
    return null;
}

/**
 * Handle one POST to the tunnel. `configuredDsn` is the browser's DSN for
 * this build ("" when reporting is disabled); only envelopes for exactly that
 * key, host and project are forwarded.
 */
export async function handleTunnelRequest(
    request: Request,
    configuredDsn: string,
    send: typeof fetch = fetch,
): Promise<Response> {
    const target = tunnelTarget(configuredDsn);
    // Reporting is off, or posts straight to a self-hosted Sentry: no tunnel.
    if (!target) return empty(404);
    if (request.method !== "POST") return empty(405);

    const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType && !ACCEPTED_CONTENT_TYPES.has(contentType)) return empty(415);

    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_TUNNEL_ENVELOPE_BYTES) return empty(413);
    const body = await readBounded(request, MAX_TUNNEL_ENVELOPE_BYTES);
    if (!body) return empty(413);

    const claimed = tunnelTarget(envelopeDsn(body) ?? undefined);
    if (
        !claimed ||
        claimed.host !== target.host ||
        claimed.projectId !== target.projectId ||
        claimed.publicKey !== target.publicKey
    ) {
        return empty(400);
    }

    try {
        const upstream = await send(target.envelopeUrl, {
            method: "POST",
            headers: { ...TUNNEL_UPSTREAM_HEADERS },
            body: body as BodyInit,
            cache: "no-store",
            credentials: "omit",
            redirect: "error",
            signal: AbortSignal.timeout(TUNNEL_UPSTREAM_TIMEOUT_MS),
        });
        // The status alone: Sentry's response headers and body stay here.
        await upstream.body?.cancel();
        return empty(upstream.status);
    } catch {
        return empty(502);
    }
}

// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { MIKE_SENTRY_DSN } from "@/shared/lib/sentryEvent";
import {
    MAX_TUNNEL_ENVELOPE_BYTES,
    SENTRY_TUNNEL_PATH,
    TUNNEL_RESPONSE_HEADERS,
    TUNNEL_UPSTREAM_HEADERS,
    TUNNEL_UPSTREAM_TIMEOUT_MS,
    browserTunnel,
    configuredBrowserDsn,
    handleTunnelRequest,
    tunnelTarget,
} from "./sentryTunnel";

const DSN = "https://publickey@o123.ingest.us.sentry.io/456";
const ENVELOPE_URL = "https://o123.ingest.us.sentry.io/api/456/envelope/";

/** An envelope whose header names `dsn` (null: names none). */
function envelope(dsn: string | null = DSN, items = '{"type":"event"}\n{"message":"x"}'): string {
    return `${JSON.stringify(dsn === null ? { event_id: "a" } : { dsn, event_id: "a" })}\n${items}`;
}

/** A browser's request as the reverse proxy hands it to Next, signed in. */
function browserRequest(body: BodyInit | null, headers: Record<string, string> = {}, method = "POST"): Request {
    return new Request(`https://app.example.test${SENTRY_TUNNEL_PATH}?o=1&p=2&r=us`, {
        method,
        body,
        headers: {
            "content-type": "text/plain;charset=UTF-8",
            cookie: "__Host-mike-session.0=SECRET0; __Host-mike-session.1=SECRET1; mike-session=LEGACY",
            authorization: "Bearer SECRET",
            "x-forwarded-for": "203.0.113.7",
            "x-forwarded-host": "app.example.test",
            "x-forwarded-proto": "https",
            "x-real-ip": "203.0.113.7",
            forwarded: "for=203.0.113.7",
            referer: "https://app.example.test/assistant/chat/private-id",
            origin: "https://app.example.test",
            "user-agent": "Mozilla/5.0 (Visitor) Browser/1.0",
            "accept-language": "en-GB",
            ...headers,
        },
    });
}

/** Sentry's answer, with headers of its own besides the two the route passes back. */
const UPSTREAM_HEADERS = {
    "x-sentry-rate-limits": "60:error;default:organization, 2700::key",
    "retry-after": "60",
    "set-cookie": "sentry-sc=upstream",
    "x-request-id": "upstream-id",
    "access-control-allow-origin": "*",
};

function upstreamOk(status = 200, headers: Record<string, string> = UPSTREAM_HEADERS) {
    return vi.fn<typeof fetch>(async () => new Response('{"id":"a"}', { status, headers }));
}

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("tunnelTarget", () => {
    it("accepts Sentry SaaS DSNs, with and without a region", () => {
        expect(tunnelTarget(DSN)).toEqual({
            publicKey: "publickey",
            host: "o123.ingest.us.sentry.io",
            projectId: "456",
            envelopeUrl: ENVELOPE_URL,
        });
        expect(tunnelTarget("https://k@o1.ingest.sentry.io/2")?.envelopeUrl).toBe(
            "https://o1.ingest.sentry.io/api/2/envelope/",
        );
        expect(tunnelTarget(MIKE_SENTRY_DSN.frontend)).not.toBeNull();
    });

    it.each([
        ["no DSN", undefined],
        ["an empty DSN", ""],
        ["an unparseable DSN", "not a dsn"],
        ["http", "http://k@o1.ingest.sentry.io/2"],
        ["no public key", "https://o1.ingest.sentry.io/2"],
        ["a secret key", "https://k:secret@o1.ingest.sentry.io/2"],
        ["a port", "https://k@o1.ingest.sentry.io:8443/2"],
        ["a self-hosted host", "https://k@sentry.example.com/2"],
        ["a look-alike host", "https://k@o1.ingest.sentry.io.example.com/2"],
        ["a path before the project", "https://k@o1.ingest.sentry.io/x/2"],
        ["a non-numeric project", "https://k@o1.ingest.sentry.io/abc"],
    ])("refuses %s", (_label, dsn) => {
        expect(tunnelTarget(dsn)).toBeNull();
    });
});

describe("browserTunnel and configuredBrowserDsn", () => {
    it("tunnels SaaS DSNs only", () => {
        expect(browserTunnel(DSN)).toBe("/monitoring");
        expect(browserTunnel("https://k@sentry.example.com/2")).toBeUndefined();
        expect(browserTunnel("")).toBeUndefined();
    });

    it("resolves the browser's DSN the way the browser bundle does", () => {
        vi.stubEnv("NEXT_PUBLIC_SENTRY_DISABLED", "");
        vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
        expect(configuredBrowserDsn()).toBe(MIKE_SENTRY_DSN.frontend);
        vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", DSN);
        expect(configuredBrowserDsn()).toBe(DSN);
        vi.stubEnv("NEXT_PUBLIC_SENTRY_DISABLED", "true");
        expect(configuredBrowserDsn()).toBe("");
    });
});

describe("handleTunnelRequest", () => {
    it("forwards only the envelope's bytes, with exactly the fixed headers, and answers with the status and rate limits alone", async () => {
        const send = upstreamOk(200);
        const body = envelope();
        const response = await handleTunnelRequest(browserRequest(body), DSN, send);

        expect(response.status).toBe(200);
        expect(await response.text()).toBe("");
        expect(Object.fromEntries(response.headers)).toEqual({
            "retry-after": "60",
            "x-sentry-rate-limits": "60:error;default:organization, 2700::key",
        });
        expect(Object.keys(TUNNEL_RESPONSE_HEADERS).sort()).toEqual(["retry-after", "x-sentry-rate-limits"]);

        expect(send).toHaveBeenCalledTimes(1);
        const [url, init] = send.mock.calls[0];
        expect(url).toBe(ENVELOPE_URL);
        expect(init?.method).toBe("POST");
        expect(init?.credentials).toBe("omit");
        expect(init?.redirect).toBe("error");
        // The full outgoing header set, against the allow-list.
        const sent = new Headers(init?.headers);
        expect(Object.fromEntries(sent)).toEqual(TUNNEL_UPSTREAM_HEADERS);
        expect(Object.keys(TUNNEL_UPSTREAM_HEADERS).sort()).toEqual(["content-type", "user-agent"]);
        expect(TUNNEL_UPSTREAM_HEADERS["user-agent"]).not.toContain("Visitor");
        expect(new TextDecoder().decode(init?.body as Uint8Array)).toBe(body);
        // Nothing of the visitor's request appears anywhere in what is sent.
        const everything = JSON.stringify([url, Object.fromEntries(sent), init?.credentials]);
        for (const secret of ["SECRET", "LEGACY", "203.0.113.7", "private-id", "Visitor", "en-GB"]) {
            expect(everything).not.toContain(secret);
        }
    });

    it("passes a rate limit through with Sentry's back-off, so the browser SDK honours it", async () => {
        const response = await handleTunnelRequest(browserRequest(envelope()), DSN, upstreamOk(429));
        expect(response.status).toBe(429);
        expect(response.headers.get("x-sentry-rate-limits")).toBe("60:error;default:organization, 2700::key");
        expect(response.headers.get("retry-after")).toBe("60");
        expect(response.headers.get("set-cookie")).toBeNull();
        expect(response.headers.get("x-request-id")).toBeNull();
    });

    it("passes an HTTP-date Retry-After, and nothing when Sentry sends neither header", async () => {
        const date = "Wed, 21 Oct 2026 07:28:00 GMT";
        const dated = await handleTunnelRequest(browserRequest(envelope()), DSN, upstreamOk(429, { "retry-after": date }));
        expect(Object.fromEntries(dated.headers)).toEqual({ "retry-after": date });
        const bare = await handleTunnelRequest(browserRequest(envelope()), DSN, upstreamOk(429, {}));
        expect([...bare.headers.keys()]).toEqual([]);
    });

    it.each([
        ["markup", "<script>alert(1)</script>"],
        ["a quote", '60:error"'],
        ["too long", `60:${"e".repeat(600)}`],
    ])("drops a rate-limit header that does not look like Sentry's: %s", async (_label, value) => {
        const response = await handleTunnelRequest(
            browserRequest(envelope()),
            DSN,
            upstreamOk(429, { "x-sentry-rate-limits": value, "retry-after": value }),
        );
        expect(response.status).toBe(429);
        expect([...response.headers.keys()]).toEqual([]);
    });

    it("accepts the transport's other body shapes: bytes with no content type, and the envelope type", async () => {
        const bytes = new TextEncoder().encode(envelope());
        const noType = new Request("https://app.example.test/monitoring", { method: "POST", body: bytes });
        noType.headers.delete("content-type");
        const send = upstreamOk();
        expect((await handleTunnelRequest(noType, DSN, send)).status).toBe(200);
        const typed = browserRequest(envelope(), { "content-type": "application/x-sentry-envelope" });
        expect((await handleTunnelRequest(typed, DSN, send)).status).toBe(200);
        expect(send).toHaveBeenCalledTimes(2);
    });

    it("forwards nothing when reporting is disabled or the DSN is not tunnelled", async () => {
        const send = upstreamOk();
        expect((await handleTunnelRequest(browserRequest(envelope()), "", send)).status).toBe(404);
        const selfHosted = "https://k@sentry.example.com/2";
        expect((await handleTunnelRequest(browserRequest(envelope(selfHosted)), selfHosted, send)).status).toBe(404);
        expect(send).not.toHaveBeenCalled();
    });

    it("refuses methods other than POST", async () => {
        const send = upstreamOk();
        const response = await handleTunnelRequest(browserRequest(null, {}, "GET"), DSN, send);
        expect(response.status).toBe(405);
        expect(send).not.toHaveBeenCalled();
    });

    it.each([
        ["another org's host", "https://publickey@o999.ingest.us.sentry.io/456"],
        ["another region", "https://publickey@o123.ingest.de.sentry.io/456"],
        ["another project", "https://publickey@o123.ingest.us.sentry.io/457"],
        ["another public key", "https://otherkey@o123.ingest.us.sentry.io/456"],
        ["a self-hosted host", "https://publickey@sentry.example.com/456"],
        // Look-alikes of the configured organisation's host.
        ["an org with a digit prefixed", "https://publickey@o1123.ingest.us.sentry.io/456"],
        ["an org with a digit appended", "https://publickey@o1231.ingest.us.sentry.io/456"],
        ["an org that is a prefix of ours", "https://publickey@o12.ingest.us.sentry.io/456"],
        ["our host under another domain", "https://publickey@o123.ingest.us.sentry.io.example.com/456"],
        ["our host under a subdomain", "https://publickey@x.o123.ingest.us.sentry.io/456"],
        ["our host with no region", "https://publickey@o123.ingest.sentry.io/456"],
        ["a project with a digit appended", "https://publickey@o123.ingest.us.sentry.io/4567"],
        ["a project that is a prefix of ours", "https://publickey@o123.ingest.us.sentry.io/45"],
        ["a key that extends ours", "https://publickeyx@o123.ingest.us.sentry.io/456"],
    ])("refuses an envelope for %s, so it is no open proxy", async (_label, dsn) => {
        const send = upstreamOk();
        const response = await handleTunnelRequest(browserRequest(envelope(dsn)), DSN, send);
        expect(response.status).toBe(400);
        expect(send).not.toHaveBeenCalled();
    });

    it.each([
        ["no DSN in the header", envelope(null)],
        ["a header that is not JSON", "not json\n{}"],
        ["a header that is an array", '["x"]\n{}'],
        ["a header with a non-string DSN", '{"dsn":7}\n{}'],
        ["a header-only body that is not an object", "null"],
        ["an empty body", ""],
        ["no body at all", null],
    ])("refuses a malformed envelope: %s", async (_label, body) => {
        const send = upstreamOk();
        const response = await handleTunnelRequest(browserRequest(body), DSN, send);
        expect(response.status).toBe(400);
        expect(send).not.toHaveBeenCalled();
    });

    it("accepts an envelope that is only its header line", async () => {
        const send = upstreamOk();
        const response = await handleTunnelRequest(browserRequest(JSON.stringify({ dsn: DSN })), DSN, send);
        expect(response.status).toBe(200);
    });

    it("refuses other content types", async () => {
        const send = upstreamOk();
        const response = await handleTunnelRequest(
            browserRequest(envelope(), { "content-type": "application/json" }),
            DSN,
            send,
        );
        expect(response.status).toBe(415);
        expect(send).not.toHaveBeenCalled();
    });

    it("refuses an oversized body by its declared length without reading it", async () => {
        const send = upstreamOk();
        const response = await handleTunnelRequest(
            browserRequest(envelope(), { "content-length": String(MAX_TUNNEL_ENVELOPE_BYTES + 1) }),
            DSN,
            send,
        );
        expect(response.status).toBe(413);
        expect(send).not.toHaveBeenCalled();
    });

    it("refuses an oversized body that does not declare its length, once it passes the limit", async () => {
        const send = upstreamOk();
        const chunk = new Uint8Array(400_000).fill(0x61);
        let pulled = 0;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulled += 1;
                if (pulled > 10) controller.close();
                else controller.enqueue(chunk);
            },
        });
        const request = new Request("https://app.example.test/monitoring", {
            method: "POST",
            body: stream,
            // @ts-expect-error -- Node's Request needs duplex for a stream body.
            duplex: "half",
        });
        const response = await handleTunnelRequest(request, DSN, send);
        expect(response.status).toBe(413);
        expect(pulled).toBeLessThan(10);
        expect(send).not.toHaveBeenCalled();
    });

    it("assembles a body that arrives in several chunks", async () => {
        const send = upstreamOk();
        const bytes = new TextEncoder().encode(envelope());
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(bytes.subarray(0, 10));
                controller.enqueue(bytes.subarray(10));
                controller.close();
            },
        });
        const request = new Request("https://app.example.test/monitoring", {
            method: "POST",
            body: stream,
            // @ts-expect-error -- Node's Request needs duplex for a stream body.
            duplex: "half",
        });
        expect((await handleTunnelRequest(request, DSN, send)).status).toBe(200);
        expect(new TextDecoder().decode(send.mock.calls[0][1]?.body as Uint8Array)).toBe(envelope());
    });

    it("answers 502 without detail when Sentry cannot be reached", async () => {
        const send = vi.fn(async () => {
            throw new TypeError("fetch failed: getaddrinfo ENOTFOUND o123.ingest.us.sentry.io");
        });
        const response = await handleTunnelRequest(browserRequest(envelope()), DSN, send);
        expect(response.status).toBe(502);
        expect(await response.text()).toBe("");
    });

    it.each([
        ["an upper-case host", "https://publickey@O123.INGEST.US.SENTRY.IO/456"],
        ["the explicit default port", "https://publickey@o123.ingest.us.sentry.io:443/456"],
        ["a query", "https://publickey@o123.ingest.us.sentry.io/456?sentry_key=other&x=https://evil.example"],
        ["a fragment", "https://publickey@o123.ingest.us.sentry.io/456#https://evil.example"],
    ])("sends to the configured DSN's URL, never one built from the envelope: %s", async (_label, dsn) => {
        const send = upstreamOk();
        const response = await handleTunnelRequest(browserRequest(envelope(dsn)), DSN, send);
        expect(response.status).toBe(200);
        expect(send.mock.calls[0][0]).toBe(ENVELOPE_URL);
    });

    it("gives up on an upstream that never answers, with 504", async () => {
        vi.useFakeTimers();
        try {
            let signal: AbortSignal | null | undefined;
            const send = vi.fn<typeof fetch>((_url, init) => {
                signal = init?.signal;
                return new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
                });
            });
            const pending = handleTunnelRequest(browserRequest(envelope()), DSN, send);
            await vi.advanceTimersByTimeAsync(TUNNEL_UPSTREAM_TIMEOUT_MS - 1);
            expect(send).toHaveBeenCalledTimes(1);
            expect(signal?.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            expect(signal?.aborted).toBe(true);
            const response = await pending;
            expect(response.status).toBe(504);
            expect(await response.text()).toBe("");
        } finally {
            vi.useRealTimers();
        }
    });

    it("clears its timer once Sentry answers", async () => {
        vi.useFakeTimers();
        try {
            await handleTunnelRequest(browserRequest(envelope()), DSN, upstreamOk());
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it("handles an upstream answer with no body", async () => {
        const send = vi.fn(async () => new Response(null, { status: 200 }));
        expect((await handleTunnelRequest(browserRequest(envelope()), DSN, send)).status).toBe(200);
    });
});

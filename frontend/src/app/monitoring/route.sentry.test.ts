// @vitest-environment jsdom
//
// jsdom, though this is server code: the other tests of errorReporting.ts
// run in jsdom, and coverage from a node-environment import of that file
// does not merge with theirs (one statement is reported as missed). jsdom
// adds window and document; the sockets, fetch, Request and the SDK used
// here are Node's.
//
// The /monitoring route, end to end on real sockets, with the server-side
// Sentry SDK initialised as sentry.server.config.ts initialises it. The unit
// tests in sentryTunnel.test.ts pass a mocked fetch, so they cannot see what
// the SDK's fetch instrumentation adds on the wire: it adds `sentry-trace`
// and `baggage`, continued from whatever the incoming request claimed. Here a
// visitor sends hostile trace headers, the route forwards to a local
// listener, and the listener's complete header set is checked.
//
// Nothing leaves this machine: the upstream fetch is redirected from the
// (made-up) Sentry host to the listener and refuses every other host, and
// the SDK's own events go to an in-memory transport.
//
// It initialises the real SDK (global state), so vitest.config.mts runs it
// in a process of its own (VM_UNSAFE_TESTS).
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serverSentryOptions } from "@/app/lib/errorReporting";
import { TUNNEL_UPSTREAM_HEADERS } from "@/app/lib/sentryTunnel";

// vitest.config.mts aliases @sentry/nextjs to the browser SDK for jsdom
// tests; this test needs the server SDK the Next server loads.
vi.mock("@sentry/nextjs", async () => {
    const { createRequire: nodeRequire } = await import("node:module");
    return nodeRequire(import.meta.url)("@sentry/nextjs");
});
const Sentry = createRequire(import.meta.url)("@sentry/nextjs") as typeof import("@sentry/nextjs");

const DSN = "https://publickey@o123.ingest.us.sentry.io/456";
const TRACE_ID = "0123456789abcdef0123456789abcdef";
const HOSTILE = {
    "sentry-trace": `${TRACE_ID}-0123456789abcdef-1`,
    traceparent: `00-${TRACE_ID}-0123456789abcdef-01`,
    baggage:
        "sentry-trace_id=" + TRACE_ID +
        ",sentry-public_key=VISITORKEY,sentry-release=VISITOR-VALUE" +
        ",sentry-user_segment=VISITORSEG,sentry-sampled=true,sentry-sample_rate=1,othervendor=VISITOROTHER",
    cookie: "__Host-mike-session.0=SESSIONCHUNK0; __Host-mike-session.1=SESSIONCHUNK1",
    "x-forwarded-for": "203.0.113.7",
    "user-agent": "VisitorBrowser/1.0",
};

/**
 * Every header the listener may receive: the route's fixed two plus the
 * request fields Node's fetch (undici) always sends. Nothing else.
 */
const EXPECTED_UPSTREAM = [
    ...Object.keys(TUNNEL_UPSTREAM_HEADERS),
    "accept",
    "accept-encoding",
    "accept-language",
    "cache-control",
    "connection",
    "content-length",
    "host",
    "pragma",
    "sec-fetch-mode",
].sort();

const received: IncomingMessage["headers"][] = [];
const sdkEnvelopes: unknown[] = [];
let sampledInsideRoute: boolean | undefined;
let listener: Server;
let listenerPort: number;
let app: Server;
let appUrl: string;

function listen(server: Server): Promise<number> {
    return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

beforeAll(async () => {
    // As sentry.server.config.ts, with the transport kept in memory.
    Sentry.init({
        ...serverSentryOptions("server", { SENTRY_DSN: DSN } as unknown as NodeJS.ProcessEnv),
        transport: () => ({
            send: async (envelope: unknown) => {
                sdkEnvelopes.push(envelope);
                return {};
            },
            flush: async () => true,
        }),
    });

    listener = createServer((request, response) => {
        received.push(request.headers);
        request.resume();
        request.on("end", () => response.writeHead(200, { "x-sentry-rate-limits": "60::organization" }).end("{}"));
    });
    listenerPort = await listen(listener);

    // The route behind a plain Node server, which the SDK's HTTP
    // instrumentation sees (it continues the incoming trace as Next does).
    const { POST } = await import("./route");
    app = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        try {
            // traceFlags 1: sampled.
            sampledInsideRoute = Sentry.startSpan({ name: "inside the route" }, (span) => span.spanContext().traceFlags === 1);
            const headers = new Headers();
            for (const [name, value] of Object.entries(request.headers)) {
                if (typeof value === "string") headers.set(name, value);
            }
            const answer = await POST(
                new Request(`${appUrl}${request.url}`, { method: "POST", headers, body: Buffer.concat(chunks) }),
            );
            response.writeHead(answer.status, Object.fromEntries(answer.headers)).end();
        } catch (error) {
            response.writeHead(500).end(String(error));
        }
    });
    appUrl = `http://127.0.0.1:${await listen(app)}`;
});

// Per test: vitest.config.mts undoes stubbed globals and env after each one.
const realFetch = globalThis.fetch;
beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", DSN);
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DISABLED", "");
    // The route's fetch reaches the listener instead of the made-up Sentry
    // host, through the real (instrumented) fetch; anything else is refused.
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname !== "o123.ingest.us.sentry.io") throw new Error(`refused: ${url.hostname}`);
        return realFetch(`http://127.0.0.1:${listenerPort}${url.pathname}`, init);
    });
});

afterAll(async () => {
    for (const server of [app, listener]) {
        server?.closeAllConnections();
        await new Promise((resolve) => server?.close(resolve));
    }
    await Sentry.close();
});

describe("/monitoring with the server SDK running", () => {
    it("forwards no trace header, nothing a visitor sent, and does not let a visitor switch tracing on", async () => {
        const envelope = `${JSON.stringify({ dsn: DSN, event_id: TRACE_ID })}\n{"type":"event"}\n{"message":"x"}`;
        const response = await realFetch(`${appUrl}/monitoring`, {
            method: "POST",
            headers: { "content-type": "text/plain;charset=UTF-8", ...HOSTILE },
            body: envelope,
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("x-sentry-rate-limits")).toBe("60::organization");

        expect(received).toHaveLength(1);
        const headers = received[0];
        // Printed so a reviewer can read the complete set the listener got.
        console.info("headers received by the stand-in for Sentry:", JSON.stringify(headers, null, 2));
        expect(Object.keys(headers).sort()).toEqual(EXPECTED_UPSTREAM);
        for (const [name, value] of Object.entries(TUNNEL_UPSTREAM_HEADERS)) expect(headers[name]).toBe(value);
        expect(headers["content-length"]).toBe(String(Buffer.byteLength(envelope)));
        const everything = JSON.stringify(headers);
        for (const visitor of ["VISITOR", "SESSIONCHUNK", "203.0.113.7", TRACE_ID, "sentry-trace", "sentry-public_key"]) {
            expect(everything).not.toContain(visitor);
        }

        // The incoming `sampled=true` did not turn tracing on for the request.
        expect(sampledInsideRoute).toBe(false);
        expect(sdkEnvelopes).toEqual([]);
    });
});

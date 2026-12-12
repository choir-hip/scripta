// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TUNNEL_UPSTREAM_HEADERS } from "@/app/lib/sentryTunnel";
import { MIKE_SENTRY_DSN } from "@/shared/lib/sentryEvent";
import { DELETE, GET, PATCH, POST, PUT } from "./route";

const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));

function report(dsn: string, method = "POST"): Request {
    return new Request("https://app.example.test/monitoring", {
        method,
        ...(method === "POST" ? { body: `${JSON.stringify({ dsn })}\n{"type":"event"}\n{}` } : {}),
        headers: {
            "content-type": "text/plain;charset=UTF-8",
            cookie: "__Host-mike-session=SECRET",
            "x-forwarded-for": "203.0.113.7",
        },
    });
}

describe("the /monitoring Sentry tunnel route", () => {
    beforeEach(() => {
        fetchMock.mockClear();
        vi.stubGlobal("fetch", fetchMock);
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
    });

    it("forwards a report for the build's own DSN, with the fixed headers only", async () => {
        vi.stubEnv("NEXT_PUBLIC_SENTRY_DISABLED", "");
        vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
        const response = await POST(report(MIKE_SENTRY_DSN.frontend));
        expect(response.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toMatch(/^https:\/\/o\d+\.ingest\.us\.sentry\.io\/api\/\d+\/envelope\/$/);
        expect(Object.fromEntries(new Headers(init?.headers))).toEqual(TUNNEL_UPSTREAM_HEADERS);
    });

    it("forwards nothing when reporting is disabled", async () => {
        vi.stubEnv("NEXT_PUBLIC_SENTRY_DISABLED", "true");
        expect((await POST(report(MIKE_SENTRY_DSN.frontend))).status).toBe(404);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("forwards nothing for an operator's self-hosted DSN, which the browser posts to directly", async () => {
        const selfHosted = "https://k@sentry.example.com/2";
        vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", selfHosted);
        expect((await POST(report(selfHosted))).status).toBe(404);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("answers other methods without forwarding", async () => {
        vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
        for (const handler of [GET, PUT, PATCH, DELETE]) {
            expect((await handler(report(MIKE_SENTRY_DSN.frontend, "GET"))).status).toBe(405);
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

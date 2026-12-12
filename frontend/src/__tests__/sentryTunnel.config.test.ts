// @vitest-environment node
//
// Sentry's `tunnelRoute` build option is a Next rewrite: it proxies the
// browser's request to Sentry's ingest with every header the browser sent
// (the session cookie, the reverse proxy's X-Forwarded-For), for whichever
// org and project the query string names. Browser reports go through our own
// route instead (src/app/monitoring/route.ts). This evaluates the real
// next.config.ts, as withSentryConfig wraps it, and fails if any rewrite
// sends a request off this origin, or one is taken for the tunnel path.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SENTRY_TUNNEL_PATH } from "@/app/lib/sentryTunnel";

type Rewrite = { source: string; destination: string };

async function allRewrites(): Promise<Rewrite[]> {
    vi.resetModules();
    const config = (await import("../../next.config")).default as {
        rewrites?: () => Promise<Rewrite[] | { beforeFiles?: Rewrite[]; afterFiles?: Rewrite[]; fallback?: Rewrite[] }>;
    };
    const result = (await config.rewrites?.()) ?? [];
    return Array.isArray(result)
        ? result
        : [...(result.beforeFiles ?? []), ...(result.afterFiles ?? []), ...(result.fallback ?? [])];
}

describe("the Sentry tunnel is our route, never a rewrite", () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("next.config.ts sets no tunnelRoute", () => {
        const source = readFileSync(path.join(__dirname, "..", "..", "next.config.ts"), "utf8")
            // Comments may explain why it is gone.
            .replace(/\/\/.*$/gm, "")
            .replace(/\/\*[\s\S]*?\*\//g, "");
        expect(source).not.toMatch(/tunnelRoute/);
    });

    it("fixes the browser's DSN at build time for the server bundle too, set or unset", async () => {
        // Values under `env` are inlined into every bundle; without them the
        // /monitoring route would read the server's run-time environment and
        // could disagree with the DSN the browser bundle was built with.
        for (const [dsn, disabled] of [[undefined, undefined], ["https://k@o1.ingest.us.sentry.io/2", "true"]]) {
            vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", dsn);
            vi.stubEnv("NEXT_PUBLIC_SENTRY_DISABLED", disabled);
            vi.resetModules();
            const config = (await import("../../next.config")).default as { env?: Record<string, string> };
            expect(config.env?.NEXT_PUBLIC_SENTRY_DSN).toBe(dsn ?? "");
            expect(config.env?.NEXT_PUBLIC_SENTRY_DISABLED).toBe(disabled ?? "");
        }
    });

    it("no rewrite leaves this origin or claims the tunnel path", async () => {
        const rewrites = await allRewrites();
        expect(rewrites.length).toBeGreaterThan(0);
        for (const rewrite of rewrites) {
            expect(rewrite.destination, rewrite.source).toMatch(/^\//);
            expect(rewrite.source.startsWith(SENTRY_TUNNEL_PATH), rewrite.source).toBe(false);
        }
    });
});

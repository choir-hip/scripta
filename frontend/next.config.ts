import { readFileSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";

// The product's name (packages/brand/brand.json), inlined into the build as
// NEXT_PUBLIC_BRAND and read through src/app/lib/brand.ts. Read here, not
// imported, because Turbopack resolves nothing outside its root (frontend/).
const BRAND_JSON = readFileSync(
    path.join(__dirname, "..", "packages", "brand", "brand.json"),
    "utf8",
);

const nextConfig: NextConfig = {
    /* config options here */
    reactCompiler: true,
    env: {
        NEXT_PUBLIC_BRAND: JSON.stringify(JSON.parse(BRAND_JSON)),
        // Fixed at build time in the server bundle too, unset or not: the
        // /monitoring route must forward for the DSN the browser bundle was
        // built with, not whatever the server is later started with
        // (src/app/lib/sentryTunnel.ts, configuredBrowserDsn).
        NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN ?? "",
        NEXT_PUBLIC_SENTRY_DISABLED: process.env.NEXT_PUBLIC_SENTRY_DISABLED ?? "",
    },
    typescript: {
        // `next build` type-checks this program instead of tsconfig.json. It
        // excludes test files, so the production image (built from an
        // allowlisted Docker context, see Dockerfile) never depends on test
        // fixtures or sibling apps. Tests are type-checked by `npm run
        // typecheck` (tsc over tsconfig.json) in CI instead.
        tsconfigPath: "tsconfig.build.json",
    },
    turbopack: {
        root: __dirname,
    },
    async rewrites() {
        return [
            {
                source: "/sitemap.xml",
                destination: "/api/sitemap/sitemap.xml",
            },
            {
                source: "/sitemap_:slug.xml",
                destination: "/api/sitemap/sitemap_:slug.xml",
            },
        ];
    },
    async redirects() {
        return [
            {
                source: "/account",
                destination: "/settings",
                permanent: true,
            },
            {
                source: "/account/:path*",
                destination: "/settings/:path*",
                permanent: true,
            },
            // Onboarding was removed; a link or OAuth callback that still
            // names it lands in the app.
            {
                source: "/onboarding/:path*",
                destination: "/assistant",
                permanent: false,
            },
        ];
    },
    skipTrailingSlashRedirect: true,
};

// Sentry's build plugin wires the instrumentation files above into the
// bundle. Source-map upload (readable stack traces in Sentry) only happens
// when SENTRY_AUTH_TOKEN + SENTRY_ORG + SENTRY_PROJECT are present at build
// time; without them the build is unchanged and no maps leave the machine.
const sourceMapUploadConfigured = Boolean(
    process.env.SENTRY_AUTH_TOKEN &&
        process.env.SENTRY_ORG &&
        process.env.SENTRY_PROJECT,
);

export default withSentryConfig(nextConfig, {
    org: process.env.SENTRY_ORG,
    project: process.env.SENTRY_PROJECT,
    authToken: process.env.SENTRY_AUTH_TOKEN,
    silent: !process.env.CI,
    telemetry: false,
    sourcemaps: {
        disable: !sourceMapUploadConfigured,
        // Upload the maps for debugging, then keep them out of the image.
        deleteSourcemapsAfterUpload: true,
    },
    widenClientFileUpload: sourceMapUploadConfigured,
    // No `tunnelRoute`: it is a rewrite that proxies the browser's request to
    // Sentry with every header it carried (the session cookie, the client's
    // address), to whichever org and project the query string names. Browser
    // events reach Sentry through our own route instead
    // (src/app/monitoring/route.ts, src/app/lib/sentryTunnel.ts);
    // src/__tests__/sentryTunnel.config.test.ts keeps the rewrite out.
});

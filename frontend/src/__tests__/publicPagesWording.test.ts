// The public pages make no claim the code does not back
// (docs/public-pages.md). Two rules are cheap to check mechanically:
// no "quantum" wording anywhere a visitor can read it (a mission invariant
// until an independent audit), and nothing that could reach the signed-in
// API or a session: their imports come from an allow-list.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const APP = resolve(__dirname, "../app");
const ROOTS = [
    join(APP, "(public)"),
    join(APP, "components/public"),
    join(APP, "page.tsx"),
    join(APP, "lib/publicSite.ts"),
    resolve(APP, "../proxy.ts"),
];

// Everything the public pages may import. A session or profile hook, the API
// client or any context is not on it; adding one here needs a reason.
const ALLOWED_IMPORTS = new Set([
    "next",
    "next/link",
    "next/server",
    "next/headers", // the root page and proxy read cookie names only
    "next/navigation", // redirect, and the footer's current path
    "react",
    "lucide-react",
    "@/app/lib/brand",
    "@/app/lib/chat/clientFlag", // chat feature flag check in proxy.ts when CHAT_CLIENT_ENABLED is off
    "@/app/lib/publicSite",
    "@/app/components/chat/mike-icon",
    "@/app/components/public/LandingPage",
    "@/app/components/public/PublicPage",
    "@/app/components/public/PublicShell",
    "@/app/components/public/sentryAddress",
    "@/shared/ui/GlassCardUI",
    "@/shared/ui/PillButtonUI.styles",
    "@/shared/ui/TextButtonUI.styles",
    "./PublicShell",
    "./PublicPage",
    "./PublicFooterNav",
]);

function files(path: string, out: string[] = []): string[] {
    if (statSync(path).isFile()) {
        if (/\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)) out.push(path);
        return out;
    }
    for (const entry of readdirSync(path)) files(join(path, entry), out);
    return out;
}

const SOURCES = ROOTS.flatMap((root) => files(root)).map((path) => ({
    path,
    text: readFileSync(path, "utf8"),
}));

describe("the public pages' source", () => {
    it("covers the pages", () => {
        expect(SOURCES.length).toBeGreaterThanOrEqual(8);
    });

    it("never says quantum", () => {
        const hits = SOURCES.filter(({ text }) => /quantum/i.test(text)).map(({ path }) => path);
        expect(hits).toEqual([]);
    });

    it("imports only from the allow-list", () => {
        const outside = SOURCES.flatMap(({ path, text }) =>
            [
                ...text.matchAll(
                    /(?:^|\n)\s*(?:import|export)[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|(?:^|\n)\s*import\s+["']([^"']+)["']|\brequire\(\s*["']([^"']+)["']\s*\)/g,
                ),
            ]
                .map((match) => match[1] ?? match[2] ?? match[3] ?? match[4])
                .filter((source) => !ALLOWED_IMPORTS.has(source))
                .map((source) => `${path}: ${source}`),
        );
        expect(outside).toEqual([]);
    });

    it("never writes the product's current name or slug literally", () => {
        // The brand guard looks for former names in text people see; this
        // also keeps the current ones out of the public pages' source, which
        // must read the name from the brand setting.
        const brand = JSON.parse(
            readFileSync(resolve(APP, "../../../packages/brand/brand.json"), "utf8"),
        ) as { name: string; slug: string };
        const hits = SOURCES.filter(
            ({ text }) => text.includes(brand.name) || text.toLowerCase().includes(brand.slug.toLowerCase()),
        ).map(({ path }) => path);
        expect(hits).toEqual([]);
    });

    it("makes no request of its own", () => {
        const hits = SOURCES.filter(({ text }) => /\bfetch\(|XMLHttpRequest|EventSource/.test(text)).map(
            ({ path }) => path,
        );
        expect(hits).toEqual([]);
    });
});

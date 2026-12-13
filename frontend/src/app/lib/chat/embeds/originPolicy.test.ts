import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ArtifactEmbedAccess, ArtifactEmbedContent, ArtifactEmbedKind } from "@mike/contracts";
import { describe, expect, it } from "vitest";
import {
    classifyEmbedOrigin,
    EMBED_IFRAME_SANDBOX,
    EMBED_MAX_IMAGE_DIMENSION,
    formatEmbedHost,
    resolveEmbedRenderMode,
    type EmbedOriginClass,
    type EmbedOriginConfig,
    type PublicationUrlStyle,
} from "./originPolicy";

const makeEmbed = (over: Partial<ArtifactEmbedContent> = {}): ArtifactEmbedContent => ({
    v: 1,
    kind: "document",
    url: "https://token1.pub.example.com/index.html",
    title: "Briefing",
    mime_type: "text/html",
    version: { n: 3, living: true },
    access: "open",
    size_bytes: 1024,
    agent_attribution: {
        principal: "@a0123456789abcdefghij:home.example",
        on_behalf_of: "@p0123456789abcdefghij:home.example",
        runtime: "private-agent",
    },
    ...over,
});

describe("classifyEmbedOrigin (§E.1)", () => {
    const subdomainConfig: EmbedOriginConfig = {
        contentBaseUrl: "https://pub.example.com",
        contentUrlStyle: "subdomain",
        trustedOrigins: [
            "https://artifacts.choir.example",
            "https://custom-port.choir.example:8443",
        ],
        ownOrigin: "https://app.example.com",
    };

    const pathConfig: EmbedOriginConfig = {
        contentBaseUrl: "https://pub.example.com/publications/",
        contentUrlStyle: "path",
        trustedOrigins: ["https://artifacts.choir.example"],
        ownOrigin: "https://app.example.com",
    };

    it("classifies subdomain-style content URLs and rejects multi-label or root hosts", () => {
        expect(classifyEmbedOrigin("https://abc123.pub.example.com/index.html", subdomainConfig)).toBe("content");
        expect(classifyEmbedOrigin("https://ABC123.PUB.EXAMPLE.COM/report.pdf", subdomainConfig)).toBe("content");
        expect(classifyEmbedOrigin("https://pub.example.com/index.html", subdomainConfig)).toBe("external");
        expect(classifyEmbedOrigin("https://nested.abc123.pub.example.com/index.html", subdomainConfig)).toBe("external");
        expect(classifyEmbedOrigin("https://abc123.pub.example.com:8443/index.html", subdomainConfig)).toBe("external");
    });

    it("classifies path-style content URLs and enforces basePath prefix", () => {
        expect(classifyEmbedOrigin("https://pub.example.com/publications/tok-1/page.html", pathConfig)).toBe("content");
        expect(classifyEmbedOrigin("https://pub.example.com/publications/", pathConfig)).toBe("external");
        expect(classifyEmbedOrigin("https://pub.example.com/other/tok-1", pathConfig)).toBe("external");
        expect(classifyEmbedOrigin("https://tok-1.pub.example.com/publications/x", pathConfig)).toBe("external");

        expect(
            classifyEmbedOrigin("https://pub.example.com/tok-1", {
                contentBaseUrl: "https://pub.example.com",
                contentUrlStyle: "path",
            }),
        ).toBe("content");
    });

    it("defaults contentUrlStyle to subdomain when omitted and matches basePath", () => {
        expect(
            classifyEmbedOrigin("https://tok.pub.example.com/sub/doc", {
                contentBaseUrl: "https://pub.example.com/sub",
            }),
        ).toBe("content");
        expect(
            classifyEmbedOrigin("https://tok.pub.example.com/other/doc", {
                contentBaseUrl: "https://pub.example.com/sub",
            }),
        ).toBe("external");
    });

    it("classifies trusted origins by exact scheme + host + port (default empty)", () => {
        expect(classifyEmbedOrigin("https://artifacts.choir.example/run/1", subdomainConfig)).toBe("trusted");
        expect(classifyEmbedOrigin("https://artifacts.choir.example:8443/run/1", subdomainConfig)).toBe("external");
        expect(classifyEmbedOrigin("https://custom-port.choir.example:8443/run/1", subdomainConfig)).toBe("trusted");
        expect(classifyEmbedOrigin("https://sub.artifacts.choir.example/run/1", subdomainConfig)).toBe("external");
        expect(classifyEmbedOrigin("https://artifacts.choir.example/run/1")).toBe("external");
    });

    it("fails safe to external for invalid, non-HTTPS, userinfo, ownOrigin, or malformed config entries", () => {
        expect(classifyEmbedOrigin("http://abc.pub.example.com/x", subdomainConfig)).toBe("external");
        expect(classifyEmbedOrigin("not-a-url", subdomainConfig)).toBe("external");
        expect(classifyEmbedOrigin("", subdomainConfig)).toBe("external");
        expect(classifyEmbedOrigin("https://user:pass@abc.pub.example.com/x", subdomainConfig)).toBe("external");
        expect(classifyEmbedOrigin("https://app.example.com/docs/1", subdomainConfig)).toBe("external");
        expect(
            classifyEmbedOrigin("https://app.example.com/docs/1", {
                ownOrigin: "https://app.example.com",
                trustedOrigins: ["https://app.example.com", "http://bad.example", "not-url"],
            }),
        ).toBe("external");
        expect(
            classifyEmbedOrigin("https://abc.pub.example.com/x", {
                contentBaseUrl: "http://pub.example.com",
            }),
        ).toBe("external");
    });
});

describe("resolveEmbedRenderMode (§E.3 / §E.4 / §E.5 / O7 / O8 / O10)", () => {
    it("always initializes in idle state across every origin class and kind (O7)", () => {
        const kinds: readonly ArtifactEmbedKind[] = [
            "document",
            "image",
            "video",
            "audio",
            "interactive_code",
            "external",
        ];
        const classes: readonly EmbedOriginClass[] = ["content", "trusted", "external"];
        for (const kind of kinds) {
            for (const originClass of classes) {
                const mode = resolveEmbedRenderMode(makeEmbed({ kind }), originClass, {
                    urlStyle: "subdomain",
                });
                expect(mode.initialState).toBe("idle");
            }
        }
    });

    it("permits sandboxed iframe ONLY for content + subdomain + open + (interactive_code | HTML/PDF document)", () => {
        expect(EMBED_IFRAME_SANDBOX).toBe("allow-scripts");
        expect(EMBED_IFRAME_SANDBOX).not.toContain("allow-same-origin");
        expect(EMBED_IFRAME_SANDBOX).not.toContain("allow-top-navigation");
        expect(EMBED_IFRAME_SANDBOX).not.toContain("allow-popups");
        expect(EMBED_MAX_IMAGE_DIMENSION).toBe(8192);

        const eligibleCases: Array<[ArtifactEmbedKind, string | null]> = [
            ["interactive_code", "text/html"],
            ["interactive_code", null],
            ["document", "text/html"],
            ["document", "application/pdf"],
        ];

        for (const [kind, mime_type] of eligibleCases) {
            const mode = resolveEmbedRenderMode(
                makeEmbed({ kind, mime_type, access: "open" }),
                "content",
                { urlStyle: "subdomain" },
            );
            expect(mode).toEqual({
                kind: "iframe",
                initialState: "idle",
                originClass: "content",
                sandbox: "allow-scripts",
                referrerPolicy: "no-referrer",
                loading: "lazy",
                allow: "",
                loadsFromHostNotice: false,
            });
        }
    });

    it("denies iframe in path style, gated/null/password/signed_in access, trusted/external origins, and non-HTML/PDF documents", () => {
        const styles: Array<PublicationUrlStyle | null | undefined> = ["path", null, undefined];
        for (const urlStyle of styles) {
            expect(
                resolveEmbedRenderMode(makeEmbed({ kind: "interactive_code", access: "open" }), "content", { urlStyle }).kind,
            ).toBe("link-out");
        }

        const nonOpenAccess = ["gated", null, "password", "signed_in"] as unknown as ArtifactEmbedAccess[];
        for (const access of nonOpenAccess) {
            expect(
                resolveEmbedRenderMode(makeEmbed({ kind: "interactive_code", access }), "content", { urlStyle: "subdomain" }),
            ).toMatchObject({
                kind: "link-out",
                rel: "noopener noreferrer",
                target: "_blank",
            });
            expect(
                resolveEmbedRenderMode(makeEmbed({ kind: "document", mime_type: "application/pdf", access }), "content", {
                    urlStyle: "subdomain",
                }).kind,
            ).toBe("link-out");
        }

        for (const originClass of ["trusted", "external"] as const) {
            expect(
                resolveEmbedRenderMode(makeEmbed({ kind: "interactive_code", access: "open" }), originClass, {
                    urlStyle: "subdomain",
                }).kind,
            ).toBe("link-out");
            expect(
                resolveEmbedRenderMode(makeEmbed({ kind: "document", mime_type: "text/html", access: "open" }), originClass, {
                    urlStyle: "subdomain",
                }).kind,
            ).toBe("link-out");
        }

        for (const mime of ["text/markdown", "text/plain", null] as const) {
            expect(
                resolveEmbedRenderMode(makeEmbed({ kind: "document", mime_type: mime, access: "open" }), "content", {
                    urlStyle: "subdomain",
                }).kind,
            ).toBe("link-out");
        }

        for (const originClass of ["content", "trusted", "external"] as const) {
            expect(
                resolveEmbedRenderMode(makeEmbed({ kind: "external", access: "open" }), originClass, {
                    urlStyle: "subdomain",
                }).kind,
            ).toBe("link-out");
        }
    });

    it("resolves image, video, and audio to click-to-load media with no-referrer and host notice outside content", () => {
        for (const mediaKind of ["image", "video", "audio"] as const) {
            expect(resolveEmbedRenderMode(makeEmbed({ kind: mediaKind }), "content")).toEqual({
                kind: "media",
                mediaType: mediaKind,
                initialState: "idle",
                originClass: "content",
                referrerPolicy: "no-referrer",
                loadsFromHostNotice: false,
            });
            for (const originClass of ["trusted", "external"] as const) {
                expect(resolveEmbedRenderMode(makeEmbed({ kind: mediaKind }), originClass)).toEqual({
                    kind: "media",
                    mediaType: mediaKind,
                    initialState: "idle",
                    originClass,
                    referrerPolicy: "no-referrer",
                    loadsFromHostNotice: true,
                });
            }
        }
    });

    it("re-exports formatEmbedHost and contains zero preview_url references across embeds lib", () => {
        expect(formatEmbedHost("https://example.com/a?b=c")).toBe("example.com");
        const dir = resolve(__dirname);
        for (const file of readdirSync(dir)) {
            if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
            const src = readFileSync(resolve(dir, file), "utf8");
            expect(src).not.toMatch(/preview_url/);
        }
    });
});

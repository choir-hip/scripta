import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ArtifactEmbedContent, ArtifactEmbedKind } from "@mike/contracts";
import { describe, expect, it, vi } from "vitest";
import type { EmbedOriginConfig } from "@/app/lib/chat/embeds/originPolicy";
import type { AgentRefusalReason, MemberState } from "@/app/lib/chat/model";
import { AgentRefusedLine } from "./AgentRefusedLine";
import { ArtifactEmbedCard } from "./ArtifactEmbedCard";

const AGENT_ID = "@a0123456789abcdefghij:home.example";
const OWNER_ID = "@p0123456789abcdefghij:home.example";

const MEMBERS: readonly MemberState[] = [
    {
        userId: OWNER_ID,
        membership: "join",
        displayName: "Alice",
        powerLevel: 100,
    },
    {
        userId: AGENT_ID,
        membership: "join",
        displayName: "SECRET_AGENT_PROFILE_NAME_NEVER_SHOWN",
        powerLevel: 0,
    },
];

const SUBDOMAIN_CONFIG: EmbedOriginConfig = {
    contentBaseUrl: "https://pub.example.com",
    contentUrlStyle: "subdomain",
    trustedOrigins: ["https://artifacts.choir.example"],
    ownOrigin: "https://app.example.com",
};

function makeEmbed(over: Partial<ArtifactEmbedContent> = {}): ArtifactEmbedContent {
    return {
        v: 1,
        kind: "interactive_code",
        url: "https://tok1.pub.example.com/app.html?secret=token#frag",
        title: "Interactive Brief",
        mime_type: "text/html",
        version: { n: 7, living: true },
        access: "open",
        size_bytes: 2048,
        agent_attribution: {
            principal: AGENT_ID,
            on_behalf_of: OWNER_ID,
            runtime: "private-agent",
        },
        ...over,
    };
}

describe("ArtifactEmbedCard and embed hosts (S6 F2)", () => {
    it.each<ArtifactEmbedKind>([
        "document",
        "image",
        "video",
        "audio",
        "interactive_code",
        "external",
    ])("renders kind %s through one uniform card in idle state with ZERO network requests/elements", (kind) => {
        const { container } = render(
            <ArtifactEmbedCard
                embed={makeEmbed({
                    kind,
                    mime_type:
                        kind === "document"
                            ? "application/pdf"
                            : kind === "image"
                              ? "image/png"
                              : kind === "video"
                                ? "video/mp4"
                                : kind === "audio"
                                  ? "audio/mpeg"
                                  : kind === "interactive_code"
                                    ? "text/html"
                                    : null,
                })}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="unverified"
                ts={1_700_000_000_000}
                caution={null}
                originConfig={SUBDOMAIN_CONFIG}
            />,
        );

        expect(container.querySelector("iframe,img,video,audio")).toBeNull();
        expect(container.querySelector(`[data-sender-kind="agent"][data-artifact-kind="${kind}"]`)).not.toBeNull();
        expect(screen.getByText("Agent of Alice")).toBeInTheDocument();
        expect(screen.queryByText(/SECRET_AGENT_PROFILE_NAME_NEVER_SHOWN/)).toBeNull();
        expect(screen.queryByLabelText(/Message from/)).toBeNull();
        expect(screen.getByText("Not verified")).toBeInTheDocument();
        expect(screen.getByText("v7 · Updates when document changes · 2 KB")).toBeInTheDocument();
        expect(screen.getByText("tok1.pub.example.com")).toBeInTheDocument();
        expect(screen.queryByText(/secret=token/)).toBeNull();
    });

    it("falls back to owner Matrix ID when displayName is absent, and shows unconfirmed header when false", () => {
        const { rerender } = render(
            <ArtifactEmbedCard
                embed={makeEmbed({ version: { n: 2, living: false }, size_bytes: 512 })}
                ownerConfirmed={true}
                members={[{ userId: OWNER_ID, membership: "join", displayName: null, powerLevel: 100 }]}
                trust="verified"
                ts={null}
                caution="Shown in place of an earlier copy that isn't loaded on this device."
                originConfig={SUBDOMAIN_CONFIG}
            />,
        );

        expect(screen.getByText(`Agent of ${OWNER_ID}`)).toBeInTheDocument();
        expect(screen.queryByText("Not verified")).toBeNull();
        expect(screen.getByText("v2 · Pinned version · 512 B")).toBeInTheDocument();
        expect(
            screen.getByText("Shown in place of an earlier copy that isn't loaded on this device."),
        ).toBeInTheDocument();

        rerender(
            <ArtifactEmbedCard
                embed={makeEmbed({ version: { n: null, living: false }, size_bytes: null })}
                ownerConfirmed={false}
                members={MEMBERS}
                trust="unverified"
                ts={null}
                caution={null}
                originConfig={SUBDOMAIN_CONFIG}
            />,
        );

        expect(screen.getByText("An agent (owner not confirmed)")).toBeInTheDocument();
    });

    it("loads sandboxed iframe on click (loading -> loaded -> error -> retry -> hide) with strict sandbox policy", async () => {
        const user = userEvent.setup();
        const { container } = render(
            <ArtifactEmbedCard
                embed={makeEmbed({ kind: "interactive_code", access: "open" })}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="verified"
                ts={null}
                caution={null}
                originConfig={SUBDOMAIN_CONFIG}
            />,
        );

        expect(container.querySelector("iframe")).toBeNull();
        await user.click(screen.getByRole("button", { name: "Load interactive content" }));

        // Loading skeleton + single sandboxed iframe
        expect(screen.getByRole("status", { name: "Loading preview" })).toBeInTheDocument();
        const frames = container.querySelectorAll("iframe");
        expect(frames).toHaveLength(1);
        const frame = frames[0];
        expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
        expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
        expect(frame.getAttribute("sandbox")).not.toContain("allow-top-navigation");
        expect(frame.getAttribute("sandbox")).not.toContain("allow-popups");
        expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
        expect(frame.getAttribute("loading")).toBe("lazy");
        expect(frame.getAttribute("allow")).toBe("");
        expect(frame.getAttribute("title")).toBe("Interactive Brief");

        // Transition loading -> loaded
        fireEvent.load(frame);
        expect(screen.queryByRole("status", { name: "Loading preview" })).toBeNull();
        expect(screen.getByRole("button", { name: "Hide" })).toBeInTheDocument();

        // Hide unmounts iframe back to idle
        await user.click(screen.getByRole("button", { name: "Hide" }));
        expect(container.querySelector("iframe")).toBeNull();
        expect(screen.getByRole("button", { name: "Load interactive content" })).toBeInTheDocument();

        // Load again then trigger error -> dark-mode-safe alert + Try again + Open in new tab
        await user.click(screen.getByRole("button", { name: "Load interactive content" }));
        const frame2 = container.querySelector("iframe")!;
        fireEvent.error(frame2);

        expect(container.querySelector("iframe")).toBeNull();
        const alert = screen.getByRole("alert");
        expect(alert).toHaveClass("bg-red-50", "text-red-700");
        expect(alert).toHaveTextContent("Couldn't load this.");
        expect(screen.getByRole("link", { name: "Open in new tab" })).toHaveAttribute(
            "rel",
            "noopener noreferrer",
        );

        // Try again re-mounts iframe in loading state
        await user.click(screen.getByRole("button", { name: "Try again" }));
        expect(container.querySelectorAll("iframe")).toHaveLength(1);
    });

    it("loads PDF document in sandboxed iframe when content + subdomain + open, and opens gated/path/external in new tab only", async () => {
        const user = userEvent.setup();
        const { container, rerender } = render(
            <ArtifactEmbedCard
                embed={makeEmbed({
                    kind: "document",
                    mime_type: "application/pdf",
                    access: "open",
                })}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="verified"
                ts={null}
                caution={null}
                originConfig={SUBDOMAIN_CONFIG}
            />,
        );

        await user.click(screen.getByRole("button", { name: "Load preview" }));
        expect(container.querySelectorAll("iframe")).toHaveLength(1);

        // Gated link never renders Load preview or iframe
        rerender(
            <ArtifactEmbedCard
                embed={makeEmbed({
                    kind: "document",
                    mime_type: "application/pdf",
                    access: "gated",
                })}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="verified"
                ts={null}
                caution={null}
                originConfig={SUBDOMAIN_CONFIG}
            />,
        );
        expect(container.querySelector("iframe")).toBeNull();
        expect(screen.queryByRole("button", { name: /Load/ })).toBeNull();
        expect(screen.getByRole("link", { name: "Open in new tab" })).toHaveAttribute(
            "rel",
            "noopener noreferrer",
        );

        // Path-style deployment never frames
        rerender(
            <ArtifactEmbedCard
                embed={makeEmbed({
                    kind: "interactive_code",
                    url: "https://pub.example.com/tok1/app.html",
                    access: "open",
                })}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="verified"
                ts={null}
                caution={null}
                originConfig={{
                    contentBaseUrl: "https://pub.example.com",
                    contentUrlStyle: "path",
                }}
            />,
        );
        expect(container.querySelector("iframe")).toBeNull();
        expect(screen.queryByRole("button", { name: /Load/ })).toBeNull();
    });

    it("loads native image, video, and audio only after click, enforces dimension cap, and shows host notice outside content", async () => {
        const user = userEvent.setup();
        const { container, rerender } = render(
            <ArtifactEmbedCard
                embed={makeEmbed({
                    kind: "image",
                    url: "https://cdn.external.example/chart.png",
                    mime_type: "image/png",
                    size_bytes: 2 * 1024 * 1024,
                })}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="verified"
                ts={null}
                caution={null}
                originConfig={SUBDOMAIN_CONFIG}
            />,
        );

        expect(screen.getByText("Loads from cdn.external.example")).toBeInTheDocument();
        expect(container.querySelector("img")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Load image" }));
        expect(screen.getByRole("status", { name: "Loading image" })).toBeInTheDocument();
        const img = container.querySelector("img")!;
        expect(img).toHaveAttribute("referrerpolicy", "no-referrer");
        expect(img).not.toHaveAttribute("crossorigin");

        // Normal image load
        Object.defineProperty(img, "naturalWidth", { value: 800, configurable: true });
        Object.defineProperty(img, "naturalHeight", { value: 600, configurable: true });
        fireEvent.load(img);
        expect(screen.queryByRole("status", { name: "Loading image" })).toBeNull();

        // Hide and reload with oversized dimensions (> 8192) -> error fallback
        await user.click(screen.getByRole("button", { name: "Hide" }));
        await user.click(screen.getByRole("button", { name: "Load image" }));
        const img2 = container.querySelector("img")!;
        Object.defineProperty(img2, "naturalWidth", { value: 9000, configurable: true });
        Object.defineProperty(img2, "naturalHeight", { value: 100, configurable: true });
        fireEvent.load(img2);
        expect(screen.getByRole("alert")).toBeInTheDocument();

        // Video (content class omits Loads from notice)
        rerender(
            <ArtifactEmbedCard
                embed={makeEmbed({
                    kind: "video",
                    url: "https://tok1.pub.example.com/clip.mp4",
                    mime_type: "video/mp4",
                    size_bytes: 3 * 1024 * 1024 * 1024,
                })}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="verified"
                ts={null}
                caution={null}
                originConfig={SUBDOMAIN_CONFIG}
            />,
        );
        expect(screen.queryByText(/Loads from/)).toBeNull();
        expect(container.querySelector("video")).toBeNull();
        await user.click(screen.getByRole("button", { name: "Load video" }));
        const video = container.querySelector("video")!;
        expect(video).toHaveAttribute("controls");
        expect(video).toHaveAttribute("preload", "none");
        expect(video).toHaveAttribute("referrerpolicy", "no-referrer");

        // Audio
        rerender(
            <ArtifactEmbedCard
                embed={makeEmbed({
                    kind: "audio",
                    url: "https://artifacts.choir.example/voice.mp3",
                    mime_type: "audio/mpeg",
                    size_bytes: 1500,
                    version: { n: null, living: true },
                })}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="verified"
                ts={null}
                caution={null}
                originConfig={SUBDOMAIN_CONFIG}
            />,
        );
        expect(screen.getByText("Loads from artifacts.choir.example")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Load audio" }));
        const audio = container.querySelector("audio")!;
        expect(audio).toHaveAttribute("controls");
        expect(audio).toHaveAttribute("preload", "none");
        expect(audio).toHaveAttribute("referrerpolicy", "no-referrer");
        fireEvent.error(audio);
        expect(screen.getByRole("alert")).toBeInTheDocument();
    });

    it("renders both decoded Unicode and xn-- punycode host forms and wraps long titles/hosts cleanly", () => {
        render(
            <ArtifactEmbedCard
                embed={makeEmbed({
                    kind: "external",
                    url: "https://very-long-subdomain.xn--bcher-kva.example/very/long/secret/path?q=hidden",
                    title: "ExtremelyLongUnbrokenArtifactTitleWithoutSpacesToVerifyWrappingAtNarrowWidths",
                    mime_type: null,
                    version: { n: null, living: false },
                    access: null,
                    size_bytes: null,
                })}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="verified"
                ts={null}
                caution={null}
            />,
        );

        const titleEl = screen.getByText(
            "ExtremelyLongUnbrokenArtifactTitleWithoutSpacesToVerifyWrappingAtNarrowWidths",
        );
        expect(titleEl).toHaveClass("[overflow-wrap:anywhere]");

        const hostEl = screen.getByText(
            "very-long-subdomain.bücher.example (very-long-subdomain.xn--bcher-kva.example)",
        );
        expect(hostEl).toHaveClass("[overflow-wrap:anywhere]");
        expect(screen.queryByText(/hidden/)).toBeNull();
    });

    it("renders a plain Reply TextButtonUI when onReply is provided and omits it otherwise", async () => {
        const user = userEvent.setup();
        const onReply = vi.fn();
        const { rerender } = render(
            <ArtifactEmbedCard
                embed={makeEmbed()}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="verified"
                ts={null}
                caution={null}
                originConfig={SUBDOMAIN_CONFIG}
            />,
        );
        expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();

        rerender(
            <ArtifactEmbedCard
                embed={makeEmbed()}
                ownerConfirmed={true}
                members={MEMBERS}
                trust="verified"
                ts={null}
                caution={null}
                originConfig={SUBDOMAIN_CONFIG}
                onReply={onReply}
            />,
        );
        const replyBtn = screen.getByRole("button", { name: "Reply" });
        expect(replyBtn).toHaveAttribute("type", "button");
        await user.click(replyBtn);
        expect(onReply).toHaveBeenCalledTimes(1);
    });
});

describe("AgentRefusedLine", () => {
    const allReasons: readonly AgentRefusalReason[] = [
        "unknown-sender",
        "identity-changed",
        "unsigned-device",
        "unknown-device",
        "insecure-source",
        "own-origin-url",
        "wrong-type",
        "claims-agent",
        "unknown-version",
        "invalid-schema",
        "content-too-large",
        "extra-field",
        "missing-field",
        "invalid-kind",
        "invalid-url",
        "invalid-title",
        "invalid-mime-type",
        "invalid-version",
        "invalid-access",
        "invalid-size",
        "invalid-attribution",
        "principal-mismatch",
    ];

    it.each(allReasons)("renders closed static plain text for refusal reason %s without exposing code", (reason) => {
        const { container } = render(<AgentRefusedLine reason={reason} ts={1_700_000_000_000} />);
        expect(container.textContent).not.toContain(reason);
        expect(container.textContent?.trim().length).toBeGreaterThan(10);
    });

    it("contains zero preview_url references in embeds components", () => {
        const dir = resolve(__dirname);
        for (const file of readdirSync(dir)) {
            if (!file.endsWith(".tsx") || file.endsWith(".test.tsx")) continue;
            const src = readFileSync(resolve(dir, file), "utf8");
            expect(src).not.toMatch(/preview_url/);
        }
        expect(vi.fn).toBeDefined();
    });
});

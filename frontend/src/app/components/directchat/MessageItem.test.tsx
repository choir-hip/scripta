import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { TimelineEntry } from "@/app/lib/chat/model";
import { MessageItem } from "./MessageItem";
import { resolveDecryptedRender, splitTextWithLinks } from "./eventKindRegistry";
import { ARTIFACT_KINDS, type ArtifactKind } from "./types";

const MEMBERS = [
    {
        userId: "@alice:home.example",
        membership: "join" as const,
        displayName: "Alice",
        powerLevel: 100,
    },
    {
        userId: "@bob:partner-very-long-domain.example.org",
        membership: "join" as const,
        displayName: "Bob",
        powerLevel: 0,
    },
];

function makeEntry(overrides: Partial<TimelineEntry>): TimelineEntry {
    return {
        key: "ev-1",
        eventId: "$ev1",
        txnId: null,
        sender: "@bob:partner-very-long-domain.example.org",
        ts: 1_700_000_000_000,
        state: {
            s: "decrypted",
            content: { kind: "text", body: "Hello team" },
            senderKind: "human",
            trust: "verified",
            shield: { color: "none", code: null, message: null },
            caution: null,
        },
        ...overrides,
    };
}

describe("MessageItem and event-kind registry", () => {
    it("renders verified human text with linkified URLs and wrapping sender id", () => {
        render(
            <MessageItem
                entry={makeEntry({
                    state: {
                        s: "decrypted",
                        content: {
                            kind: "text",
                            body: "Review https://example.com/brief, please.",
                        },
                        senderKind: "human",
                        trust: "verified",
                        shield: { color: "none", code: null, message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );

        const senderId = screen.getByText(
            "@bob:partner-very-long-domain.example.org",
        );
        expect(senderId).toHaveClass("[overflow-wrap:anywhere]");
        expect(screen.getByText("Verified")).toBeInTheDocument();

        const link = screen.getByRole("link", {
            name: "https://example.com/brief",
        });
        expect(link).toHaveAttribute("href", "https://example.com/brief");
        expect(link).toHaveAttribute("rel", "noopener noreferrer");
    });

    it("renders unverifiable caution and sender trust warnings in plain text", () => {
        render(
            <MessageItem
                entry={makeEntry({
                    state: {
                        s: "decrypted",
                        content: { kind: "text", body: "Check this" },
                        senderKind: "human",
                        trust: "unsigned-device",
                        shield: {
                            color: "red",
                            code: "unsigned-device",
                            message: null,
                        },
                        caution: "unverifiable",
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );

        expect(
            screen.getByText(
                "Sent from a device its owner hasn't approved",
            ),
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                "This sender's device is not following the rules for this conversation. Copies of this message can't be detected.",
            ),
        ).toBeInTheDocument();
    });

    it("refuses agent prose even when content is text or agent-content non-embed", () => {
        const { rerender } = render(
            <MessageItem
                entry={makeEntry({
                    sender: "@agent:home.example",
                    state: {
                        s: "decrypted",
                        content: {
                            kind: "text",
                            body: "SECRET_AGENT_PROSE_NEVER_SHOW",
                        },
                        senderKind: "agent",
                        trust: "unverified",
                        shield: { color: "red", code: "unverified", message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );

        expect(screen.queryByText(/SECRET_AGENT_PROSE_NEVER_SHOW/)).toBeNull();
        expect(
            screen.getByText(
                "Agent chat messages are refused: agents may only share structured artifacts.",
            ),
        ).toBeInTheDocument();

        rerender(
            <MessageItem
                entry={makeEntry({
                    sender: "@agent:home.example",
                    state: {
                        s: "decrypted",
                        content: {
                            kind: "agent-content",
                            type: "m.room.message",
                        },
                        senderKind: "agent",
                        trust: "unverified",
                        shield: { color: "red", code: "unverified", message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );

        expect(
            screen.getByText(
                "Agent chat messages are refused: agents may only share structured artifacts.",
            ),
        ).toBeInTheDocument();
    });

    it.each<ArtifactKind>(ARTIFACT_KINDS)(
        "renders structured agent artifact embed placeholder card for kind %s attributed to the agent",
        (artifactKind) => {
            const { container } = render(
                <MessageItem
                    entry={makeEntry({
                        sender: "@agent:home.example",
                        state: {
                            s: "decrypted",
                            content: {
                                kind: "agent-content",
                                type: "x.artifact.embed",
                            },
                            senderKind: "agent",
                            trust: "verified",
                            shield: { color: "none", code: null, message: null },
                            caution: null,
                        },
                    })}
                    ownUserId="@alice:home.example"
                    members={MEMBERS}
                    resolveArtifactEmbed={() => ({
                        artifactKind,
                        title: `Sample ${artifactKind}`,
                        url: "https://publications.example.com/artifact/1",
                        agentAttribution: "Research Agent (@agent:home.example)",
                        version: "2",
                    })}
                />,
            );

            const card = container.querySelector(
                `[data-sender-kind="agent"][data-artifact-kind="${artifactKind}"]`,
            );
            expect(card).not.toBeNull();
            expect(screen.getByText("Agent artifact")).toBeInTheDocument();
            expect(
                screen.getByText("Research Agent (@agent:home.example)"),
            ).toBeInTheDocument();
            expect(screen.getByText(`Sample ${artifactKind}`)).toBeInTheDocument();
            expect(screen.queryByLabelText(/Message from/)).toBeNull();
        },
    );

    it("hides unencrypted messages in encrypted rooms with an explicit line", () => {
        render(
            <MessageItem
                entry={makeEntry({ state: { s: "hidden-plaintext" } })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );

        expect(
            screen.getByText(
                "A message was sent without encryption and isn't shown.",
            ),
        ).toBeInTheDocument();
    });

    it("renders undecryptable, storage-full, replay-hidden, unsupported, and failed states", async () => {
        const user = userEvent.setup();
        const onRetry = vi.fn();
        const onDiscard = vi.fn();

        const { rerender } = render(
            <MessageItem
                entry={makeEntry({
                    state: {
                        s: "undecryptable",
                        reason: "not-hybrid",
                        withheldCode: null,
                        retry: "none",
                        syncsWaited: 0,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );
        expect(
            screen.getByText(
                "This message wasn't sent with this app's encryption and can't be shown.",
            ),
        ).toBeInTheDocument();

        rerender(
            <MessageItem
                entry={makeEntry({ state: { s: "storage-full" } })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );
        expect(
            screen.getByText(
                "Storage on this device is full. Free some space to keep reading and sending.",
            ),
        ).toBeInTheDocument();

        rerender(
            <MessageItem
                entry={makeEntry({ state: { s: "replay-hidden" } })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );
        expect(
            screen.getByText("A repeated copy of a message was hidden."),
        ).toBeInTheDocument();

        rerender(
            <MessageItem
                entry={makeEntry({
                    state: {
                        s: "decrypted",
                        content: { kind: "unsupported", type: "m.replace" },
                        senderKind: "human",
                        trust: "verified",
                        shield: { color: "none", code: null, message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );
        expect(
            screen.getByText("This content can't be shown here yet."),
        ).toBeInTheDocument();

        rerender(
            <MessageItem
                entry={makeEntry({
                    key: "local:txn-9",
                    sender: "@alice:home.example",
                    state: {
                        s: "failed",
                        failure: { code: "not-sent", retryable: true },
                        text: "Retry me",
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                onRetrySend={onRetry}
                onDiscardSend={onDiscard}
            />,
        );

        expect(screen.getByText("Not sent. Retry")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Retry" }));
        expect(onRetry).toHaveBeenCalledWith("local:txn-9");
        await user.click(screen.getByRole("button", { name: "Discard" }));
        expect(onDiscard).toHaveBeenCalledWith("local:txn-9");
    });

    it("refuses unknown sender even when carrying x.artifact.* or resolver match", () => {
        const resolver = vi.fn(() => ({
            artifactKind: "document" as const,
            title: "Should not resolve",
            url: "https://example.com/doc",
            agentAttribution: "@spoof:home.example",
        }));
        const entry = makeEntry({
            sender: "@spoof:home.example",
            state: {
                s: "decrypted",
                content: { kind: "agent-content", type: "x.artifact.embed" },
                senderKind: "unknown",
                trust: "unknown-device",
                shield: { color: "red", code: "unknown-device", message: null },
                caution: null,
            },
        });

        const rendered = resolveDecryptedRender(
            entry,
            { kind: "agent-content", type: "x.artifact.embed" },
            "unknown",
            resolver,
        );
        expect(rendered.kind).toBe("unknown-sender-refused");
        expect(resolver).not.toHaveBeenCalled();

        render(
            <MessageItem
                entry={entry}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                resolveArtifactEmbed={resolver}
            />,
        );
        expect(screen.queryByText("Agent artifact")).toBeNull();
        expect(
            screen.getByText(
                "This message couldn't be linked to a verified sender device and isn't shown.",
            ),
        ).toBeInTheDocument();
    });

    it("does not linkify degenerate URL strings such as https://.", () => {
        expect(splitTextWithLinks("See https://. for details")).toEqual([
            { type: "text", text: "See https://. for details" },
        ]);

        render(
            <MessageItem
                entry={makeEntry({
                    state: {
                        s: "decrypted",
                        content: {
                            kind: "text",
                            body: "Broken link https://. and valid https://example.com/ok.",
                        },
                        senderKind: "human",
                        trust: "verified",
                        shield: { color: "none", code: null, message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );

        const links = screen.getAllByRole("link");
        expect(links).toHaveLength(1);
        expect(links[0]).toHaveAttribute("href", "https://example.com/ok");
        expect(screen.getByText(/Broken link https:\/\/\./)).toBeInTheDocument();
    });

    it("handles S6 embed and agent-refused ContentKinds without leaking refused details", () => {
        const agentId = "@aaaaaaaaaaaaaaaaaaaaa:home.example";
        const { rerender } = render(
            <MessageItem
                entry={makeEntry({
                    sender: agentId,
                    state: {
                        s: "decrypted",
                        content: {
                            kind: "embed",
                            ownerConfirmed: true,
                            embed: {
                                v: 1,
                                kind: "document",
                                url: "https://pub.content.example/d/1",
                                title: "Quarterly Report",
                                mime_type: "application/pdf",
                                version: { n: 2, living: false },
                                access: "open",
                                size_bytes: 100,
                                agent_attribution: {
                                    principal: agentId,
                                    on_behalf_of: "@bob:partner-very-long-domain.example.org",
                                    runtime: "private-agent",
                                },
                            },
                        },
                        senderKind: "agent",
                        trust: "unverified",
                        shield: { color: "red", code: "unverified", message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );
        expect(screen.getByText("Quarterly Report")).toBeInTheDocument();
        expect(screen.getByText("Agent of Bob")).toBeInTheDocument();
        expect(screen.getByText("Not verified")).toBeInTheDocument();

        rerender(
            <MessageItem
                entry={makeEntry({
                    sender: agentId,
                    state: {
                        s: "decrypted",
                        content: { kind: "agent-refused", reason: "wrong-type" },
                        senderKind: "agent",
                        trust: "unverified",
                        shield: { color: "red", code: "unverified", message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );
        expect(screen.getByText("An agent sent something this app doesn't show.")).toBeInTheDocument();
        expect(screen.queryByText(/wrong-type/)).toBeNull();

        const embedPayload = {
            v: 1 as const,
            kind: "document" as const,
            url: "https://pub.content.example/d/2",
            title: "Unconfirmed Brief",
            mime_type: "application/pdf",
            version: { n: 1, living: true },
            access: "open" as const,
            size_bytes: 50,
            agent_attribution: {
                principal: agentId,
                on_behalf_of: "@bob:partner-very-long-domain.example.org",
                runtime: "private-agent" as const,
            },
        };

        // ownerConfirmed: false
        rerender(
            <MessageItem
                entry={makeEntry({
                    sender: agentId,
                    state: {
                        s: "decrypted",
                        content: { kind: "embed", ownerConfirmed: false, embed: embedPayload },
                        senderKind: "agent",
                        trust: "unverified",
                        shield: { color: "red", code: "unverified", message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );
        expect(screen.getByText("Unconfirmed Brief")).toBeInTheDocument();
        expect(screen.getByText("An agent (owner not confirmed)")).toBeInTheDocument();

        // embed with senderKind: "human" refuses to render embed
        rerender(
            <MessageItem
                entry={makeEntry({
                    sender: "@bob:partner-very-long-domain.example.org",
                    state: {
                        s: "decrypted",
                        content: { kind: "embed", ownerConfirmed: false, embed: embedPayload },
                        senderKind: "human",
                        trust: "verified",
                        shield: { color: "none", code: null, message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );
        expect(screen.queryByText("Unconfirmed Brief")).toBeNull();
        expect(screen.getByText("An agent sent something this app doesn't show.")).toBeInTheDocument();

        // embed with senderKind: "unknown" refuses to render embed
        rerender(
            <MessageItem
                entry={makeEntry({
                    sender: "@bob:partner-very-long-domain.example.org",
                    state: {
                        s: "decrypted",
                        content: { kind: "embed", ownerConfirmed: false, embed: embedPayload },
                        senderKind: "unknown",
                        trust: "unknown-device",
                        shield: { color: "red", code: "unknown-device", message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );
        expect(screen.queryByText("Unconfirmed Brief")).toBeNull();
        expect(
            screen.getByText("This message couldn't be linked to a verified sender device and isn't shown."),
        ).toBeInTheDocument();

        // agent-refused with senderKind: "unknown"
        rerender(
            <MessageItem
                entry={makeEntry({
                    sender: agentId,
                    state: {
                        s: "decrypted",
                        content: { kind: "agent-refused", reason: "wrong-type" },
                        senderKind: "unknown",
                        trust: "unknown-device",
                        shield: { color: "red", code: "unknown-device", message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
            />,
        );
        expect(
            screen.getByText("This message couldn't be linked to a verified sender device and isn't shown."),
        ).toBeInTheDocument();
    });

    it.each<ArtifactKind>(ARTIFACT_KINDS)(
        "wires S6 embed kind %s through MessageItem -> ArtifactEmbedCard in idle state with zero eager media/iframe",
        (kind) => {
            const agentId = "@aaaaaaaaaaaaaaaaaaaaa:home.example";
            const { container } = render(
                <MessageItem
                    entry={makeEntry({
                        sender: agentId,
                        state: {
                            s: "decrypted",
                            content: {
                                kind: "embed",
                                ownerConfirmed: true,
                                embed: {
                                    v: 1,
                                    kind,
                                    url: "https://tok1.pub.example.com/item",
                                    title: `Uniform ${kind}`,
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
                                    version: { n: 4, living: true },
                                    access: "open",
                                    size_bytes: 4096,
                                    agent_attribution: {
                                        principal: agentId,
                                        on_behalf_of: "@alice:home.example",
                                        runtime: "private-agent",
                                    },
                                },
                            },
                            senderKind: "agent",
                            trust: "verified",
                            shield: { color: "none", code: null, message: null },
                            caution: null,
                        },
                    })}
                    ownUserId="@alice:home.example"
                    members={MEMBERS}
                    embedOriginConfig={{
                        contentBaseUrl: "https://pub.example.com",
                        contentUrlStyle: "subdomain",
                    }}
                />,
            );

            expect(container.querySelector("iframe,img,video,audio")).toBeNull();
            expect(
                container.querySelector(`[data-sender-kind="agent"][data-artifact-kind="${kind}"]`),
            ).not.toBeNull();
            expect(screen.getByText("Agent of Alice")).toBeInTheDocument();
            expect(screen.getByText(`Uniform ${kind}`)).toBeInTheDocument();
        },
    );

    it("loads sandboxed iframe through MessageItem only after clicking Load interactive content", async () => {
        const user = userEvent.setup();
        const agentId = "@aaaaaaaaaaaaaaaaaaaaa:home.example";
        const { container } = render(
            <MessageItem
                entry={makeEntry({
                    sender: agentId,
                    state: {
                        s: "decrypted",
                        content: {
                            kind: "embed",
                            ownerConfirmed: true,
                            embed: {
                                v: 1,
                                kind: "interactive_code",
                                url: "https://tok1.xn--bcher-kva.example/app.html",
                                title: "Interactive App",
                                mime_type: "text/html",
                                version: { n: 1, living: false },
                                access: "open",
                                size_bytes: 1024,
                                agent_attribution: {
                                    principal: agentId,
                                    on_behalf_of: "@alice:home.example",
                                    runtime: "private-agent",
                                },
                            },
                        },
                        senderKind: "agent",
                        trust: "unverified",
                        shield: { color: "red", code: "unverified", message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                embedOriginConfig={{
                    contentBaseUrl: "https://xn--bcher-kva.example",
                    contentUrlStyle: "subdomain",
                }}
            />,
        );

        expect(
            screen.getByText("tok1.bücher.example (tok1.xn--bcher-kva.example)"),
        ).toBeInTheDocument();
        expect(container.querySelector("iframe")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Load interactive content" }));
        const iframe = container.querySelector("iframe");
        expect(iframe).not.toBeNull();
        expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
        expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
        expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });

    it("renders plain muted wrapping Re: label for confirmed, pending, sent, and failed replies without echoing body text", () => {
        const replyBody = "BODY_TEXT_NEVER_IN_RE_LABEL";
        const { rerender } = render(
            <MessageItem
                entry={makeEntry({
                    state: {
                        s: "decrypted",
                        content: {
                            kind: "text",
                            body: replyBody,
                            replyTo: { eventId: "$embed1:home.example", pinnedVersion: 7 },
                        },
                        senderKind: "human",
                        trust: "verified",
                        shield: { color: "none", code: null, message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                replyTargetLabel="Quarterly Brief"
            />,
        );

        const label = screen.getByText("Re: Quarterly Brief, version 7");
        expect(label).toHaveClass("text-xs", "text-gray-500", "break-words", "[overflow-wrap:anywhere]");
        expect(label.className).not.toContain("rounded-full");
        expect(label.textContent).not.toContain(replyBody);
        expect(screen.getByText(replyBody)).toBeInTheDocument();

        // Out-of-window fallback
        rerender(
            <MessageItem
                entry={makeEntry({
                    state: {
                        s: "decrypted",
                        content: {
                            kind: "text",
                            body: replyBody,
                            replyTo: { eventId: "$missing:home.example", pinnedVersion: 7 },
                        },
                        senderKind: "human",
                        trust: "verified",
                        shield: { color: "none", code: null, message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                replyTargetLabel={null}
            />,
        );
        expect(screen.getByText("Re: an artifact, version 7")).toBeInTheDocument();

        // Pending (restored from outbox with text: null)
        rerender(
            <MessageItem
                entry={makeEntry({
                    sender: "@alice:home.example",
                    state: {
                        s: "pending",
                        phase: "queued",
                        text: null,
                        replyTo: { eventId: "$ext:home.example", pinnedVersion: null },
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                replyTargetLabel="example.com"
            />,
        );
        expect(screen.getByText("Re: example.com")).toBeInTheDocument();
        expect(screen.getByText("Sending message…")).toBeInTheDocument();

        // Sent and failed also show Re: label
        rerender(
            <MessageItem
                entry={makeEntry({
                    sender: "@alice:home.example",
                    state: {
                        s: "sent",
                        text: "Sent reply",
                        replyTo: { eventId: "$embed1:home.example", pinnedVersion: 4 },
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                replyTargetLabel="Quarterly Brief"
            />,
        );
        expect(screen.getByText("Re: Quarterly Brief, version 4")).toBeInTheDocument();

        rerender(
            <MessageItem
                entry={makeEntry({
                    sender: "@alice:home.example",
                    state: {
                        s: "failed",
                        failure: { code: "not-sent", retryable: true },
                        text: "Failed reply",
                        replyTo: { eventId: "$embed1:home.example", pinnedVersion: 4 },
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                replyTargetLabel={null}
            />,
        );
        expect(screen.getByText("Re: an artifact, version 4")).toBeInTheDocument();
    });

    it("wires Report and Share to private assistant actions cleanly across human messages, embeds, and refused lines", async () => {
        const user = userEvent.setup();
        const onReportTarget = vi.fn();
        const onShareContext = vi.fn();

        const { rerender } = render(
            <MessageItem
                entry={makeEntry({
                    sender: "@bob:partner-very-long-domain.example.org",
                    state: {
                        s: "decrypted",
                        content: { kind: "text", body: "Hello from Bob" },
                        senderKind: "human",
                        trust: "verified",
                        shield: { color: "none", code: null, message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                onReportTarget={onReportTarget}
                onShareContext={onShareContext}
            />,
        );

        await user.click(
            screen.getByRole("button", { name: "Share to private assistant" }),
        );
        expect(onShareContext).toHaveBeenCalledWith({
            sender: "@bob:partner-very-long-domain.example.org",
            senderDisplayName: "Bob",
            body: "Hello from Bob",
        });

        await user.click(screen.getByRole("button", { name: "Report" }));
        expect(onReportTarget).toHaveBeenCalledWith({
            targetKind: "message",
            eventId: "$ev1",
            reportedMatrixUserId: "@bob:partner-very-long-domain.example.org",
            reportedDisplayName: "Bob",
            frankedContent: { body: "Hello from Bob" },
        });

        // Own message offers Share to private assistant, never Report
        onReportTarget.mockClear();
        rerender(
            <MessageItem
                entry={makeEntry({
                    sender: "@alice:home.example",
                    state: {
                        s: "decrypted",
                        content: { kind: "text", body: "My own note" },
                        senderKind: "human",
                        trust: "verified",
                        shield: { color: "none", code: null, message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                onReportTarget={onReportTarget}
                onShareContext={onShareContext}
            />,
        );
        expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
        expect(
            screen.getByRole("button", { name: "Share to private assistant" }),
        ).toBeInTheDocument();

        // Refused agent line supports Report
        rerender(
            <MessageItem
                entry={makeEntry({
                    eventId: "$refused1",
                    sender: "@agent:home.example",
                    state: {
                        s: "decrypted",
                        content: {
                            kind: "agent-refused",
                            reason: "own-origin-url",
                        },
                        senderKind: "agent",
                        trust: "unverified",
                        shield: { color: "red", code: "unverified", message: null },
                        caution: null,
                    },
                })}
                ownUserId="@alice:home.example"
                members={MEMBERS}
                onReportTarget={onReportTarget}
            />,
        );
        await user.click(screen.getByRole("button", { name: "Report" }));
        expect(onReportTarget).toHaveBeenCalledWith({
            targetKind: "embed",
            eventId: "$refused1",
            reportedMatrixUserId: "@agent:home.example",
            reportedDisplayName: null,
            frankedContent: null,
        });
    });
});

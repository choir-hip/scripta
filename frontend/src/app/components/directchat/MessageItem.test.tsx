import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { TimelineEntry } from "@/app/lib/chat/model";
import { MessageItem } from "./MessageItem";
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
});

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { TimelineEntry } from "@/app/lib/chat/model";
import { deriveRoomAgentState } from "@/app/lib/chat/roomState";
import { RoomView } from "./RoomView";
import { DEFAULT_SYNC_STATUS, makeRoom } from "./__tests__/fakeChatClient";

const ALICE = "@p0123456789abcdefghij:home.example";
const BOB = "@p0123456789abcdefghik:home.example";
const AGENT_ID = "@aaaaaaaaaaaaaaaaaaaa2:home.example";
const ROOM = "!room1:home.example";

function makeEmbedEntry(key = "ev-embed"): TimelineEntry {
    return {
        key,
        eventId: `$${key}`,
        txnId: null,
        sender: AGENT_ID,
        ts: 1_700_000_000_000,
        state: {
            s: "decrypted",
            content: {
                kind: "embed",
                embed: {
                    v: 1,
                    kind: "external",
                    url: "https://example.com/brief.pdf",
                    title: "Quarterly Brief",
                    mime_type: "application/pdf",
                    version: { n: null, living: false },
                    access: null,
                    size_bytes: null,
                    agent_attribution: {
                        principal: AGENT_ID,
                        on_behalf_of: ALICE,
                        runtime: "private-agent",
                    },
                },
                ownerConfirmed: true,
            },
            senderKind: "agent",
            trust: "unverified",
            shield: { color: "red", code: "unverified", message: null },
            caution: null,
        },
    };
}

describe("RoomView agent presence, hide-agents, identity notice, and system lines (S6 F3)", () => {
    it("separates agents from human Members, never shows agent profile displayName or Verify, and keeps human sending unpaused on agent identity change", async () => {
        const user = userEvent.setup();
        const onVerifyMember = vi.fn();
        const onAcceptAgentIdentityChange = vi.fn(async () => ({ ok: true }));

        const agentState = deriveRoomAgentState(
            { [ALICE]: [AGENT_ID] },
            { [AGENT_ID]: { owner: ALICE, runtime: "private-agent" } },
            {
                [ALICE]: { m: "join", n: "Alice" },
                [BOB]: { m: "join", n: "Bob" },
                [AGENT_ID]: { m: "join", n: "AGENT_PROFILE_NAME_NEVER_SHOWN" },
            },
        );

        render(
            <RoomView
                room={makeRoom({
                    roomId: ROOM,
                    name: "Working Group",
                    directWith: null,
                    agents: agentState,
                })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                    { userId: BOB, membership: "join", displayName: "Bob", powerLevel: 0 },
                    {
                        userId: AGENT_ID,
                        membership: "join",
                        displayName: "AGENT_PROFILE_NAME_NEVER_SHOWN",
                        powerLevel: 0,
                    },
                ]}
                timeline={{ roomId: ROOM, entries: [makeEmbedEntry()], hasOlder: false }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
                memberIdentity={{
                    [ALICE]: "verified",
                    [BOB]: "unverified",
                    [AGENT_ID]: "changed",
                }}
                onVerifyMember={onVerifyMember}
                onAcceptAgentIdentityChange={onAcceptAgentIdentityChange}
            />,
        );

        // Agent identity change banner shows and NEVER auto-acknowledges
        expect(
            screen.getByText(
                "An agent's identity changed. Its artifacts won't appear until you accept the new identity.",
            ),
        ).toBeInTheDocument();
        expect(onAcceptAgentIdentityChange).not.toHaveBeenCalled();

        // Human composer stays enabled (human sends unaffected!)
        expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled();
        expect(
            screen.queryByText(/Messages in this room are paused/),
        ).toBeNull();

        // Open Members drawer -> human count is 2, agent is separate, profile name is never shown
        await user.click(screen.getByRole("button", { name: "Members" }));
        expect(screen.getByText("Members (2)")).toBeInTheDocument();
        expect(screen.getByText("Agents (1)")).toBeInTheDocument();
        expect(screen.queryByText("AGENT_PROFILE_NAME_NEVER_SHOWN")).toBeNull();

        // Verify appears ONLY for Bob (human), never for the agent
        expect(screen.getAllByRole("button", { name: "Verify" })).toHaveLength(1);

        // Explicit click accepts new agent identity
        await user.click(
            screen.getAllByRole("button", { name: "Accept new agent identity" })[0]!,
        );
        expect(onAcceptAgentIdentityChange).toHaveBeenCalledWith(AGENT_ID);
    });

    it("hides agent embed cards when Hide agents is toggled and restores on Show", async () => {
        const user = userEvent.setup();
        const agentState = deriveRoomAgentState(
            { [ALICE]: [AGENT_ID] },
            { [AGENT_ID]: { owner: ALICE, runtime: "private-agent" } },
            { [ALICE]: { m: "join", n: "Alice" } },
        );

        render(
            <RoomView
                room={makeRoom({
                    roomId: ROOM,
                    name: "Working Group",
                    directWith: null,
                    agents: agentState,
                })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                ]}
                timeline={{
                    roomId: ROOM,
                    entries: [
                        makeEmbedEntry(),
                        {
                            key: "ev-human",
                            eventId: "$human1",
                            txnId: null,
                            sender: ALICE,
                            ts: 1_700_000_001_000,
                            state: {
                                s: "decrypted",
                                content: { kind: "text", body: "Human message stays visible" },
                                senderKind: "human",
                                trust: "verified",
                                shield: { color: "none", code: null, message: null },
                                caution: null,
                            },
                        },
                    ],
                    hasOlder: false,
                }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
            />,
        );

        expect(screen.getByText("Quarterly Brief")).toBeInTheDocument();
        expect(screen.getByText("Human message stays visible")).toBeInTheDocument();

        await user.click(screen.getByRole("button", { name: "Members" }));
        await user.click(screen.getByRole("checkbox", { name: "Hide agents" }));

        expect(screen.queryByText("Quarterly Brief")).toBeNull();
        expect(screen.getByText("Human message stays visible")).toBeInTheDocument();
        expect(
            screen.getByText(/Agent artifacts hidden in this room/),
        ).toBeInTheDocument();

        await user.click(screen.getByRole("button", { name: "Show" }));
        expect(screen.getByText("Quarterly Brief")).toBeInTheDocument();
        expect(
            screen.queryByText(/Agent artifacts hidden in this room/),
        ).toBeNull();
    });

    it("renders quiet system lines for agent add and remove from timeline events and live state transitions", () => {
        const agentState = deriveRoomAgentState(
            { [ALICE]: [AGENT_ID] },
            { [AGENT_ID]: { owner: ALICE, runtime: "private-agent" } },
            { [ALICE]: { m: "join", n: "Alice" } },
        );
        const emptyAgents = deriveRoomAgentState({}, {}, {});

        const { rerender } = render(
            <RoomView
                room={makeRoom({
                    roomId: ROOM,
                    name: "Working Group",
                    directWith: null,
                    agents: emptyAgents,
                })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                ]}
                timeline={{
                    roomId: ROOM,
                    entries: [
                        {
                            key: "m-join",
                            eventId: "$m1",
                            txnId: null,
                            sender: AGENT_ID,
                            ts: 1_700_000_000_000,
                            state: { s: "member", userId: AGENT_ID, membership: "join" },
                        },
                        {
                            key: "m-leave",
                            eventId: "$m2",
                            txnId: null,
                            sender: AGENT_ID,
                            ts: 1_700_000_005_000,
                            state: { s: "member", userId: AGENT_ID, membership: "leave" },
                        },
                    ],
                    hasOlder: false,
                }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
            />,
        );

        // Timeline member events for agent never leak raw @a... ID
        expect(screen.getByText("An agent was added")).toBeInTheDocument();
        expect(screen.getByText("An agent was removed")).toBeInTheDocument();
        expect(screen.queryByText(new RegExp(AGENT_ID))).toBeNull();

        // Live room.agents transition in a room without member timeline entries
        rerender(
            <RoomView
                room={makeRoom({
                    roomId: ROOM,
                    name: "Working Group",
                    directWith: null,
                    agents: agentState,
                })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                ]}
                timeline={{ roomId: ROOM, entries: [], hasOlder: false }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
            />,
        );

        expect(screen.getByText("Alice added an agent")).toBeInTheDocument();
    });

    it("hides agent-refused, agent-prose-refused, and agent-content entries while keeping human claims-agent visible and omitting 'No messages yet' (Blocking #4 & Nit #3)", async () => {
        const user = userEvent.setup();
        const agentState = deriveRoomAgentState(
            { [ALICE]: [AGENT_ID] },
            { [AGENT_ID]: { owner: ALICE, runtime: "private-agent" } },
            { [ALICE]: { m: "join", n: "Alice" } },
        );

        const entries: TimelineEntry[] = [
            makeEmbedEntry("ev-embed-only"),
            {
                key: "ev-agent-artifact",
                eventId: "$art1",
                txnId: null,
                sender: AGENT_ID,
                ts: 1_700_000_001_000,
                state: {
                    s: "decrypted",
                    content: { kind: "agent-content", type: "x.artifact.document" },
                    senderKind: "agent",
                    trust: "unverified",
                    shield: { color: "red", code: "unverified", message: null },
                    caution: null,
                },
            },
            {
                key: "ev-agent-prose",
                eventId: "$prose1",
                txnId: null,
                sender: AGENT_ID,
                ts: 1_700_000_002_000,
                state: {
                    s: "decrypted",
                    content: { kind: "text", body: "ignored" },
                    senderKind: "agent",
                    trust: "unverified",
                    shield: { color: "red", code: "unverified", message: null },
                    caution: null,
                },
            },
            {
                key: "ev-agent-refused",
                eventId: "$ref1",
                txnId: null,
                sender: AGENT_ID,
                ts: 1_700_000_003_000,
                state: {
                    s: "decrypted",
                    content: { kind: "agent-refused", reason: "own-origin-url" },
                    senderKind: "agent",
                    trust: "unverified",
                    shield: { color: "red", code: "unverified", message: null },
                    caution: null,
                },
            },
            {
                key: "ev-human-claims-agent",
                eventId: "$claims1",
                txnId: null,
                sender: BOB,
                ts: 1_700_000_004_000,
                state: {
                    s: "decrypted",
                    content: { kind: "agent-refused", reason: "claims-agent" },
                    senderKind: "human",
                    trust: "unverified",
                    shield: { color: "red", code: "unverified", message: null },
                    caution: null,
                },
            },
        ];

        const { rerender } = render(
            <RoomView
                room={makeRoom({
                    roomId: ROOM,
                    name: "Working Group",
                    directWith: null,
                    agents: agentState,
                })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                    { userId: BOB, membership: "join", displayName: "Bob", powerLevel: 0 },
                ]}
                timeline={{ roomId: ROOM, entries, hasOlder: false }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
            />,
        );

        await user.click(screen.getByRole("button", { name: "Members" }));
        await user.click(screen.getByRole("checkbox", { name: "Hide agents" }));

        expect(screen.queryByText("Quarterly Brief")).toBeNull();
        expect(screen.queryByText("Document artifact")).toBeNull();
        expect(
            screen.queryByText(
                "Agent chat messages are refused: agents may only share structured artifacts.",
            ),
        ).toBeNull();
        expect(
            screen.queryByText(
                "An agent sent a link to this app, which isn't allowed here.",
            ),
        ).toBeNull();
        // Human claims-agent refusal stays visible
        expect(
            screen.getByText("An agent sent something this app doesn't show."),
        ).toBeInTheDocument();

        // When a room only has agent entries and hideAgents is true -> NO "No messages yet" below hidden notice
        rerender(
            <RoomView
                room={makeRoom({
                    roomId: ROOM,
                    name: "Working Group",
                    directWith: null,
                    agents: agentState,
                })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                ]}
                timeline={{
                    roomId: ROOM,
                    entries: entries.slice(0, 4),
                    hasOlder: false,
                }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
                hideAgents={true}
            />,
        );
        expect(
            screen.getByText(/Agent artifacts hidden in this room/),
        ).toBeInTheDocument();
        expect(screen.queryByText("No messages yet")).toBeNull();
    });

    it("guards handleAcceptAgentIdentity against room switch and unmount (Blocking #5)", async () => {
        const user = userEvent.setup();
        const ROOM_A = "!roomA:home.example";
        const ROOM_B = "!roomB:home.example";

        let rejectRoomA!: (err: Error) => void;
        const onAccept = vi.fn().mockImplementationOnce(
            () =>
                new Promise((_res, rej) => {
                    rejectRoomA = rej;
                }),
        );

        const makeProps = (roomId: string, name: string) => {
            const agentState = deriveRoomAgentState(
                { [ALICE]: [AGENT_ID] },
                { [AGENT_ID]: { owner: ALICE, runtime: "private-agent" } },
                { [ALICE]: { m: "join", n: "Alice" } },
            );
            return {
                room: makeRoom({ roomId, name, directWith: null, agents: agentState }),
                ownUserId: ALICE,
                members: [
                    { userId: ALICE, membership: "join" as const, displayName: "Alice", powerLevel: 100 },
                ],
                timeline: { roomId, entries: [], hasOlder: false },
                status: DEFAULT_SYNC_STATUS,
                draft: "",
                onDraftChange: vi.fn(),
                onSend: vi.fn(() => ({ ok: true as const, key: "k1" })),
                onRetrySend: vi.fn(),
                onDiscardSend: vi.fn(),
                onLoadOlder: vi.fn(async () => ({ ok: true })),
                onAcknowledgeContentLoss: vi.fn(),
                memberIdentity: { [AGENT_ID]: "changed" as const },
                onAcceptAgentIdentityChange: onAccept,
            };
        };

        const { rerender, unmount } = render(<RoomView {...makeProps(ROOM_A, "Room A")} />);

        await user.click(
            screen.getByRole("button", { name: "Accept new agent identity" }),
        );
        await waitFor(() => expect(rejectRoomA).toBeDefined());
        expect(
            screen.getByRole("button", { name: "Accept new agent identity" }),
        ).toBeDisabled();

        // Switch to Room B while Room A's accept is still pending
        rerender(<RoomView {...makeProps(ROOM_B, "Room B")} />);
        expect(
            screen.getByRole("button", { name: "Accept new agent identity" }),
        ).toBeEnabled();

        // Reject Room A's stale promise -> Room B must NOT show Room A's error
        await act(async () => {
            rejectRoomA(new Error("stale room A failure"));
            await Promise.resolve();
        });
        expect(
            screen.queryByText(
                "Could not accept this agent's identity. Please try again.",
            ),
        ).toBeNull();
        expect(
            screen.getByRole("button", { name: "Accept new agent identity" }),
        ).toBeEnabled();

        // Test unmount guard with pending accept
        let resolveRoomB!: (v: { ok: false; message: string }) => void;
        onAccept.mockImplementationOnce(
            () => new Promise((r) => (resolveRoomB = r)),
        );
        await user.click(
            screen.getByRole("button", { name: "Accept new agent identity" }),
        );
        await waitFor(() => expect(resolveRoomB).toBeDefined());
        unmount();
        await act(async () => {
            resolveRoomB({ ok: false, message: "unmounted error" });
            await Promise.resolve();
        });
    });
});

describe("RoomView version-pinned replies to artifact embeds (S6 F4)", () => {
    function makeVersionedEmbedEntry(
        key: string,
        title: string | null,
        versionN: number | null,
        url = "https://pub.example.com/brief.pdf",
    ): TimelineEntry {
        return {
            key,
            eventId: `$${key}`,
            txnId: null,
            sender: AGENT_ID,
            ts: 1_700_000_000_000,
            state: {
                s: "decrypted",
                content: {
                    kind: "embed",
                    embed: {
                        v: 1,
                        kind: versionN === null ? "external" : "document",
                        url,
                        title,
                        mime_type: versionN === null ? null : "application/pdf",
                        version: { n: versionN, living: versionN !== null },
                        access: versionN === null ? null : "open",
                        size_bytes: null,
                        agent_attribution: {
                            principal: AGENT_ID,
                            on_behalf_of: ALICE,
                            runtime: "private-agent",
                        },
                    },
                    ownerConfirmed: true,
                },
                senderKind: "agent",
                trust: "verified",
                shield: { color: "none", code: null, message: null },
                caution: null,
            },
        };
    }

    it("sets replyTarget from embed Reply button, sends copied version.n (and null for external), clears on send/cancel/room switch", async () => {
        const user = userEvent.setup();
        const onSend = vi.fn(() => ({ ok: true as const, key: "local:1" }));
        const onDraftChange = vi.fn();
        const agentState = deriveRoomAgentState(
            { [ALICE]: [AGENT_ID] },
            { [AGENT_ID]: { owner: ALICE, runtime: "private-agent" } },
            { [ALICE]: { m: "join", n: "Alice" } },
        );
        const entries: TimelineEntry[] = [
            makeVersionedEmbedEntry("embed-v7", "Quarterly Brief", 7),
            makeVersionedEmbedEntry("embed-ext", null, null, "https://docs.example.org/spec"),
        ];

        const baseProps = (roomId: string, draft = "") => ({
            room: makeRoom({ roomId, name: "Working Group", directWith: null, agents: agentState }),
            ownUserId: ALICE,
            members: [{ userId: ALICE, membership: "join" as const, displayName: "Alice", powerLevel: 100 }],
            timeline: { roomId, entries, hasOlder: false },
            status: DEFAULT_SYNC_STATUS,
            draft,
            onDraftChange,
            onSend,
            onRetrySend: vi.fn(),
            onDiscardSend: vi.fn(),
            onLoadOlder: vi.fn(async () => ({ ok: true })),
            onAcknowledgeContentLoss: vi.fn(),
        });

        const { rerender } = render(<RoomView {...baseProps(ROOM, "Check section 2")} />);

        const replyButtons = screen.getAllByRole("button", { name: "Reply" });
        await user.click(replyButtons[0]!);

        expect(screen.getByText("Replying to Quarterly Brief, version 7")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Send message" }));
        expect(onSend).toHaveBeenCalledWith("Check section 2", {
            replyTo: { eventId: "$embed-v7", pinnedVersion: 7 },
        });
        expect(screen.queryByText(/Replying to/)).toBeNull();

        // External URL embed copies pinnedVersion: null and falls back to host
        await user.click(screen.getAllByRole("button", { name: "Reply" })[1]!);
        expect(screen.getByText("Replying to docs.example.org")).toBeInTheDocument();
        rerender(<RoomView {...baseProps(ROOM, "External note")} />);
        await user.click(screen.getByRole("button", { name: "Send message" }));
        expect(onSend).toHaveBeenLastCalledWith("External note", {
            replyTo: { eventId: "$embed-ext", pinnedVersion: null },
        });

        // Cancel clears banner
        await user.click(screen.getAllByRole("button", { name: "Reply" })[0]!);
        expect(screen.getByText("Replying to Quarterly Brief, version 7")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Cancel reply" }));
        expect(screen.queryByText(/Replying to/)).toBeNull();

        // Switching rooms clears banner (and stays cleared if switching back)
        await user.click(screen.getAllByRole("button", { name: "Reply" })[0]!);
        expect(screen.getByText("Replying to Quarterly Brief, version 7")).toBeInTheDocument();
        rerender(<RoomView {...baseProps("!room2:home.example", "")} />);
        expect(screen.queryByText(/Replying to/)).toBeNull();
        rerender(<RoomView {...baseProps(ROOM, "")} />);
        expect(screen.queryByText(/Replying to/)).toBeNull();
    });

    it("renders Re: labels for in-window embeds and out-of-window fallbacks without using reply body text", () => {
        const agentState = deriveRoomAgentState(
            { [ALICE]: [AGENT_ID] },
            { [AGENT_ID]: { owner: ALICE, runtime: "private-agent" } },
            { [ALICE]: { m: "join", n: "Alice" } },
        );
        const entries: TimelineEntry[] = [
            makeVersionedEmbedEntry("embed-v7", "Quarterly Brief", 7),
            {
                key: "reply-in-window",
                eventId: "$reply1",
                txnId: null,
                sender: ALICE,
                ts: 1_700_000_001_000,
                state: {
                    s: "decrypted",
                    content: {
                        kind: "text",
                        body: "BODY_SHOULD_NEVER_BE_IN_LABEL",
                        replyTo: { eventId: "$embed-v7", pinnedVersion: 7 },
                    },
                    senderKind: "human",
                    trust: "verified",
                    shield: { color: "none", code: null, message: null },
                    caution: null,
                },
            },
            {
                key: "reply-out-of-window",
                eventId: "$reply2",
                txnId: null,
                sender: ALICE,
                ts: 1_700_000_002_000,
                state: {
                    s: "decrypted",
                    content: {
                        kind: "text",
                        body: "Another comment",
                        replyTo: { eventId: "$older-embed", pinnedVersion: 7 },
                    },
                    senderKind: "human",
                    trust: "verified",
                    shield: { color: "none", code: null, message: null },
                    caution: null,
                },
            },
        ];

        render(
            <RoomView
                room={makeRoom({ roomId: ROOM, name: "Working Group", directWith: null, agents: agentState })}
                ownUserId={ALICE}
                members={[{ userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 }]}
                timeline={{ roomId: ROOM, entries, hasOlder: false }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
            />,
        );

        const inWindowLabel = screen.getByText("Re: Quarterly Brief, version 7");
        expect(inWindowLabel.textContent).not.toContain("BODY_SHOULD_NEVER_BE_IN_LABEL");
        expect(screen.getByText("Re: an artifact, version 7")).toBeInTheDocument();
    });
});

describe("RoomView safety moderation, blocking, mute, and context sharing (S8b)", () => {
    const REMOTE_BOB = "@bob:remote.example";

    function makeHumanMessage(key: string, sender: string, body: string): TimelineEntry {
        return {
            key,
            eventId: `$${key}`,
            txnId: null,
            sender,
            ts: 1_700_000_000_000,
            state: {
                s: "decrypted",
                content: { kind: "text", body },
                senderKind: "human",
                trust: "verified",
                shield: { color: "none", code: null, message: null },
                caution: null,
            },
        };
    }

    it("immediately hides messages/embeds from blocked users or servers and restores when unblocked", () => {
        const blocks: Array<{
            id: string;
            blockKind: "user" | "server";
            target: string;
            createdAt: string;
        }> = [];

        const safetyActions = {
            blocks,
            submitReport: vi.fn(),
            createBlock: vi.fn(),
            deleteBlock: vi.fn(),
        };

        const entries: TimelineEntry[] = [
            makeHumanMessage("m1", ALICE, "Alice stays visible"),
            makeHumanMessage("m2", REMOTE_BOB, "Bob blocked text"),
            makeEmbedEntry("e1"),
        ];

        const { rerender } = render(
            <RoomView
                room={makeRoom({ roomId: ROOM, name: "Group", directWith: null })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                    { userId: REMOTE_BOB, membership: "join", displayName: "Bob", powerLevel: 0 },
                ]}
                timeline={{ roomId: ROOM, entries, hasOlder: false }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
                safetyActions={safetyActions}
            />,
        );

        expect(screen.getByText("Alice stays visible")).toBeInTheDocument();
        expect(screen.getByText("Bob blocked text")).toBeInTheDocument();

        // Block remote server -> Bob's message hides immediately
        rerender(
            <RoomView
                room={makeRoom({ roomId: ROOM, name: "Group", directWith: null })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                    { userId: REMOTE_BOB, membership: "join", displayName: "Bob", powerLevel: 0 },
                ]}
                timeline={{ roomId: ROOM, entries, hasOlder: false }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
                safetyActions={{
                    ...safetyActions,
                    blocks: [
                        {
                            id: "blk-server",
                            blockKind: "server",
                            target: "remote.example",
                            createdAt: "2026-12-13T00:00:00.000Z",
                        },
                    ],
                }}
            />,
        );

        expect(screen.getByText("Alice stays visible")).toBeInTheDocument();
        expect(screen.queryByText("Bob blocked text")).toBeNull();
        expect(
            screen.getByText("Messages from blocked users or servers are hidden."),
        ).toBeInTheDocument();

        // Unblock -> Bob's message restores
        rerender(
            <RoomView
                room={makeRoom({ roomId: ROOM, name: "Group", directWith: null })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                    { userId: REMOTE_BOB, membership: "join", displayName: "Bob", powerLevel: 0 },
                ]}
                timeline={{ roomId: ROOM, entries, hasOlder: false }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
                safetyActions={safetyActions}
            />,
        );
        expect(screen.getByText("Bob blocked text")).toBeInTheDocument();
    });

    it("gates Block user and Block server behind ConfirmPopup, supports member Report, Mute aria-pressed, and Share to private assistant", async () => {
        const user = userEvent.setup();
        const clipboardWrite = vi.fn(async () => undefined);
        Object.defineProperty(navigator, "clipboard", {
            value: { writeText: clipboardWrite },
            configurable: true,
        });

        const createBlock = vi.fn(async (req) => ({
            id: "blk-1",
            ...req,
            createdAt: "2026-12-13T00:00:00.000Z",
        }));
        const submitReport = vi.fn(async () => ({
            id: "rep-1",
            targetKind: "user" as const,
            reason: "harassment" as const,
            status: "open" as const,
            reviewQueue: "operator-safety",
            createdAt: "2026-12-13T00:00:00.000Z",
        }));
        const onSend = vi.fn(() => ({ ok: true as const, key: "k-notice" }));

        render(
            <RoomView
                room={makeRoom({ roomId: ROOM, name: "Group", directWith: null })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                    { userId: REMOTE_BOB, membership: "join", displayName: "Bob", powerLevel: 0 },
                ]}
                timeline={{
                    roomId: ROOM,
                    entries: [makeHumanMessage("m1", REMOTE_BOB, "Shareable room text")],
                    hasOlder: false,
                }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={onSend}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
                safetyActions={{
                    blocks: [],
                    submitReport,
                    createBlock,
                    deleteBlock: vi.fn(),
                }}
            />,
        );

        // Mute toggle uses aria-pressed and persists
        const muteBtn = screen.getByRole("button", { name: "Mute room" });
        expect(muteBtn).toHaveAttribute("aria-pressed", "false");
        await user.click(muteBtn);
        expect(
            screen.getByRole("button", { name: "Unmute room" }),
        ).toHaveAttribute("aria-pressed", "true");

        // Share to private assistant requires explicit consent & posts visible room notice
        await user.click(
            screen.getByRole("button", { name: "Share to private assistant" }),
        );
        expect(
            screen.getByText(/will also post a visible notice in this room/i),
        ).toBeInTheDocument();
        await user.click(
            screen.getByRole("button", { name: "Copy & post room notice" }),
        );
        await waitFor(() =>
            expect(clipboardWrite).toHaveBeenCalledWith("Shareable room text"),
        );
        expect(onSend).toHaveBeenCalledWith(
            "Shared a message from this room to their private assistant.",
        );

        // Members drawer -> Report user, Block user, Block server (gated behind ConfirmPopup)
        await user.click(screen.getByRole("button", { name: "Members" }));
        await user.click(screen.getByRole("button", { name: "Block server" }));
        expect(screen.getByText("Block server?")).toBeInTheDocument();
        await user.click(
            screen.getAllByRole("button", { name: "Block server" }).at(-1)!,
        );
        await waitFor(() =>
            expect(createBlock).toHaveBeenCalledWith({
                blockKind: "server",
                target: "remote.example",
            }),
        );

        // Member Report opens ReportModal for user target
        await user.click(screen.getAllByRole("button", { name: "Report" }).at(-1)!);
        expect(screen.getByText("Report user")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Submit report" }));
        await waitFor(() => expect(submitReport).toHaveBeenCalledTimes(1));
    });

    it("forwards embedOriginConfig to ArtifactEmbedCard so subdomain interactive_code mounts a sandboxed iframe on click", async () => {
        const user = userEvent.setup();
        const agentState = deriveRoomAgentState(
            { [ALICE]: [AGENT_ID] },
            { [AGENT_ID]: { owner: ALICE, runtime: "private-agent" } },
            { [ALICE]: { m: "join", n: "Alice" } },
        );
        const interactiveEntry: TimelineEntry = {
            key: "ev-interactive",
            eventId: "$ev-interactive",
            txnId: null,
            sender: AGENT_ID,
            ts: 1_700_000_000_000,
            state: {
                s: "decrypted",
                content: {
                    kind: "embed",
                    embed: {
                        v: 1,
                        kind: "interactive_code",
                        url: "https://tok1.pub.example.com/",
                        title: "Interactive Brief",
                        mime_type: "text/html",
                        version: { n: 2, living: true },
                        access: "open",
                        size_bytes: 1024,
                        agent_attribution: {
                            principal: AGENT_ID,
                            on_behalf_of: ALICE,
                            runtime: "private-agent",
                        },
                    },
                    ownerConfirmed: true,
                },
                senderKind: "agent",
                trust: "unverified",
                shield: { color: "red", code: "unverified", message: null },
                caution: null,
            },
        };

        const { container } = render(
            <RoomView
                room={makeRoom({
                    roomId: ROOM,
                    name: "Working Group",
                    directWith: null,
                    agents: agentState,
                })}
                ownUserId={ALICE}
                members={[
                    { userId: ALICE, membership: "join", displayName: "Alice", powerLevel: 100 },
                    { userId: AGENT_ID, membership: "join", displayName: "Agent", powerLevel: 0 },
                ]}
                timeline={{ roomId: ROOM, entries: [interactiveEntry], hasOlder: false }}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn(() => ({ ok: true as const, key: "k1" }))}
                onRetrySend={vi.fn()}
                onDiscardSend={vi.fn()}
                onLoadOlder={vi.fn(async () => ({ ok: true }))}
                onAcknowledgeContentLoss={vi.fn()}
                embedOriginConfig={{
                    contentBaseUrl: "https://pub.example.com",
                    contentUrlStyle: "subdomain",
                }}
            />,
        );

        expect(container.querySelector("iframe")).toBeNull();
        await user.click(screen.getByRole("button", { name: "Load interactive content" }));
        const iframe = container.querySelector("iframe");
        expect(iframe).not.toBeNull();
        expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
        expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });
});

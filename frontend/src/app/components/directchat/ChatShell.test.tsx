import { useState } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { FEDERATION_UNREACHABLE_MESSAGE } from "@/app/lib/chat/roomActions";
import { isInviteBlocked } from "@/app/lib/chat/safetyActions";
import { ChatSidebarProvider, useChatSidebarContext } from "@/app/contexts/ChatSidebarContext";
import { SidebarHumanThread } from "@/app/components/shared/SidebarHumanThread";
import { deriveRoomAgentState } from "@/app/lib/chat/roomState";
import type { AgentThreadGrant } from "@/app/lib/mikeApi";
import { ChatShell } from "./ChatShell";
import { FakeChatWorkspaceClient, makeRoom } from "./__tests__/fakeChatClient";
import type { ChatRoomActions } from "./types";

/** Renders the human rooms/invites the shell published to the shared sidebar. */
function TestChatSidebar() {
    const sidebar = useChatSidebarContext();
    if (!sidebar) return null;
    return (
        <aside aria-label="Test chat sidebar">
            {sidebar.rooms.map((room) => {
                if (
                    room.membership === "invite" &&
                    isInviteBlocked(room, [...sidebar.blockedEntries])
                ) {
                    return null;
                }
                return (
                    <SidebarHumanThread
                        key={room.roomId}
                        room={room}
                        members={sidebar.membersByRoom(room.roomId)}
                        isActive={sidebar.selectedRoomId === room.roomId}
                        busyAction={sidebar.inviteBusy[room.roomId] ?? null}
                        error={sidebar.inviteErrors[room.roomId] ?? null}
                        isMuted={sidebar.mutedRoomIds.has(room.roomId)}
                        onSelect={() => sidebar.onSelectRoom?.(room.roomId)}
                        onAccept={
                            sidebar.onAcceptInvite
                                ? () => sidebar.onAcceptInvite?.(room.roomId)
                                : undefined
                        }
                        onDecline={
                            sidebar.onDeclineInvite
                                ? () => sidebar.onDeclineInvite?.(room.roomId)
                                : undefined
                        }
                    />
                );
            })}
        </aside>
    );
}

function ChatShellWithTestSidebar(
    props: React.ComponentProps<typeof ChatShell>,
) {
    return (
        <ChatSidebarProvider>
            <ChatShell {...props} />
            <TestChatSidebar />
        </ChatSidebarProvider>
    );
}

describe("ChatShell", () => {
    it("warns beforeunload while unsent draft text or unsentAtRisk exists, and stops once clear", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!dm:home.example",
                directWith: "@bob:other.example",
            }),
        ]);
        client.setTimeline("!dm:home.example", []);

        render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                }}
                initialRoomId="!dm:home.example"
            />,
        );

        const fireBeforeUnload = () => {
            const event = new Event("beforeunload", { cancelable: true });
            window.dispatchEvent(event);
            return event;
        };

        // Empty draft and unsentAtRisk === 0: no warning.
        expect(fireBeforeUnload().defaultPrevented).toBe(false);

        // Typing a draft triggers beforeunload protection.
        const textbox = screen.getByRole("textbox", { name: "Message" });
        await user.type(textbox, "Draft message");
        expect(fireBeforeUnload().defaultPrevented).toBe(true);

        // Sending clears the draft; when unsentAtRisk is 0, warning clears.
        await user.click(screen.getByRole("button", { name: "Send message" }));
        expect(fireBeforeUnload().defaultPrevented).toBe(false);

        // Server/outbox unsentAtRisk > 0 also triggers beforeunload warning.
        act(() => client.setStatus({ unsentAtRisk: 2 }));
        expect(fireBeforeUnload().defaultPrevented).toBe(true);
        expect(
            screen.getByText(
                /2 messages not saved yet\. Leaving this page will lose unsent text\./,
            ),
        ).toBeInTheDocument();
    });

    it("renders status banners, truthful no-prior-history notice, and key-change pause placeholder", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        const longOtherId =
            "@extremely.long.federated.member.id:external-partner-homeserver.example.org";
        client.setRooms([
            makeRoom({
                roomId: "!group:home.example",
                name: "Working Group",
                directWith: null,
            }),
        ]);
        client.setMembers("!group:home.example", [
            {
                userId: "@alice:home.example",
                membership: "join",
                displayName: "Alice",
                powerLevel: 100,
            },
            {
                userId: longOtherId,
                membership: "join",
                displayName: "Partner",
                powerLevel: 0,
            },
        ]);
        client.setTimeline("!group:home.example", []);
        client.setStatus({
            heldUp: true,
            cannotReach: true,
            contentMayBeLost: true,
        });

        const onAcceptIdentityChange = vi.fn();
        const onShowIdentityDetails = vi.fn();
        const onDismissNewDeviceNotice = vi.fn();

        render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                    newDeviceNotice: true,
                    onDismissNewDeviceNotice,
                    identityChangedUsers: {
                        "!group:home.example": [longOtherId],
                    },
                    memberIdentity: {
                        "@alice:home.example": "verified",
                        [longOtherId]: "changed",
                    },
                    onAcceptIdentityChange,
                    onShowIdentityDetails,
                }}
                initialRoomId="!group:home.example"
            />,
        );

        expect(screen.getByText("Syncing is held up.")).toBeInTheDocument();
        expect(
            screen.getByText("Can't reach the server. Retrying…"),
        ).toBeInTheDocument();
        expect(screen.getByText("Some messages may be missing.")).toBeInTheDocument();
        expect(
            screen.getByText(
                "This browser can read messages from now on. It cannot show earlier ones.",
            ),
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                /This browser can read messages from now on\. It cannot show earlier ones\. New members and new devices cannot read messages sent before they joined or were approved\./,
            ),
        ).toBeInTheDocument();
        expect(
            screen.getByText("Messages in this room are end-to-end encrypted."),
        ).toBeInTheDocument();
        expect(
            screen.getByText("Room names are visible to the servers."),
        ).toBeInTheDocument();

        // Key-change pause banner actions
        await user.click(screen.getByRole("button", { name: "Details" }));
        expect(onShowIdentityDetails).toHaveBeenCalledWith(
            "!group:home.example",
            [longOtherId],
        );
        await user.click(screen.getByRole("button", { name: "Accept" }));
        expect(onAcceptIdentityChange).toHaveBeenCalledWith(
            "!group:home.example",
            [longOtherId],
        );

        // Toggle member list and verify long IDs wrap + selected state + responsive classes
        const membersButton = screen.getByRole("button", { name: "Members" });
        await user.click(membersButton);
        expect(membersButton).toHaveClass("liquid-glass-selected");
        const membersAside = screen.getByRole("complementary", {
            name: "Room members",
        });
        expect(membersAside).toHaveClass("w-full", "md:w-64");

        const memberIdElements = screen.getAllByText(longOtherId);
        expect(memberIdElements.length).toBeGreaterThan(0);
        for (const el of memberIdElements) {
            expect(el.className).toContain("[overflow-wrap:anywhere]");
        }
        expect(screen.getByText("Identity changed")).toBeInTheDocument();
    });

    it("resets scroll-to-bottom state and scrolls to bottom when switching rooms", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!r1:home.example",
                name: "Room One",
                directWith: null,
            }),
            makeRoom({
                roomId: "!r2:home.example",
                name: "Room Two",
                directWith: null,
            }),
        ]);
        client.setTimeline("!r1:home.example", []);
        client.setTimeline("!r2:home.example", []);

        render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                }}
                initialRoomId="!r1:home.example"
            />,
        );

        const timelineEl = document.querySelector(
            ".overflow-y-auto.min-w-0",
        ) as HTMLDivElement;
        expect(timelineEl).not.toBeNull();

        Object.defineProperty(timelineEl, "scrollHeight", {
            configurable: true,
            value: 1000,
        });
        Object.defineProperty(timelineEl, "clientHeight", {
            configurable: true,
            value: 300,
        });
        Object.defineProperty(timelineEl, "scrollTop", {
            configurable: true,
            writable: true,
            value: 0,
        });

        act(() => {
            timelineEl.dispatchEvent(new Event("scroll"));
        });
        expect(
            screen.getByRole("button", { name: "Scroll to latest messages" }),
        ).toBeInTheDocument();

        await user.click(screen.getByRole("button", { name: /Room Two/i }));

        expect(
            screen.queryByRole("button", { name: "Scroll to latest messages" }),
        ).toBeNull();
        expect(timelineEl.scrollTop).toBe(1000);
    });

    it("wires New Chat, invite accept/decline consent, member invite, and leave room via roomActions", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!group:home.example",
                name: "Working Group",
                directWith: null,
                joinedCount: 2,
            }),
            makeRoom({
                roomId: "!invite1:other.example",
                membership: "invite",
                name: "Hidden Invite Name",
                topic: "Hidden Invite Topic",
                directWith: null,
                invite: {
                    inviter: "@counsel:other.example",
                    inviterDisplayName: "External Counsel",
                    isDirect: true,
                },
            }),
            makeRoom({
                roomId: "!invite2:home.example",
                membership: "invite",
                directWith: null,
                invite: {
                    inviter: "@dave:home.example",
                    inviterDisplayName: "Dave",
                    isDirect: false,
                },
            }),
        ]);
        client.setMembers("!group:home.example", [
            {
                userId: "@alice:home.example",
                membership: "join",
                displayName: "Alice",
                powerLevel: 100,
            },
            {
                userId: "@pbob:home.example",
                membership: "join",
                displayName: "Bob",
                powerLevel: 0,
            },
        ]);
        client.setTimeline("!group:home.example", []);

        const onSelectRoomRoute = vi.fn();
        const roomActions: ChatRoomActions = {
            lookupProfile: vi.fn().mockResolvedValue({
                ok: true,
                userId: "@carol:partner.example",
                displayName: "Carol",
            }),
            createDirectRoom: vi.fn().mockImplementation(async (userId) => {
                client.setRooms([
                    ...client.rooms(),
                    makeRoom({
                        roomId: "!newdm:home.example",
                        directWith: userId,
                    }),
                ]);
                client.setTimeline("!newdm:home.example", []);
                return {
                    ok: true,
                    roomId: "!newdm:home.example",
                    directUpdated: true,
                };
            }),
            createGroupRoom: vi.fn().mockResolvedValue({
                ok: true,
                roomId: "!newgrp:home.example",
                directUpdated: false,
            }),
            inviteMember: vi.fn().mockResolvedValue({
                ok: true,
                roomId: "!group:home.example",
            }),
            acceptInvite: vi
                .fn()
                .mockResolvedValueOnce({
                    ok: false,
                    code: "federation-unreachable",
                    message: FEDERATION_UNREACHABLE_MESSAGE,
                })
                .mockResolvedValueOnce({
                    ok: true,
                    roomId: "!invite1:other.example",
                    directUpdated: true,
                }),
            declineInvite: vi.fn().mockResolvedValue({
                ok: true,
                roomId: "!invite2:home.example",
                forgot: true,
            }),
            leaveRoom: vi
                .fn()
                .mockResolvedValueOnce({
                    ok: false,
                    code: "network",
                    message:
                        "Couldn't reach your chat server. Check your connection and try again.",
                })
                .mockResolvedValueOnce({
                    ok: true,
                    roomId: "!group:home.example",
                    forgot: false,
                }),
            searchContacts: vi.fn().mockResolvedValue({
                contacts: [
                    { handle: "bob", display_name: "Bob", user_id: "@pbob:home.example" },
                    { handle: "erin", display_name: "Erin", user_id: "@perin:home.example" },
                ],
            }),
        };

        render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                    roomActions,
                }}
                initialRoomId="!group:home.example"
                onSelectRoomRoute={onSelectRoomRoute}
            />,
        );

        // Invite never auto-joined and never renders hidden name/topic before acceptance
        expect(roomActions.acceptInvite).not.toHaveBeenCalled();
        expect(screen.queryByText("Hidden Invite Name")).toBeNull();
        expect(screen.queryByText("Hidden Invite Topic")).toBeNull();

        // First accept fails -> shows §D.9 error without leaving room selection broken
        const acceptButtons = screen.getAllByRole("button", { name: "Accept" });
        await user.click(acceptButtons[0]!);
        expect(await screen.findByRole("alert")).toHaveTextContent(
            FEDERATION_UNREACHABLE_MESSAGE,
        );

        // Decline second invite calls declineInvite
        const declineButtons = screen.getAllByRole("button", { name: "Decline" });
        await user.click(declineButtons[1]!);
        await waitFor(() =>
            expect(roomActions.declineInvite).toHaveBeenCalledWith(
                "!invite2:home.example",
            ),
        );

        // Member list "Invite" opens InviteMemberModal and invites Erin
        await user.click(screen.getByRole("button", { name: "Members" }));
        await user.click(screen.getByRole("button", { name: "Invite" }));
        await user.type(
            await screen.findByRole("searchbox", { name: "Search people" }),
            "bob",
        );
        expect(
            await screen.findByRole("button", { name: /Bob/i }),
        ).toBeDisabled();
        await user.click(screen.getByRole("button", { name: /Erin/i }));
        await user.click(
            screen.getAllByRole("button", { name: "Invite" }).at(-1)!,
        );
        await waitFor(() =>
            expect(roomActions.inviteMember).toHaveBeenCalledWith(
                "!group:home.example",
                "@perin:home.example",
            ),
        );

        // Leave room confirmation: failure keeps popup open with error; retry succeeds and clears selection
        await user.click(screen.getByRole("button", { name: "Room options" }));
        await user.click(await screen.findByText("Leave room"));
        await user.click(
            screen.getAllByRole("button", { name: "Leave room" }).at(-1)!,
        );
        expect(
            await screen.findByText(
                "Couldn't reach your chat server. Check your connection and try again.",
            ),
        ).toBeInTheDocument();
        await user.click(
            screen.getAllByRole("button", { name: "Leave room" }).at(-1)!,
        );
        await waitFor(() =>
            expect(onSelectRoomRoute).toHaveBeenCalledWith(null),
        );

        // New chat button opens NewChatModal and creates a DM
        await user.click(
            screen.getAllByRole("button", { name: "New chat" })[0]!,
        );
        await user.type(
            await screen.findByRole("searchbox", { name: "Search people" }),
            "erin",
        );
        await user.click(await screen.findByRole("button", { name: /Erin/i }));
        await user.click(screen.getByRole("button", { name: "Start chat" }));
        await waitFor(() =>
            expect(roomActions.createDirectRoom).toHaveBeenCalledWith(
                "@perin:home.example",
            ),
        );
        expect(onSelectRoomRoute).toHaveBeenCalledWith("!newdm:home.example");
    });

    it("renders consent-only InviteCard (never RoomView or room name) on direct route entry to an invited room", async () => {
        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!invite-direct:other.example",
                membership: "invite",
                name: "Secret Invited Room Name",
                topic: "Secret Invited Topic",
                directWith: null,
                invite: {
                    inviter: "@counsel:other.example",
                    inviterDisplayName: "External Counsel",
                    isDirect: true,
                },
            }),
        ]);
        client.setTimeline("!invite-direct:other.example", []);

        const acceptInvite = vi.fn().mockResolvedValue({
            ok: true as const,
            roomId: "!invite-direct:other.example",
            directUpdated: true,
        });
        const declineInvite = vi.fn().mockResolvedValue({
            ok: true as const,
            roomId: "!invite-direct:other.example",
            forgot: true,
        });

        const roomActions: ChatRoomActions = {
            lookupProfile: vi.fn(),
            createDirectRoom: vi.fn(),
            createGroupRoom: vi.fn(),
            inviteMember: vi.fn(),
            acceptInvite,
            declineInvite,
            leaveRoom: vi.fn(),
        };

        const { rerender } = render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                    roomActions,
                }}
                initialRoomId="!invite-direct:other.example"
            />,
        );

        // RoomView must NOT mount and room name/topic must NOT leak before acceptance
        expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Room options" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Members" })).toBeNull();
        expect(screen.queryByText("Secret Invited Room Name")).toBeNull();
        expect(screen.queryByText("Secret Invited Topic")).toBeNull();

        // Invite consent card IS shown in the main pane (alongside sidebar card)
        expect(
            screen.getAllByText("Direct message invite").length,
        ).toBeGreaterThanOrEqual(2);
        expect(
            screen.getAllByText("External Counsel").length,
        ).toBeGreaterThanOrEqual(2);
        expect(
            screen.getAllByText("@counsel:other.example").length,
        ).toBeGreaterThanOrEqual(2);
        expect(
            screen.getAllByText("Server: other.example").length,
        ).toBeGreaterThanOrEqual(2);

        // Left / non-joined / missing room ID falls back to empty selection state
        rerender(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                    roomActions,
                }}
                initialRoomId="!missing:home.example"
            />,
        );
        expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
        expect(screen.getByText("Select a conversation")).toBeInTheDocument();

        // Left room must NOT render RoomView or leak room name
        act(() => {
            client.setRooms([
                makeRoom({
                    roomId: "!left:home.example",
                    membership: "leave",
                    name: "Left Room Should Not Open",
                }),
                ...client.rooms(),
            ]);
        });
        rerender(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                    roomActions,
                }}
                initialRoomId="!left:home.example"
            />,
        );
        expect(screen.queryByText("Left Room Should Not Open")).toBeNull();
        expect(screen.getByText("Select a conversation")).toBeInTheDocument();
    });

    it("prevents synchronous double-invocation of invite actions before React re-renders", async () => {
        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!inv:other.example",
                membership: "invite",
                invite: {
                    inviter: "@counsel:other.example",
                    inviterDisplayName: "Counsel",
                    isDirect: true,
                },
            }),
        ]);

        let resolveAccept!: (value: {
            ok: true;
            roomId: string;
            directUpdated: boolean;
        }) => void;
        const acceptInvite = vi.fn(
            () =>
                new Promise<{
                    ok: true;
                    roomId: string;
                    directUpdated: boolean;
                }>((resolve) => {
                    resolveAccept = resolve;
                }),
        );
        const roomActions: ChatRoomActions = {
            lookupProfile: vi.fn(),
            createDirectRoom: vi.fn(),
            createGroupRoom: vi.fn(),
            inviteMember: vi.fn(),
            acceptInvite,
            declineInvite: vi.fn(),
            leaveRoom: vi.fn(),
        };

        render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                    roomActions,
                }}
                initialRoomId="!inv:other.example"
            />,
        );

        // Two rapid clicks across the rendered Accept buttons before React commits busy state
        const acceptButtons = screen.getAllByRole("button", { name: "Accept" });
        await act(async () => {
            acceptButtons[0]!.click();
            acceptButtons[1]!.click();
        });
        expect(acceptInvite).toHaveBeenCalledTimes(1);

        await act(async () => {
            resolveAccept({
                ok: true,
                roomId: "!inv:other.example",
                directUpdated: true,
            });
        });
    });

    it("preserves newly selected room if switched while leaveRoom is in flight, and clears left room draft", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!r1:home.example",
                name: "Room One",
                directWith: null,
            }),
            makeRoom({
                roomId: "!r2:home.example",
                name: "Room Two",
                directWith: null,
            }),
        ]);
        client.setTimeline("!r1:home.example", []);
        client.setTimeline("!r2:home.example", []);

        let resolveLeave!: (value: {
            ok: true;
            roomId: string;
            forgot: boolean;
        }) => void;
        const leaveRoom = vi.fn(
            () =>
                new Promise<{
                    ok: true;
                    roomId: string;
                    forgot: boolean;
                }>((resolve) => {
                    resolveLeave = resolve;
                }),
        );
        const onSelectRoomRoute = vi.fn();
        const roomActions: ChatRoomActions = {
            lookupProfile: vi.fn(),
            createDirectRoom: vi.fn(),
            createGroupRoom: vi.fn(),
            inviteMember: vi.fn(),
            acceptInvite: vi.fn(),
            declineInvite: vi.fn(),
            leaveRoom,
        };

        render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                    roomActions,
                }}
                initialRoomId="!r1:home.example"
                onSelectRoomRoute={onSelectRoomRoute}
            />,
        );

        // Type draft in Room One so beforeunload becomes active
        await user.type(
            screen.getByRole("textbox", { name: "Message" }),
            "Unsent draft in room one",
        );
        const beforeLeaveEvent = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(beforeLeaveEvent);
        expect(beforeLeaveEvent.defaultPrevented).toBe(true);

        // Initiate leave on Room One
        await user.click(screen.getByRole("button", { name: "Room options" }));
        await user.click(await screen.findByText("Leave room"));
        await user.click(
            screen.getAllByRole("button", { name: "Leave room" }).at(-1)!,
        );
        expect(leaveRoom).toHaveBeenCalledWith("!r1:home.example");

        // Switch to Room Two before leaveRoom resolves
        await user.click(screen.getByRole("button", { name: /Room Two/i }));
        expect(onSelectRoomRoute).toHaveBeenCalledWith("!r2:home.example");
        expect(
            screen.getByRole("heading", { name: "Room Two" }),
        ).toBeInTheDocument();

        // Resolve leaveRoom for Room One
        await act(async () => {
            resolveLeave({
                ok: true,
                roomId: "!r1:home.example",
                forgot: false,
            });
        });

        // Room Two MUST remain selected and route must NOT be cleared to null
        expect(onSelectRoomRoute).not.toHaveBeenCalledWith(null);
        expect(
            screen.getByRole("heading", { name: "Room Two" }),
        ).toBeInTheDocument();

        // Left room's draft MUST be deleted so beforeunload is no longer active
        const afterLeaveEvent = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(afterLeaveEvent);
        expect(afterLeaveEvent.defaultPrevented).toBe(false);
    });

    it("plumbs identityChangedVerifiedUsers, onVerifyMember, and onShowHelp through ChatShell", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!group:home.example",
                name: "Trust Room",
                directWith: null,
                joinedCount: 3,
            }),
        ]);
        client.setMembers("!group:home.example", [
            { userId: "@alice:home.example", membership: "join", displayName: "Alice", powerLevel: 100 },
            { userId: "@bob:other.example", membership: "join", displayName: "Bob", powerLevel: 0 },
            { userId: "@carol:other.example", membership: "join", displayName: "Carol", powerLevel: 0 },
        ]);
        client.setTimeline("!group:home.example", []);

        const onAcceptIdentityChange = vi.fn();
        const onShowIdentityDetails = vi.fn();
        const onVerifyMember = vi.fn();
        const onShowHelp = vi.fn();

        render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                    identityChangedUsers: { "!group:home.example": ["@bob:other.example"] },
                    identityChangedVerifiedUsers: ["@bob:other.example"],
                    memberIdentity: {
                        "@alice:home.example": "verified",
                        "@bob:other.example": "changed",
                        "@carol:other.example": "unverified",
                    },
                    onAcceptIdentityChange,
                    onShowIdentityDetails,
                    onVerifyMember,
                    onShowHelp,
                }}
                initialRoomId="!group:home.example"
            />,
        );

        await user.click(screen.getByRole("button", { name: "Accept and verify again" }));
        expect(onAcceptIdentityChange).toHaveBeenCalledWith("!group:home.example", ["@bob:other.example"]);

        await user.click(screen.getByRole("button", { name: "Members" }));
        await user.click(screen.getByRole("button", { name: "Verify" }));
        expect(onVerifyMember).toHaveBeenCalledWith("@carol:other.example");

        await user.click(screen.getByRole("button", { name: "Chat options" }));
        await user.click(await screen.findByText("Browser storage & licences"));
        expect(onShowHelp).toHaveBeenCalledTimes(1);
    });

    it("wires Agent grants menu and per-room Hide agents preference when agentActions is supplied", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        const agentId = "@a0123456789abcdefghij:home.example";

        client.setRooms([
            makeRoom({
                roomId: "!r1:home.example",
                name: "Room One",
                directWith: null,
            }),
            makeRoom({
                roomId: "!r2:home.example",
                name: "Room Two",
                directWith: null,
            }),
        ]);
        const embedEntry = (key: string, title: string) => ({
            key,
            eventId: `$${key}`,
            txnId: null,
            sender: agentId,
            ts: 1_700_000_000_000,
            state: {
                s: "decrypted" as const,
                content: {
                    kind: "embed" as const,
                    embed: {
                        v: 1 as const,
                        kind: "external" as const,
                        url: "https://example.com/doc",
                        title,
                        mime_type: null,
                        version: { n: null, living: false },
                        access: null,
                        size_bytes: null,
                        agent_attribution: {
                            principal: agentId,
                            on_behalf_of: "@alice:home.example",
                            runtime: "private-agent" as const,
                        },
                    },
                    ownerConfirmed: true,
                },
                senderKind: "agent" as const,
                trust: "unverified" as const,
                shield: { color: "red" as const, code: "unverified" as const, message: null },
                caution: null,
            },
        });
        client.setTimeline("!r1:home.example", [embedEntry("e1", "Room One Artifact")]);
        client.setTimeline("!r2:home.example", [embedEntry("e2", "Room Two Artifact")]);

        const listGrants = vi.fn(async () => []);

        render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                    agentActions: {
                        ownPrincipal: {
                            principalId: "p1",
                            agentUserId: agentId,
                        },
                        listGrants,
                        addOwnAgent: vi.fn(),
                        removeOwnAgent: vi.fn(),
                        revokeGrant: vi.fn(),
                    },
                }}
                initialRoomId="!r1:home.example"
            />,
        );

        // Hide agents in Room One
        expect(screen.getByText("Room One Artifact")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Members" }));
        await user.click(screen.getByRole("checkbox", { name: "Hide agents" }));
        expect(screen.queryByText("Room One Artifact")).toBeNull();

        // Switch to Room Two -> Room Two artifacts stay visible
        await user.click(screen.getByRole("button", { name: /Room Two/i }));
        expect(screen.getByText("Room Two Artifact")).toBeInTheDocument();

        // Switch back to Room One -> Room One remains hidden
        await user.click(screen.getByRole("button", { name: /Room One/i }));
        expect(screen.queryByText("Room One Artifact")).toBeNull();

        // Open Agent grants from Chat options menu
        await user.click(screen.getByRole("button", { name: "Chat options" }));
        await user.click(await screen.findByText("Agent grants"));
        expect(await screen.findByText("No agent grants")).toBeInTheDocument();
        expect(listGrants).toHaveBeenCalledTimes(1);
    });

    it("syncs x.agent.grant best-effort when revoking a grant from AgentGrantsModal for a known owned room (Nit #4)", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        const ownUser = "@alice:home.example";
        const agentId = "@a0123456789abcdefghij:home.example";
        const knownRoomId = "!r1:home.example";
        const unknownRoomId = "!unknown:home.example";

        client.setRooms([
            makeRoom({
                roomId: knownRoomId,
                name: "Room One",
                directWith: null,
                agents: deriveRoomAgentState(
                    { [ownUser]: [agentId] },
                    { [agentId]: { owner: ownUser, runtime: "private-agent" } },
                    { [ownUser]: { m: "join", n: "Alice" } },
                ),
            }),
        ]);
        client.setTimeline(knownRoomId, []);

        const makeGrant = (id: string, roomId: string, label: string): AgentThreadGrant => ({
            id,
            principal_id: "p1",
            owner_user_id: "owner-1",
            room_id: roomId,
            label,
            kinds: ["document"],
            max_per_hour: 10,
            max_per_day: 40,
            standing: false,
            expires_at: "2027-03-13T00:00:00.000Z",
            state: "active",
            revoke_reason: null,
            created_at: "2026-12-13T00:00:00.000Z",
            activated_at: "2026-12-13T00:01:00.000Z",
            revoked_at: null,
        });

        const grantKnown = makeGrant("g-known", knownRoomId, "Room One Grant");
        const grantUnknown = makeGrant("g-unknown", unknownRoomId, "Unknown Room Grant");

        const listGrants = vi.fn(async () => [grantKnown, grantUnknown]);
        const revokeGrant = vi.fn(async (id: string) => ({
            ...(id === "g-known" ? grantKnown : grantUnknown),
            state: "revoked" as const,
            revoke_reason: "owner" as const,
            revoked_at: "2026-12-13T01:00:00.000Z",
        }));
        const removeOwnAgent = vi.fn(async () => {
            throw new Error("best effort failure should not break modal");
        });

        render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: ownUser,
                    client,
                    agentActions: {
                        ownPrincipal: {
                            principalId: "p1",
                            agentUserId: agentId,
                        },
                        listGrants,
                        revokeGrant,
                        removeOwnAgent,
                    },
                }}
                initialRoomId={knownRoomId}
            />,
        );

        await user.click(screen.getByRole("button", { name: "Chat options" }));
        await user.click(await screen.findByText("Agent grants"));
        expect(await screen.findByText("Room One Grant")).toBeInTheDocument();
        expect(screen.getByText("Unknown Room Grant")).toBeInTheDocument();

        // 1) Revoke grant for unknown room -> does NOT call removeOwnAgent
        const revokeBtns = screen.getAllByRole("button", { name: "Revoke" });
        await user.click(revokeBtns[1]!);
        await user.click(screen.getAllByRole("button", { name: "Revoke" }).at(-1)!);
        await waitFor(() => expect(revokeGrant).toHaveBeenCalledWith("g-unknown"));
        expect(removeOwnAgent).not.toHaveBeenCalled();

        // 2) Revoke grant for known room -> calls removeOwnAgent best-effort with grantId: null
        await user.click(screen.getByRole("button", { name: "Revoke" }));
        await user.click(screen.getAllByRole("button", { name: "Revoke" }).at(-1)!);
        await waitFor(() =>
            expect(removeOwnAgent).toHaveBeenCalledWith({
                roomId: knownRoomId,
                agentUserId: agentId,
                grantId: null,
                existingAgents: [agentId],
                isDirect: false,
            }),
        );
        // Best-effort rejection did not surface any alert inside AgentGrantsModal
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("hides invites from blocked users/servers, manages Blocked users & servers modal, and shows plain-text Muted state in RoomList", async () => {
        const user = userEvent.setup();
        window.localStorage.clear();
        const ownUser = "@alice:home.example";
        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!joined:home.example",
                name: "Team Room",
                directWith: null,
            }),
            makeRoom({
                roomId: "!inv-blocked:evil.example",
                membership: "invite",
                directWith: null,
                invite: {
                    inviter: "@spammer:evil.example",
                    inviterDisplayName: "Blocked Inviter",
                    isDirect: true,
                },
            }),
            makeRoom({
                roomId: "!inv-ok:partner.example",
                membership: "invite",
                directWith: null,
                invite: {
                    inviter: "@friend:partner.example",
                    inviterDisplayName: "Allowed Inviter",
                    isDirect: true,
                },
            }),
        ]);
        client.setTimeline("!joined:home.example", []);

        let blocks = [
            {
                id: "blk-evil",
                blockKind: "server" as const,
                target: "evil.example",
                createdAt: "2026-12-13T00:00:00.000Z",
            },
        ];
        const deleteBlock = vi.fn(async (id: string) => {
            blocks = blocks.filter((b) => b.id !== id);
        });

        const { rerender } = render(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: ownUser,
                    client,
                    safetyActions: {
                        blocks,
                        submitReport: vi.fn(),
                        createBlock: vi.fn(),
                        deleteBlock,
                    },
                }}
                initialRoomId="!joined:home.example"
            />,
        );

        // Blocked invite is hidden immediately; allowed invite stays visible
        expect(screen.queryByText("Blocked Inviter")).toBeNull();
        expect(screen.getByText("Allowed Inviter")).toBeInTheDocument();

        // Mute room -> plain-text Muted label appears in RoomList
        await user.click(screen.getByRole("button", { name: "Mute room" }));
        expect(screen.getByText(/· Muted$/)).toBeInTheDocument();

        // Open Blocked users & servers modal and unblock
        await user.click(screen.getByRole("button", { name: "Chat options" }));
        await user.click(await screen.findByText("Blocked users & servers"));
        expect(await screen.findByText("evil.example")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Unblock" }));
        await waitFor(() => expect(deleteBlock).toHaveBeenCalledWith("blk-evil"));

        rerender(
            <ChatShellWithTestSidebar
                session={{
                    status: "ready",
                    ownUserId: ownUser,
                    client,
                    safetyActions: {
                        blocks,
                        submitReport: vi.fn(),
                        createBlock: vi.fn(),
                        deleteBlock,
                    },
                }}
                initialRoomId="!joined:home.example"
            />,
        );
        expect(screen.getByText("Blocked Inviter")).toBeInTheDocument();
    });

    it("opens New Chat prefilled from a QR add link", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        const roomActions: ChatRoomActions = {
            lookupProfile: vi.fn(),
            createDirectRoom: vi.fn().mockResolvedValue({
                ok: true as const,
                roomId: "!newdm:home.example",
                directUpdated: true,
            }),
            createGroupRoom: vi.fn(),
            inviteMember: vi.fn(),
            acceptInvite: vi.fn(),
            declineInvite: vi.fn(),
            leaveRoom: vi.fn(),
        };
        window.history.replaceState(
            null,
            "",
            "/chat?add=%40pfriend123%3Ahome.example",
        );
        try {
            render(
                <ChatShellWithTestSidebar
                    session={{
                        status: "ready",
                        ownUserId: "@alice:home.example",
                        client,
                        roomActions,
                    }}
                />,
            );
            expect(
                await screen.findByText("@pfriend123:home.example"),
            ).toBeInTheDocument();
            await user.click(screen.getByRole("button", { name: "Start chat" }));
            await waitFor(() =>
                expect(roomActions.createDirectRoom).toHaveBeenCalledWith(
                    "@pfriend123:home.example",
                ),
            );
        } finally {
            window.history.replaceState(null, "", "/");
        }
    });

    it("keeps a sidebar New chat request alive across a chat shell remount", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        const roomActions: ChatRoomActions = {
            lookupProfile: vi.fn(),
            createDirectRoom: vi.fn(),
            createGroupRoom: vi.fn(),
            inviteMember: vi.fn(),
            acceptInvite: vi.fn(),
            declineInvite: vi.fn(),
            leaveRoom: vi.fn(),
        };
        function SidebarNewChat() {
            const sidebar = useChatSidebarContext();
            return (
                <button
                    type="button"
                    onClick={() => sidebar?.onNewChat?.()}
                >
                    Sidebar New chat
                </button>
            );
        }
        function Harness() {
            const [gen, setGen] = useState(0);
            return (
                <>
                    <ChatShell
                        key={gen}
                        session={{
                            status: "ready",
                            ownUserId: "@alice:home.example",
                            client,
                            roomActions,
                        }}
                    />
                    <button type="button" onClick={() => setGen((n) => n + 1)}>
                        Remount shell
                    </button>
                    <SidebarNewChat />
                </>
            );
        }

        render(
            <ChatSidebarProvider>
                <Harness />
            </ChatSidebarProvider>,
        );
        expect(screen.queryByRole("dialog")).toBeNull();
        await user.click(
            screen.getByRole("button", { name: "Sidebar New chat" }),
        );
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Remount shell" }));
        expect(screen.getByRole("dialog")).toBeInTheDocument();
    });
});

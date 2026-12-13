import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { RoomList } from "./RoomList";
import { DEFAULT_SYNC_STATUS, makeRoom } from "./__tests__/fakeChatClient";

describe("RoomList", () => {
    it("renders loading skeletons matching the list layout", () => {
        render(
            <RoomList
                rooms={[]}
                membersByRoom={() => []}
                selectedRoomId={null}
                status={DEFAULT_SYNC_STATUS}
                loading
                onSelectRoom={vi.fn()}
            />,
        );

        expect(
            screen.getByRole("status", { name: "Loading conversations" }),
        ).toBeInTheDocument();
    });

    it("renders empty state when there are no rooms or invites", () => {
        render(
            <RoomList
                rooms={[]}
                membersByRoom={() => []}
                selectedRoomId={null}
                status={DEFAULT_SYNC_STATUS}
                onSelectRoom={vi.fn()}
            />,
        );

        expect(screen.getByText("No conversations yet")).toBeInTheDocument();
    });

    it("keeps DMs unnamed, shows full long user ids with wrapping, and displays plain unread counts", async () => {
        const user = userEvent.setup();
        const longId =
            "@very.long.account.identifier.person@federated-partner-organization.example.org".replace(
                "@f",
                ":f",
            );
        const onSelectRoom = vi.fn();
        const rooms = [
            makeRoom({
                roomId: "!dm:home.example",
                name: "Should Never Be Shown For DM",
                directWith: longId,
                unread: {
                    serverHint: 5,
                    serverHighlightHint: 0,
                    local: 3,
                },
            }),
            makeRoom({
                roomId: "!group:home.example",
                name: "Litigation Team",
                directWith: null,
                joinedCount: 4,
                unread: {
                    serverHint: 2,
                    serverHighlightHint: 0,
                    local: 0,
                },
            }),
        ];

        render(
            <RoomList
                rooms={rooms}
                membersByRoom={() => []}
                selectedRoomId="!dm:home.example"
                status={{
                    ...DEFAULT_SYNC_STATUS,
                    roomsNotShown: 2,
                    invitesNotShown: 1,
                }}
                onSelectRoom={onSelectRoom}
            />,
        );

        expect(screen.queryByText("Should Never Be Shown For DM")).toBeNull();
        const idMatches = screen.getAllByText(longId);
        expect(idMatches.length).toBeGreaterThan(0);
        for (const el of idMatches) {
            expect(el.className).toContain("[overflow-wrap:anywhere]");
        }

        const unread = screen.getByLabelText("3 unread messages");
        expect(unread).toHaveTextContent("3 unread");
        expect(screen.getByText("New activity")).toBeInTheDocument();
        expect(screen.getByText("Litigation Team")).toBeInTheDocument();
        expect(screen.getByText("2 more rooms are not shown.")).toBeInTheDocument();
        expect(screen.getByText("1 more invites are not shown.")).toBeInTheDocument();

        await user.click(screen.getByRole("button", { name: /Litigation Team/i }));
        expect(onSelectRoom).toHaveBeenCalledWith("!group:home.example");
    });

    it("renders invites with inviter identity only and triggers Accept/Decline", async () => {
        const user = userEvent.setup();
        const onAccept = vi.fn();
        const onDecline = vi.fn();
        const inviterId = "@counsel.partner:federation.example.com";

        render(
            <RoomList
                rooms={[
                    makeRoom({
                        roomId: "!invite:federation.example.com",
                        membership: "invite",
                        name: "Secret Room Name Should Stay Hidden",
                        topic: "Hidden invite topic",
                        directWith: null,
                        invite: {
                            inviter: inviterId,
                            inviterDisplayName: "Jordan Counsel",
                            isDirect: true,
                        },
                    }),
                ]}
                membersByRoom={() => []}
                selectedRoomId={null}
                status={DEFAULT_SYNC_STATUS}
                onSelectRoom={vi.fn()}
                onAcceptInvite={onAccept}
                onDeclineInvite={onDecline}
            />,
        );

        expect(screen.queryByText("Secret Room Name Should Stay Hidden")).toBeNull();
        expect(screen.queryByText("Hidden invite topic")).toBeNull();

        const idEl = screen.getByText(inviterId);
        expect(idEl).toHaveClass("[overflow-wrap:anywhere]");
        expect(screen.getByText("Jordan Counsel")).toBeInTheDocument();
        expect(screen.getByText("Server: federation.example.com")).toBeInTheDocument();
        expect(screen.getByText("Direct message invite")).toBeInTheDocument();
        expect(screen.queryByRole("img")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Accept" }));
        expect(onAccept).toHaveBeenCalledWith("!invite:federation.example.com");

        await user.click(screen.getByRole("button", { name: "Decline" }));
        expect(onDecline).toHaveBeenCalledWith("!invite:federation.example.com");
    });

    it("shows invite busy and error states cleanly without auto-joining", () => {
        render(
            <RoomList
                rooms={[
                    makeRoom({
                        roomId: "!invite:federation.example.com",
                        membership: "invite",
                        directWith: null,
                        invite: {
                            inviter: "@counsel:federation.example.com",
                            inviterDisplayName: "Jordan Counsel",
                            isDirect: false,
                        },
                    }),
                ]}
                membersByRoom={() => []}
                selectedRoomId={null}
                status={DEFAULT_SYNC_STATUS}
                onSelectRoom={vi.fn()}
                onAcceptInvite={vi.fn()}
                onDeclineInvite={vi.fn()}
                inviteBusy={{ "!invite:federation.example.com": "accept" }}
                inviteErrors={{
                    "!invite:federation.example.com":
                        "That person's server can't be reached from here. It may not be connected to this one.",
                }}
            />,
        );

        expect(screen.getByRole("button", { name: "Accept" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "That person's server can't be reached from here. It may not be connected to this one.",
        );
    });

    it("filters rooms and invites by search query", async () => {
        const user = userEvent.setup();
        render(
            <RoomList
                rooms={[
                    makeRoom({
                        roomId: "!r1:home",
                        name: "Alpha Group",
                        directWith: null,
                    }),
                    makeRoom({
                        roomId: "!r2:home",
                        name: "Beta Group",
                        directWith: null,
                    }),
                ]}
                membersByRoom={() => []}
                selectedRoomId={null}
                status={DEFAULT_SYNC_STATUS}
                onSelectRoom={vi.fn()}
            />,
        );

        await user.type(
            screen.getByRole("searchbox", { name: "Filter conversations" }),
            "Beta",
        );

        expect(screen.queryByText("Alpha Group")).toBeNull();
        expect(screen.getByText("Beta Group")).toBeInTheDocument();
    });
});

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ChatShell } from "./ChatShell";
import { FakeChatWorkspaceClient, makeRoom } from "./__tests__/fakeChatClient";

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
            <ChatShell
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
            <ChatShell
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
            <ChatShell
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
});

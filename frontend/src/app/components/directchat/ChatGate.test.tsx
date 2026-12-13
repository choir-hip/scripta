import { render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ChatGate } from "./ChatGate";
import { useStubChatGate } from "./useStubChatGate";
import { FakeChatWorkspaceClient, makeRoom } from "./__tests__/fakeChatClient";
import type { GateErrorCode, GateLockReason } from "./types";

describe("ChatGate", () => {
    it("renders loading states with status semantics", () => {
        const { rerender } = render(<ChatGate gate={{ status: "loading" }} />);
        expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();

        rerender(
            <ChatGate
                gate={{ status: "loading", message: "Opening chat store…" }}
            />,
        );
        expect(
            screen.getByRole("status", { name: "Opening chat store…" }),
        ).toBeInTheDocument();
        expect(screen.getByText("Opening chat store…")).toBeInTheDocument();
    });

    it("renders unsupported-browser state", () => {
        render(
            <ChatGate
                gate={{
                    status: "unsupported-browser",
                    reason: "Web Locks unavailable.",
                }}
            />,
        );
        expect(
            screen.getByText("This browser can't run encrypted chat"),
        ).toBeInTheDocument();
        expect(screen.getByText("Web Locks unavailable.")).toBeInTheDocument();
    });

    it("renders open-elsewhere state with Use here button", async () => {
        const user = userEvent.setup();
        const onTakeOver = vi.fn();
        render(
            <ChatGate
                gate={{
                    status: "open-elsewhere",
                    onTakeOver,
                }}
            />,
        );

        expect(
            screen.getByText("Chat is open in another tab"),
        ).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Use here" }));
        expect(onTakeOver).toHaveBeenCalledTimes(1);
    });

    it.each<[GateLockReason, string]>([
        ["session-expired", "Session expired"],
        ["setting-up", "Setting up chat on this account…"],
        ["bootstrap-failed", "This device isn't set up yet"],
        ["verify-this-device", "Approve this browser from another device of yours"],
        ["no-other-device", "No other approved device available"],
        ["waiting-for-secrets", "Finishing set-up…"],
        ["other-user-store", "Another account's chat data is on this browser"],
    ])("renders locked reason %s without offering identity reset", (reason, expectedTitle) => {
        const onRetry = vi.fn();
        const onShowDevices = vi.fn();
        const onStartVerification = vi.fn();
        render(
            <ChatGate
                gate={{
                    status: "locked",
                    reason,
                    onRetry,
                    onShowDevices,
                    onStartVerification,
                }}
            />,
        );

        expect(screen.getByText(expectedTitle)).toBeInTheDocument();
        expect(document.body.textContent).not.toMatch(/reset.*identity|identity.*reset/i);
        expect(screen.queryByRole("button", { name: /reset/i })).toBeNull();
    });

    it("shows plain non-recovery wording, Show my devices, and /contact link on no-other-device lock screen without reset or QR", async () => {
        const user = userEvent.setup();
        const onShowDevices = vi.fn();
        render(
            <ChatGate
                gate={{
                    status: "locked",
                    reason: "no-other-device",
                    onShowDevices,
                }}
            />,
        );
        expect(
            screen.getByText(
                "To use chat here, approve this browser from another device where your chat is open. If you no longer have any such device, your chat can't be recovered on this account. Your past messages can't be recovered either.",
            ),
        ).toBeInTheDocument();
        expect(
            screen.getByText("Contact your administrator if you need a new account."),
        ).toBeInTheDocument();
        const contactLink = screen.getByRole("link", {
            name: "Contact your administrator",
        });
        expect(contactLink).toHaveAttribute("href", "/contact");
        await user.click(
            screen.getByRole("button", { name: "Show my devices" }),
        );
        expect(onShowDevices).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole("button", { name: /reset/i })).toBeNull();
        expect(document.body.textContent).not.toMatch(/qr/i);
    });

    it("supports incoming/outgoing verification controls on verify-this-device lock screen", async () => {
        const user = userEvent.setup();
        const onStartVerification = vi.fn();
        const onAcceptIncomingVerification = vi.fn();
        const onOpenVerification = vi.fn();

        const { rerender } = render(
            <ChatGate
                gate={{
                    status: "locked",
                    reason: "verify-this-device",
                    onStartVerification,
                    onAcceptIncomingVerification,
                    verificationWaiting: true,
                }}
            />,
        );

        expect(
            screen.getByRole("link", { name: "Contact your administrator" }),
        ).toHaveAttribute("href", "/contact");
        await user.click(
            screen.getByRole("button", { name: "Accept incoming verification" }),
        );
        expect(onAcceptIncomingVerification).toHaveBeenCalledTimes(1);

        await user.click(
            screen.getByRole("button", { name: "Restart verification" }),
        );
        expect(onStartVerification).toHaveBeenCalledTimes(1);

        rerender(
            <ChatGate
                gate={{
                    status: "locked",
                    reason: "verify-this-device",
                    onOpenVerification,
                }}
            />,
        );
        await user.click(
            screen.getByRole("button", { name: "Compare verification emoji" }),
        );
        expect(onOpenVerification).toHaveBeenCalledTimes(1);
    });

    it.each<[GateErrorCode, string]>([
        ["wrong-passphrase", "Chat couldn't be opened on this browser"],
        ["store-incomplete", "Chat was reset on this browser"],
        ["store-unavailable", "Chat storage isn't available right now"],
        ["store-deleted", "This browser's chat data was cleared"],
        ["bridge-unavailable", "Chat isn't available right now"],
        ["sync-stopped", "Chat isn't available right now"],
        ["unknown", "Chat isn't available right now"],
    ])("renders error state %s and invokes retry", async (code, expectedTitle) => {
        const user = userEvent.setup();
        const onRetry = vi.fn();
        render(
            <ChatGate
                gate={{
                    status: "error",
                    code,
                    onRetry,
                }}
            />,
        );

        expect(screen.getByText(expectedTitle)).toBeInTheDocument();
        await user.click(screen.getByRole("button"));
        expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it("renders the chat shell when gate is ready and clears drafts across account switches", async () => {
        const user = userEvent.setup();
        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!dm:home.example",
                directWith: "@bob:other.example",
            }),
        ]);
        client.setTimeline("!dm:home.example", []);

        const { rerender } = render(
            <ChatGate
                gate={{
                    status: "ready",
                    ownUserId: "@alice:home.example",
                    client,
                }}
                initialRoomId="!dm:home.example"
            />,
        );

        expect(screen.getAllByText("@bob:other.example").length).toBeGreaterThan(0);
        const textbox = screen.getByRole("textbox", { name: "Message" });
        await user.type(textbox, "Alice secret draft");
        expect(textbox).toHaveValue("Alice secret draft");

        rerender(
            <ChatGate
                gate={{
                    status: "ready",
                    ownUserId: "@carol:home.example",
                    client,
                }}
                initialRoomId="!dm:home.example"
            />,
        );

        expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("");
    });

    it("stub gate transitions from loading to unsupported-browser when Web Locks are absent", async () => {
        const originalLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
        // Simulate browser without navigator.locks.
        Object.defineProperty(navigator, "locks", {
            configurable: true,
            value: undefined,
        });
        // `in navigator` check requires deleting property when configurable.
        // @ts-expect-error test override
        delete navigator.locks;

        try {
            const { result } = renderHook(() =>
                useStubChatGate({
                    enabled: true,
                    server_name: "home.example",
                    homeserver_base_url: "https://matrix.home.example",
                    user_id: "@alice:home.example",
                    state: "active",
                }),
            );
            await waitFor(() =>
                expect(result.current.status).toBe("unsupported-browser"),
            );
        } finally {
            if (originalLocks) {
                Object.defineProperty(navigator, "locks", originalLocks);
            }
        }
    });
});

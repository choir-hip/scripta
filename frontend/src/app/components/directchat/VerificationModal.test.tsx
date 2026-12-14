import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
    IDLE_VERIFICATION_VIEW,
    type VerificationView,
} from "@/app/lib/chat/trustActions";
import { VerificationModal } from "./VerificationModal";

const SEVEN_EMOJI = [
    { symbol: "🐶", description: "Dog" },
    { symbol: "🐱", description: "Cat" },
    { symbol: "🐭", description: "Mouse" },
    { symbol: "🦊", description: "Fox" },
    { symbol: "🐻", description: "Bear" },
    { symbol: "🐼", description: "Panda" },
    { symbol: "🦁", description: "Lion" },
] as const;

function makeView(overrides: Partial<VerificationView> = {}): VerificationView {
    return {
        ...IDLE_VERIFICATION_VIEW,
        flowId: "flow-123",
        otherUserId: "@bob:partner-homeserver.example.org",
        otherDeviceId: "BOBDEV1",
        ownDevice: false,
        weStarted: true,
        ...overrides,
    };
}

describe("VerificationModal", () => {
    it("renders idle and requested phases without QR controls", async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();
        const onCancel = vi.fn();

        const { rerender } = render(
            <VerificationModal
                open
                onClose={onClose}
                view={IDLE_VERIFICATION_VIEW}
            />,
        );
        expect(
            screen.getByText("No verification is in progress right now."),
        ).toBeInTheDocument();
        const closeButtons = screen.getAllByRole("button", { name: "Close" });
        await user.click(closeButtons[closeButtons.length - 1]);
        expect(onClose).toHaveBeenCalledTimes(1);

        rerender(
            <VerificationModal
                open
                onClose={onClose}
                view={makeView({
                    phase: "requested",
                    otherUserId:
                        "@very.long.federated.user.name:partner-homeserver.example.org",
                })}
                otherDisplayName="Bob Partner"
                onCancel={onCancel}
            />,
        );
        expect(screen.getByText("Bob Partner")).toBeInTheDocument();
        expect(
            screen.getByText(
                "@very.long.federated.user.name:partner-homeserver.example.org",
            ),
        ).toBeInTheDocument();
        expect(
            screen.getByText("Waiting for the other device to accept…"),
        ).toBeInTheDocument();
        expect(document.body.textContent).not.toMatch(/qr/i);

        await user.click(
            screen.getByRole("button", { name: "Cancel verification" }),
        );
        expect(onCancel).toHaveBeenCalledWith("flow-123");
    });

    it("renders incoming request and ready states (start vs incoming SAS)", async () => {
        const user = userEvent.setup();
        const onAcceptRequest = vi.fn();
        const onDeclineRequest = vi.fn();
        const onStartComparison = vi.fn();
        const onAcceptComparison = vi.fn();

        const { rerender } = render(
            <VerificationModal
                open
                onClose={vi.fn()}
                view={makeView({
                    phase: "incoming",
                    ownDevice: true,
                    weStarted: false,
                    otherUserId: "@alice:home.example",
                })}
                onAcceptRequest={onAcceptRequest}
                onDeclineRequest={onDeclineRequest}
            />,
        );
        expect(screen.getByText("Verify device")).toBeInTheDocument();
        expect(
            screen.getByText(
                /Another browser or device on your account is asking to be verified\./,
            ),
        ).toBeInTheDocument();

        await user.click(screen.getByRole("button", { name: "Decline" }));
        expect(onDeclineRequest).toHaveBeenCalledWith("flow-123");
        await user.click(screen.getByRole("button", { name: "Accept" }));
        expect(onAcceptRequest).toHaveBeenCalledWith("flow-123");

        rerender(
            <VerificationModal
                open
                onClose={vi.fn()}
                view={makeView({ phase: "ready", weStarted: false })}
                onStartComparison={onStartComparison}
                onCancel={vi.fn()}
            />,
        );
        expect(
            screen.getByText(
                "Waiting for the other device to start the emoji comparison…",
            ),
        ).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Compare emoji" })).toBeNull();

        rerender(
            <VerificationModal
                open
                onClose={vi.fn()}
                view={makeView({ phase: "ready" })}
                onStartComparison={onStartComparison}
            />,
        );
        await user.click(screen.getByRole("button", { name: "Compare emoji" }));
        expect(onStartComparison).toHaveBeenCalledWith("flow-123");

        rerender(
            <VerificationModal
                open
                onClose={vi.fn()}
                view={makeView({
                    phase: "ready",
                    sasPending: true,
                    sasIncoming: true,
                })}
                onAcceptComparison={onAcceptComparison}
            />,
        );
        await user.click(screen.getByRole("button", { name: "Show emoji" }));
        expect(onAcceptComparison).toHaveBeenCalledWith("flow-123");

        rerender(
            <VerificationModal
                open
                onClose={vi.fn()}
                view={makeView({
                    phase: "ready",
                    sasPending: true,
                    sasIncoming: false,
                })}
            />,
        );
        expect(
            screen.getByText("Preparing emoji comparison…"),
        ).toBeInTheDocument();
    });

    it("renders all seven emoji with names, handles match and mismatch, and shows restart hint", async () => {
        const user = userEvent.setup();
        const onConfirmMatch = vi.fn();
        const onRejectMismatch = vi.fn();

        const { rerender } = render(
            <VerificationModal
                open
                onClose={vi.fn()}
                view={makeView({
                    phase: "showing-emojis",
                    emoji: SEVEN_EMOJI,
                })}
                verificationMayNeedRestart
                error="Could not reach the server. Try again."
                onConfirmMatch={onConfirmMatch}
                onRejectMismatch={onRejectMismatch}
            />,
        );

        const restartBanner = screen.getByRole("status");
        expect(restartBanner).toHaveTextContent(
            "If a verification was in progress, start it again.",
        );
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Could not reach the server. Try again.",
        );

        for (const item of SEVEN_EMOJI) {
            expect(screen.getByText(item.symbol)).toBeInTheDocument();
            expect(screen.getByText(item.description)).toBeInTheDocument();
        }

        // Non-submit buttons and accessible list
        const matchBtn = screen.getByRole("button", { name: "They match" });
        const mismatchBtn = screen.getByRole("button", {
            name: "They don't match",
        });
        expect(matchBtn).toHaveAttribute("type", "button");
        expect(mismatchBtn).toHaveAttribute("type", "button");

        await user.click(mismatchBtn);
        expect(onRejectMismatch).toHaveBeenCalledWith("flow-123");
        await user.click(matchBtn);
        expect(onConfirmMatch).toHaveBeenCalledWith("flow-123");

        rerender(
            <VerificationModal
                open
                onClose={vi.fn()}
                view={makeView({
                    phase: "waiting-confirm",
                    emoji: SEVEN_EMOJI,
                })}
            />,
        );
        expect(
            screen.getByText("Waiting for the other device to confirm…"),
        ).toBeInTheDocument();
    });

    it("renders done and cancelled states cleanly", async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();
        const onRestart = vi.fn();

        const { rerender } = render(
            <VerificationModal
                open
                onClose={onClose}
                view={makeView({ phase: "done", ownDevice: false })}
            />,
        );
        expect(screen.getByText("Verification complete")).toBeInTheDocument();
        expect(
            screen.getByText(
                /Earlier messages keep their original status\./,
            ),
        ).toBeInTheDocument();

        rerender(
            <VerificationModal
                open
                onClose={onClose}
                view={makeView({
                    phase: "cancelled",
                    cancelReason: "m.mismatched_sas",
                    cancelMessage: "The emoji did not match.",
                })}
                onRestart={onRestart}
            />,
        );
        expect(screen.getByText("Verification cancelled")).toBeInTheDocument();
        expect(
            screen.getByText("The emoji did not match."),
        ).toBeInTheDocument();

        await user.click(screen.getByRole("button", { name: "Start again" }));
        expect(onRestart).toHaveBeenCalledTimes(1);
    });

    it("prevents rapid double-clicks on Confirm/Mismatch and handles rejected promises with redacted alert", async () => {
        let resolveConfirm!: () => void;
        const onConfirmMatch = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    resolveConfirm = resolve;
                }),
        );
        let rejectMismatch!: (err: Error) => void;
        const onRejectMismatch = vi.fn(
            () =>
                new Promise<void>((_, reject) => {
                    rejectMismatch = reject;
                }),
        );

        const { rerender } = render(
            <VerificationModal
                open
                onClose={vi.fn()}
                view={makeView({
                    phase: "showing-emojis",
                    emoji: SEVEN_EMOJI,
                })}
                onConfirmMatch={onConfirmMatch}
                onRejectMismatch={onRejectMismatch}
            />,
        );

        const matchBtn = screen.getByRole("button", { name: "They match" });
        // Same-tick rapid double-click before React commits busy state fires only once
        fireEvent.click(matchBtn);
        fireEvent.click(matchBtn);
        expect(onConfirmMatch).toHaveBeenCalledTimes(1);

        resolveConfirm();
        await waitFor(() => expect(matchBtn).not.toBeDisabled());

        // Rapid double-click on Mismatch fires only once and handles rejection with redacted alert
        const mismatchBtn = screen.getByRole("button", { name: "They don't match" });
        fireEvent.click(mismatchBtn);
        fireEvent.click(mismatchBtn);
        expect(onRejectMismatch).toHaveBeenCalledTimes(1);

        rejectMismatch(new Error("SECRET_INTERNAL_STACK"));
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Couldn't complete that verification step. Try again.");
        expect(alert.textContent).not.toContain("SECRET_INTERNAL_STACK");

        // Closing resets local busy/error state cleanly
        rerender(
            <VerificationModal
                open={false}
                onClose={vi.fn()}
                view={makeView({
                    phase: "showing-emojis",
                    emoji: SEVEN_EMOJI,
                })}
                onConfirmMatch={onConfirmMatch}
                onRejectMismatch={onRejectMismatch}
            />,
        );
        rerender(
            <VerificationModal
                open
                onClose={vi.fn()}
                view={makeView({
                    phase: "showing-emojis",
                    emoji: SEVEN_EMOJI,
                })}
                onConfirmMatch={onConfirmMatch}
                onRejectMismatch={onRejectMismatch}
            />,
        );
        expect(screen.queryByRole("alert")).toBeNull();
    });
});

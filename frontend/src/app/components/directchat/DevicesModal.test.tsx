import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ManagedDevice } from "@/app/lib/chat/trustActions";
import { DevicesModal } from "./DevicesModal";

const THIS_DEVICE: ManagedDevice = {
    deviceId: "BROWSER_THIS_1",
    displayName: "Web browser",
    lastSeenTs: 1_700_000_000_000,
    isThisDevice: true,
    verified: true,
    signedByOwner: true,
};

const OTHER_DEVICE: ManagedDevice = {
    deviceId: "OTHER_LAPTOP_99",
    displayName: "Work laptop",
    lastSeenTs: 1_699_000_000_000,
    isThisDevice: false,
    verified: false,
    signedByOwner: true,
};

describe("DevicesModal", () => {
    it("renders loading skeletons, empty state, and prekey attention notice", () => {
        const { rerender } = render(
            <DevicesModal
                open
                onClose={vi.fn()}
                loading
                thisDevice={null}
                otherDevices={[]}
            />,
        );
        expect(
            screen.getByRole("status", { name: "Loading this device" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("status", { name: "Loading devices" }),
        ).toBeInTheDocument();

        rerender(
            <DevicesModal
                open
                onClose={vi.fn()}
                thisDevice={THIS_DEVICE}
                otherDevices={[]}
                prekeyAttention
            />,
        );
        expect(
            screen.getByText("This device's encryption keys need attention."),
        ).toBeInTheDocument();
        expect(screen.getByText("No other devices")).toBeInTheDocument();
    });

    it("lists devices with plain trust labels, confirms single and global removal, and exposes help + licences", async () => {
        const user = userEvent.setup();
        const onRemoveDevice = vi.fn();
        const onRemoveAllDevices = vi.fn();
        const onVerifyDevice = vi.fn();
        const onRefresh = vi.fn();

        render(
            <DevicesModal
                open
                onClose={vi.fn()}
                thisDevice={THIS_DEVICE}
                otherDevices={[OTHER_DEVICE]}
                onRefresh={onRefresh}
                onRemoveDevice={onRemoveDevice}
                onRemoveAllDevices={onRemoveAllDevices}
                onVerifyDevice={onVerifyDevice}
            />,
        );

        expect(screen.getByText("BROWSER_THIS_1")).toBeInTheDocument();
        expect(screen.getByText("Verified")).toBeInTheDocument();
        expect(screen.getByText("Work laptop")).toBeInTheDocument();
        expect(screen.getByText("OTHER_LAPTOP_99")).toBeInTheDocument();
        expect(screen.getByText("Not verified")).toBeInTheDocument();

        // No identity reset, no QR login, no quantum wording
        expect(screen.queryByRole("button", { name: /reset/i })).toBeNull();
        expect(document.body.textContent).not.toMatch(/quantum|qr/i);

        // Threat model help & licence links
        expect(
            screen.getByText(
                /Browser storage cannot protect against someone who can read your browser profile on disk, malware on this computer, or script running on this site\./,
            ),
        ).toBeInTheDocument();
        expect(
            screen.getByText(/Safari deletes site storage after seven days/),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("link", { name: "Third-party notices" }),
        ).toHaveAttribute(
            "href",
            "/licences/chat-crypto/THIRD-PARTY-NOTICES.txt",
        );
        expect(
            screen.getByRole("link", { name: "Licence" }),
        ).toHaveAttribute("href", "/licences/chat-crypto/LICENSE.txt");
        expect(
            screen.getByRole("link", { name: "Notices" }),
        ).toHaveAttribute("href", "/licences/chat-crypto/NOTICE.txt");

        await user.click(screen.getByRole("button", { name: "Refresh" }));
        expect(onRefresh).toHaveBeenCalledTimes(1);

        await user.click(screen.getByRole("button", { name: "Verify" }));
        expect(onVerifyDevice).toHaveBeenCalledWith("OTHER_LAPTOP_99");

        // Remove single device behind ConfirmPopup
        await user.click(screen.getByRole("button", { name: "Remove" }));
        expect(screen.getByText("Remove this device?")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(onRemoveDevice).not.toHaveBeenCalled();

        await user.click(screen.getByRole("button", { name: "Remove" }));
        const confirmButtons = screen.getAllByRole("button", { name: "Remove" });
        await user.click(confirmButtons[confirmButtons.length - 1]);
        expect(onRemoveDevice).toHaveBeenCalledWith("OTHER_LAPTOP_99");

        // Sign out of chat everywhere behind ConfirmPopup
        await user.click(
            screen.getByRole("button", { name: "Sign out of chat everywhere" }),
        );
        expect(
            screen.getByText("Sign out of chat everywhere?"),
        ).toBeInTheDocument();
        await user.click(
            screen.getByRole("button", { name: "Sign out everywhere" }),
        );
        expect(onRemoveAllDevices).toHaveBeenCalledTimes(1);
    });

    it("shows fresh-sign-in prompt and cooling-off error cleanly", async () => {
        const user = userEvent.setup();
        const onSignInAgain = vi.fn();

        const { rerender } = render(
            <DevicesModal
                open
                onClose={vi.fn()}
                thisDevice={THIS_DEVICE}
                otherDevices={[OTHER_DEVICE]}
                error="Sign in again to continue."
                errorReason="needs-fresh-sign-in"
                onSignInAgain={onSignInAgain}
            />,
        );

        expect(screen.getByRole("alert")).toHaveTextContent(
            "Sign in again to continue",
        );
        await user.click(screen.getByRole("button", { name: "Sign in again" }));
        expect(onSignInAgain).toHaveBeenCalledTimes(1);

        rerender(
            <DevicesModal
                open
                onClose={vi.fn()}
                thisDevice={THIS_DEVICE}
                otherDevices={[OTHER_DEVICE]}
                error="You changed your sign-in details recently. Wait 24 hours before removing chat devices."
                errorReason="cooling-off"
            />,
        );
        expect(screen.getByRole("alert")).toHaveTextContent(
            "You changed your sign-in details recently. Wait 24 hours before removing chat devices.",
        );
    });
});

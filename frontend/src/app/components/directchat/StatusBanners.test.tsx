import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SYNC_STATUS } from "./__tests__/fakeChatClient";
import { StatusBanners } from "./StatusBanners";

describe("StatusBanners", () => {
    it("renders pinned vs previously verified identity-change banners with Details and Accept actions", async () => {
        const user = userEvent.setup();
        const onAccept = vi.fn();
        const onDetails = vi.fn();

        const { rerender } = render(
            <StatusBanners
                status={DEFAULT_SYNC_STATUS}
                identityChangedUsers={["@bob:home.example"]}
                onAcceptIdentityChange={onAccept}
                onShowIdentityDetails={onDetails}
            />,
        );

        expect(
            screen.getByText(/'s identity changed\. Messages in this room are paused until you accept the change\./),
        ).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Details" }));
        expect(onDetails).toHaveBeenCalledWith(["@bob:home.example"]);
        await user.click(screen.getByRole("button", { name: "Accept" }));
        expect(onAccept).toHaveBeenCalledWith(["@bob:home.example"]);

        rerender(
            <StatusBanners
                status={DEFAULT_SYNC_STATUS}
                identityChangedUsers={["@bob:home.example"]}
                identityChangedVerifiedUsers={["@bob:home.example"]}
                onAcceptIdentityChange={onAccept}
                onShowIdentityDetails={onDetails}
            />,
        );

        await user.click(
            screen.getByRole("button", { name: "Accept and verify again" }),
        );
        expect(onAccept).toHaveBeenLastCalledWith(["@bob:home.example"]);
    });
});

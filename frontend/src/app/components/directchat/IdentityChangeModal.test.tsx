import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { IdentityChangeModal } from "./IdentityChangeModal";

describe("IdentityChangeModal", () => {
    it("renders empty, loading, error, and missing-detail states", () => {
        const { rerender } = render(
            <IdentityChangeModal
                open
                onClose={vi.fn()}
                items={[]}
                onAccept={vi.fn()}
            />,
        );
        expect(
            screen.getByText("No pending security key changes right now."),
        ).toBeInTheDocument();

        rerender(
            <IdentityChangeModal
                open
                onClose={vi.fn()}
                items={[
                    {
                        userId: "@bob:home.example",
                        displayName: "Bob",
                        loading: true,
                        detail: null,
                    },
                ]}
                onAccept={vi.fn()}
            />,
        );
        const status = screen.getByRole("status", {
            name: "Loading security key details",
        });
        expect(status).toBeInTheDocument();
        expect(status.querySelectorAll(".bg-gray-200").length).toBe(4);

        rerender(
            <IdentityChangeModal
                open
                onClose={vi.fn()}
                items={[
                    {
                        userId: "@bob:home.example",
                        detail: null,
                        error: "Couldn't load security key details.",
                    },
                ]}
                onAccept={vi.fn()}
            />,
        );
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Couldn't load security key details.",
        );

        rerender(
            <IdentityChangeModal
                open
                onClose={vi.fn()}
                items={[{ userId: "@bob:home.example", detail: null }]}
                onAccept={vi.fn()}
            />,
        );
        expect(
            screen.getByText("No pending security key change for this person."),
        ).toBeInTheDocument();
    });

    it("renders pinned contact with old/new safety codes and plain Accept button", async () => {
        const user = userEvent.setup();
        const onAccept = vi.fn();
        const longUserId =
            "@very.long.colleague.identifier:external-partner-org.example.com";

        render(
            <IdentityChangeModal
                open
                onClose={vi.fn()}
                items={[
                    {
                        userId: longUserId,
                        displayName: "Pat Colleague",
                        detail: {
                            userId: longUserId,
                            was: "pinned",
                            requiresReverify: false,
                            newSafetyCode: "NEW1 NEW2 NEW3",
                            previousSafetyCode: null,
                            rawMasterKey: "NEW1NEW2NEW3",
                            rawPreviousMasterKey: null,
                        },
                    },
                ]}
                onAccept={onAccept}
            />,
        );

        expect(screen.getByText("Pat Colleague")).toBeInTheDocument();
        expect(screen.getByText(longUserId)).toHaveClass(
            "[overflow-wrap:anywhere]",
        );
        expect(screen.getByText("Previous safety code")).toBeInTheDocument();
        expect(
            screen.getByText("Not previously recorded on this browser"),
        ).toBeInTheDocument();
        expect(screen.getByText("New safety code")).toBeInTheDocument();
        expect(screen.getByText("NEW1 NEW2 NEW3")).toBeInTheDocument();

        expect(
            screen.queryByRole("button", { name: "Accept and verify again" }),
        ).toBeNull();
        const acceptBtn = screen.getByRole("button", { name: "Accept" });
        expect(acceptBtn).toHaveAttribute("type", "button");
        await user.click(acceptBtn);
        expect(onAccept).toHaveBeenCalledWith(longUserId);
    });

    it("renders previously verified contact with stronger wording and Accept and verify again", async () => {
        const user = userEvent.setup();
        const onAccept = vi.fn();
        const onAcceptAndVerifyAgain = vi.fn();

        render(
            <IdentityChangeModal
                open
                onClose={vi.fn()}
                items={[
                    {
                        userId: "@bob:home.example",
                        displayName: "Bob",
                        detail: {
                            userId: "@bob:home.example",
                            was: "verified",
                            requiresReverify: true,
                            newSafetyCode: "ABCD EFGH IJKL",
                            previousSafetyCode: "1111 2222 3333",
                            rawMasterKey: "ABCDEFGHIJKL",
                            rawPreviousMasterKey: "111122223333",
                        },
                    },
                ]}
                onAccept={onAccept}
                onAcceptAndVerifyAgain={onAcceptAndVerifyAgain}
            />,
        );

        expect(
            screen.getByText(/You previously verified this person\./),
        ).toBeInTheDocument();
        expect(
            screen.getByText(/withdraws your earlier verification/),
        ).toBeInTheDocument();
        expect(screen.getByText("1111 2222 3333")).toBeInTheDocument();
        expect(screen.getByText("ABCD EFGH IJKL")).toBeInTheDocument();

        await user.click(
            screen.getByRole("button", { name: "Accept and verify again" }),
        );
        expect(onAcceptAndVerifyAgain).toHaveBeenCalledWith("@bob:home.example");

        await user.click(screen.getByRole("button", { name: "Accept only" }));
        expect(onAccept).toHaveBeenCalledWith("@bob:home.example");
    });

    it("falls back to plain Accept label when requiresReverify is true without onAcceptAndVerifyAgain", async () => {
        const user = userEvent.setup();
        const onAccept = vi.fn();

        render(
            <IdentityChangeModal
                open
                onClose={vi.fn()}
                items={[
                    {
                        userId: "@bob:home.example",
                        displayName: "Bob",
                        detail: {
                            userId: "@bob:home.example",
                            was: "verified",
                            requiresReverify: true,
                            newSafetyCode: "ABCD EFGH IJKL",
                            previousSafetyCode: "1111 2222 3333",
                            rawMasterKey: "ABCDEFGHIJKL",
                            rawPreviousMasterKey: "111122223333",
                        },
                    },
                ]}
                onAccept={onAccept}
            />,
        );

        expect(
            screen.queryByRole("button", { name: "Accept and verify again" }),
        ).toBeNull();
        expect(screen.queryByRole("button", { name: "Accept only" })).toBeNull();
        await user.click(screen.getByRole("button", { name: "Accept" }));
        expect(onAccept).toHaveBeenCalledWith("@bob:home.example");
    });
});

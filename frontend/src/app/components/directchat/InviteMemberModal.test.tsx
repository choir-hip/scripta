import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { FEDERATION_UNREACHABLE_MESSAGE } from "@/app/lib/chat/roomActions";
import { InviteMemberModal } from "./InviteMemberModal";

const LONG_FEDERATED_ID =
    "@extremely.long.federated.counsel.member:external-counsel.example.org";

function makeProps(
    overrides: Partial<React.ComponentProps<typeof InviteMemberModal>> = {},
) {
    return {
        open: true,
        roomId: "!grp:home.example",
        roomTitle: "Working Group",
        ownUserId: "@alice:home.example",
        existingMemberIds: ["@pbob123:home.example"],
        onClose: vi.fn(),
        onInvited: vi.fn(),
        lookupProfile: vi.fn().mockResolvedValue({
            ok: true as const,
            userId: LONG_FEDERATED_ID,
            displayName: "Partner",
        }),
        inviteMember: vi.fn().mockResolvedValue({
            ok: true as const,
            roomId: "!grp:home.example",
        }),
        listOrganizations: vi
            .fn()
            .mockResolvedValue([{ id: "org-1", name: "Acme Legal" }]),
        resolveContacts: vi.fn().mockResolvedValue({
            contacts: [
                {
                    display_name: "Bob Existing",
                    user_id: "@pbob123:home.example",
                },
                {
                    display_name: "Carol Colleague",
                    user_id: "@pcarol456:home.example",
                },
            ],
            next_cursor: null,
        }),
        ...overrides,
    };
}

describe("InviteMemberModal", () => {
    it("marks existing room members as Already in room (plain text) and invites selected colleague", async () => {
        const user = userEvent.setup();
        const props = makeProps();
        render(<InviteMemberModal {...props} />);

        const bobButton = await screen.findByRole("button", {
            name: /Bob Existing/i,
        });
        expect(bobButton).toBeDisabled();
        expect(screen.getByText("Already in room")).toBeInTheDocument();

        const carolButton = screen.getByRole("button", {
            name: /Carol Colleague/i,
        });
        expect(carolButton).toBeEnabled();
        await user.click(carolButton);

        await user.click(screen.getByRole("button", { name: "Invite" }));
        await waitFor(() =>
            expect(props.inviteMember).toHaveBeenCalledWith(
                "!grp:home.example",
                "@pcarol456:home.example",
            ),
        );
        expect(props.onInvited).toHaveBeenCalledWith("@pcarol456:home.example");
        expect(props.onClose).toHaveBeenCalled();
    });

    it("blocks inviting an existing member by exact ID and displays §D.9 error when invite fails", async () => {
        const user = userEvent.setup();
        const props = makeProps({
            inviteMember: vi.fn().mockResolvedValue({
                ok: false as const,
                code: "federation-unreachable" as const,
                message: FEDERATION_UNREACHABLE_MESSAGE,
            }),
        });
        render(<InviteMemberModal {...props} />);

        const addressInput = await screen.findByPlaceholderText(
            "@name:their-server",
        );

        await user.type(addressInput, "@pbob123:home.example");
        await user.click(screen.getByRole("button", { name: "Look up" }));
        expect(screen.getByRole("alert")).toHaveTextContent(
            "That person is already in this room.",
        );

        await user.clear(addressInput);
        await user.type(addressInput, LONG_FEDERATED_ID);
        await user.click(screen.getByRole("button", { name: "Look up" }));

        const longId = await screen.findByText(LONG_FEDERATED_ID);
        expect(longId).toHaveClass("[overflow-wrap:anywhere]");

        await user.click(screen.getByRole("button", { name: "Invite" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            FEDERATION_UNREACHABLE_MESSAGE,
        );
        expect(props.onClose).not.toHaveBeenCalled();
    });

    it("handles unexpected invite rejection safely, sets aria-busy, and suppresses late callbacks if closed", async () => {
        const user = userEvent.setup();
        let resolveInvite!: (value: { ok: true; roomId: string }) => void;
        const inviteMember = vi
            .fn()
            .mockRejectedValueOnce(new Error("raw postgres leak"))
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveInvite = resolve;
                    }),
            );
        const props = makeProps({ inviteMember });
        const { rerender } = render(<InviteMemberModal {...props} />);

        const carolButton = await screen.findByRole("button", {
            name: /Carol Colleague/i,
        });
        await user.click(carolButton);
        await user.click(screen.getByRole("button", { name: "Invite" }));

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "Something went wrong. Please try again.",
        );
        expect(alert.textContent).not.toContain("raw postgres leak");

        await user.click(screen.getByRole("button", { name: "Invite" }));
        expect(
            screen.getByRole("button", { name: "Inviting…" }),
        ).toHaveAttribute("aria-busy", "true");

        rerender(<InviteMemberModal {...props} open={false} />);
        await act(async () => {
            resolveInvite({ ok: true, roomId: "!grp:home.example" });
        });
        expect(props.onInvited).not.toHaveBeenCalled();
        expect(props.onClose).not.toHaveBeenCalled();
    });
});

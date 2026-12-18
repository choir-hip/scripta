import { render, screen, waitFor } from "@testing-library/react";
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
        searchContacts: vi.fn().mockResolvedValue({
            contacts: [
                { handle: "bob", display_name: "Bob Existing", user_id: "@pbob123:home.example" },
                { handle: "carol", display_name: "Carol Colleague", user_id: "@pcarol456:home.example" },
            ],
        }),
        ...overrides,
    };
}

describe("InviteMemberModal local directory", () => {
    it("marks existing room members and invites a selected local account", async () => {
        const user = userEvent.setup();
        const props = makeProps();
        render(<InviteMemberModal {...props} />);

        await user.type(
            screen.getByRole("searchbox", { name: "Search people" }),
            "bob",
        );
        expect(
            await screen.findByRole("button", { name: /Bob Existing/i }),
        ).toBeDisabled();
        expect(screen.getByText("Already in room")).toBeInTheDocument();

        const carol = screen.getByRole("button", { name: /Carol Colleague/i });
        expect(carol).toBeEnabled();
        await user.click(carol);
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

    it("blocks exact-ID lookup for existing members and surfaces invite failures", async () => {
        const user = userEvent.setup();
        const props = makeProps({
            inviteMember: vi.fn().mockResolvedValue({
                ok: false as const,
                code: "federation-unreachable" as const,
                message: FEDERATION_UNREACHABLE_MESSAGE,
            }),
        });
        render(<InviteMemberModal {...props} />);
        const addressInput = screen.getByPlaceholderText("@name:their-server");
        await user.type(addressInput, "@pbob123:home.example");
        await user.click(screen.getByRole("button", { name: "Look up" }));
        expect(screen.getByRole("alert")).toHaveTextContent(
            "That person is already in this room.",
        );
        await user.clear(addressInput);
        await user.type(addressInput, LONG_FEDERATED_ID);
        await user.click(screen.getByRole("button", { name: "Look up" }));
        expect(
            await screen.findByText(LONG_FEDERATED_ID),
        ).toHaveClass("[overflow-wrap:anywhere]");
        await user.click(screen.getByRole("button", { name: "Invite" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            FEDERATION_UNREACHABLE_MESSAGE,
        );
        expect(props.onClose).not.toHaveBeenCalled();
    });
});

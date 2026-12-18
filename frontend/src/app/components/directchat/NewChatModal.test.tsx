import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
    EXACT_ID_HELPER_TEXT,
    FEDERATION_UNREACHABLE_MESSAGE,
    GROUP_NAME_VISIBILITY_NOTE,
} from "@/app/lib/chat/roomActions";
import { NewChatModal } from "./NewChatModal";

const FEDERATED_ID =
    "@very.long.external.counsel:partner-federation-homeserver.example.org";

function makeProps(
    overrides: Partial<React.ComponentProps<typeof NewChatModal>> = {},
) {
    return {
        open: true,
        ownUserId: "@alice:home.example",
        onClose: vi.fn(),
        onCreated: vi.fn(),
        lookupProfile: vi.fn().mockResolvedValue({
            ok: true as const,
            userId: FEDERATED_ID,
            displayName: "Jordan Partner",
        }),
        createDirectRoom: vi.fn().mockResolvedValue({
            ok: true as const,
            roomId: "!dm1:home.example",
            directUpdated: true,
        }),
        createGroupRoom: vi.fn().mockResolvedValue({
            ok: true as const,
            roomId: "!grp1:home.example",
            directUpdated: false,
        }),
        searchContacts: vi.fn().mockResolvedValue({
            contacts: [
                {
                    handle: "bob",
                    display_name: "Bob Associate",
                    user_id: "@pbob123:home.example",
                },
                {
                    handle: "carol",
                    display_name: "Carol Partner",
                    user_id: "@pcarol456:home.example",
                },
            ],
        }),
        ...overrides,
    };
}

describe("NewChatModal local directory", () => {
    it("searches by chat name/email, shows handle and MXID, and creates a direct message", async () => {
        const user = userEvent.setup();
        const props = makeProps();
        render(<NewChatModal {...props} />);

        expect(screen.getByPlaceholderText("@name:their-server")).toBeInTheDocument();
        expect(screen.getByText(EXACT_ID_HELPER_TEXT)).toBeInTheDocument();
        expect(screen.queryByText(/organisation/i)).toBeNull();

        await user.type(
            screen.getByRole("searchbox", { name: "Search people" }),
            "bob",
        );
        expect(
            await screen.findByRole("button", { name: /Bob Associate/i }),
        ).toBeInTheDocument();
        expect(screen.getByText("@bob")).toBeInTheDocument();
        expect(screen.getByText("@pbob123:home.example")).toBeInTheDocument();
        expect(props.searchContacts).toHaveBeenCalledWith(
            { query: "bob", limit: 20 },
            expect.any(AbortSignal),
        );

        await user.click(screen.getByRole("button", { name: /Bob Associate/i }));
        await user.click(screen.getByRole("button", { name: "Start chat" }));
        await waitFor(() =>
            expect(props.createDirectRoom).toHaveBeenCalledWith(
                "@pbob123:home.example",
            ),
        );
        expect(props.onCreated).toHaveBeenCalledWith("!dm1:home.example");
        expect(props.onClose).toHaveBeenCalled();
    });

    it("creates a multi-person group room with an optional name", async () => {
        const user = userEvent.setup();
        const props = makeProps();
        render(<NewChatModal {...props} />);

        await user.click(screen.getByRole("button", { name: "Group room" }));
        expect(screen.getByText(GROUP_NAME_VISIBILITY_NOTE)).toBeInTheDocument();
        await user.type(
            screen.getByPlaceholderText("Group name (optional)"),
            "Deal Review",
        );
        await user.type(
            screen.getByRole("searchbox", { name: "Search people" }),
            "a",
        );
        await user.type(
            screen.getByRole("searchbox", { name: "Search people" }),
            "l",
        );
        await user.click(
            await screen.findByRole("button", { name: /Bob Associate/i }),
        );
        await user.click(
            screen.getByRole("button", { name: /Carol Partner/i }),
        );
        await user.click(screen.getByRole("button", { name: "Create group" }));
        await waitFor(() =>
            expect(props.createGroupRoom).toHaveBeenCalledWith({
                inviteUserIds: ["@pbob123:home.example", "@pcarol456:home.example"],
                name: "Deal Review",
            }),
        );
    });

    it("still adds a federated person by exact address with the Add anyway fallback", async () => {
        const user = userEvent.setup();
        const props = makeProps({
            lookupProfile: vi.fn().mockResolvedValue({
                ok: false as const,
                code: "federation-unreachable" as const,
                message: FEDERATION_UNREACHABLE_MESSAGE,
            }),
        });
        render(<NewChatModal {...props} />);
        await user.type(
            screen.getByPlaceholderText("@name:their-server"),
            FEDERATED_ID,
        );
        await user.click(screen.getByRole("button", { name: "Look up" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            FEDERATION_UNREACHABLE_MESSAGE,
        );
        await user.click(screen.getByRole("button", { name: "Add anyway" }));
        await user.click(screen.getByRole("button", { name: "Start chat" }));
        await waitFor(() =>
            expect(props.createDirectRoom).toHaveBeenCalledWith(FEDERATED_ID),
        );
    });

    it("validates short queries and shows an empty result message", async () => {
        const user = userEvent.setup();
        const props = makeProps({
            searchContacts: vi.fn().mockResolvedValue({ contacts: [] }),
        });
        render(<NewChatModal {...props} />);
        const search = screen.getByRole("searchbox", { name: "Search people" });
        await user.type(search, "a");
        expect(screen.getByText("Type at least 2 characters to search.")).toBeInTheDocument();
        expect(props.searchContacts).not.toHaveBeenCalled();
        await user.type(search, "b");
        expect(await screen.findByText("No people found")).toBeInTheDocument();
    });

    it("prefills the direct recipient from a QR/add link while still requiring Start chat", async () => {
        const user = userEvent.setup();
        const props = makeProps({ initialUserId: "@pfriend123:home.example" });
        render(<NewChatModal {...props} />);
        expect(screen.getByText("@pfriend123:home.example")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Start chat" }));
        await waitFor(() =>
            expect(props.createDirectRoom).toHaveBeenCalledWith(
                "@pfriend123:home.example",
            ),
        );
    });
});

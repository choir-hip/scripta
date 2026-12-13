import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
    EXACT_ID_HELPER_TEXT,
    FEDERATION_UNREACHABLE_MESSAGE,
    GROUP_NAME_VISIBILITY_NOTE,
} from "@/app/lib/chat/roomActions";
import { NewChatModal } from "./NewChatModal";

const ORG_1 = { id: "org-1", name: "Acme Legal" };
const ORG_2 = { id: "org-2", name: "Partner Counsel" };
const LONG_FEDERATED_ID =
    "@very.long.external.counsel.identifier:partner-federation-homeserver.example.org";

function makeProps(overrides: Partial<React.ComponentProps<typeof NewChatModal>> = {}) {
    return {
        open: true,
        ownUserId: "@alice:home.example",
        onClose: vi.fn(),
        onCreated: vi.fn(),
        lookupProfile: vi.fn().mockResolvedValue({
            ok: true as const,
            userId: LONG_FEDERATED_ID,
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
        listOrganizations: vi.fn().mockResolvedValue([ORG_1]),
        resolveContacts: vi.fn().mockResolvedValue({
            contacts: [
                {
                    display_name: "Bob Associate",
                    user_id: "@pbob123:home.example",
                },
                {
                    display_name: "Carol Partner",
                    user_id: "@pcarol456:home.example",
                },
            ],
            next_cursor: null,
        }),
        ...overrides,
    };
}

describe("NewChatModal", () => {
    it("shows loading skeleton matching row layout while loading, then renders colleagues with wrapping IDs", async () => {
        let resolveOrgs!: (value: typeof ORG_1[]) => void;
        const listOrganizations = vi.fn(
            () =>
                new Promise<typeof ORG_1[]>((resolve) => {
                    resolveOrgs = resolve;
                }),
        );

        render(<NewChatModal {...makeProps({ listOrganizations })} />);

        expect(
            screen.getByRole("status", { name: "Loading colleagues" }),
        ).toBeInTheDocument();

        resolveOrgs([ORG_1]);

        const bobId = await screen.findByText("@pbob123:home.example");
        expect(bobId).toHaveClass("[overflow-wrap:anywhere]");
        expect(screen.getByText("Bob Associate")).toBeInTheDocument();
        expect(screen.getByText("Acme Legal")).toBeInTheDocument();
    });

    it("resolves colleagues one organisation at a time and supports search + pagination", async () => {
        const user = userEvent.setup();
        const resolveContacts = vi
            .fn()
            .mockResolvedValueOnce({
                contacts: [
                    { display_name: "Bob", user_id: "@pbob:home.example" },
                ],
                next_cursor: "cursor-1",
            })
            .mockResolvedValueOnce({
                contacts: [
                    { display_name: "Dan", user_id: "@pdan:home.example" },
                ],
                next_cursor: null,
            })
            .mockResolvedValueOnce({
                contacts: [
                    { display_name: "Erin", user_id: "@perin:home.example" },
                ],
                next_cursor: null,
            })
            .mockResolvedValueOnce({
                contacts: [],
                next_cursor: null,
            });

        render(
            <NewChatModal
                {...makeProps({
                    listOrganizations: vi.fn().mockResolvedValue([ORG_1, ORG_2]),
                    resolveContacts,
                })}
            />,
        );

        expect(await screen.findByText("Bob")).toBeInTheDocument();

        // Pagination via next_cursor
        await user.click(
            screen.getByRole("button", { name: "Show more colleagues" }),
        );
        expect(await screen.findByText("Dan")).toBeInTheDocument();
        expect(resolveContacts).toHaveBeenNthCalledWith(2, {
            org_id: "org-1",
            cursor: "cursor-1",
            limit: 50,
        });

        // Switch organisation (one organisation at a time)
        await user.click(screen.getByRole("button", { name: "Organisation" }));
        await user.click(screen.getByText("Partner Counsel"));
        expect(await screen.findByText("Erin")).toBeInTheDocument();
        expect(resolveContacts).toHaveBeenNthCalledWith(
            3,
            { org_id: "org-2", limit: 50 },
            expect.any(AbortSignal),
        );

        // Search query filters within that organisation and shows empty state when none match
        await user.type(
            screen.getByRole("searchbox", { name: "Search colleagues" }),
            "zzz",
        );
        expect(
            await screen.findByText("No matching colleagues"),
        ).toBeInTheDocument();
    });

    it("creates an unnamed DM in Direct message mode (H11) and omits room name field", async () => {
        const user = userEvent.setup();
        const props = makeProps();
        render(<NewChatModal {...props} />);

        // DM mode has no group name input and no server-visibility note
        expect(screen.queryByPlaceholderText("Group name (optional)")).toBeNull();
        expect(screen.queryByText(GROUP_NAME_VISIBILITY_NOTE)).toBeNull();

        const bobRow = await screen.findByRole("button", {
            name: /Bob Associate/i,
        });
        expect(bobRow).toHaveAttribute("type", "button");
        expect(bobRow).toHaveAttribute("aria-pressed", "false");

        await user.click(bobRow);
        expect(bobRow).toHaveAttribute("aria-pressed", "true");

        await user.click(screen.getByRole("button", { name: "Start chat" }));
        await waitFor(() =>
            expect(props.createDirectRoom).toHaveBeenCalledWith(
                "@pbob123:home.example",
            ),
        );
        expect(props.onCreated).toHaveBeenCalledWith("!dm1:home.example");
        expect(props.onClose).toHaveBeenCalled();
    });

    it("creates a group room with optional name, H11 note, and multi-select", async () => {
        const user = userEvent.setup();
        const props = makeProps();
        render(<NewChatModal {...props} />);

        const groupTab = screen.getByRole("button", { name: "Group room" });
        expect(groupTab).toHaveAttribute("type", "button");
        await user.click(groupTab);
        expect(groupTab).toHaveAttribute("aria-pressed", "true");

        expect(screen.getByText(GROUP_NAME_VISIBILITY_NOTE)).toBeInTheDocument();
        const nameInput = screen.getByPlaceholderText("Group name (optional)");
        await user.type(nameInput, "Deal Review");

        const bobRow = await screen.findByRole("button", {
            name: /Bob Associate/i,
        });
        const carolRow = screen.getByRole("button", {
            name: /Carol Partner/i,
        });
        await user.click(bobRow);
        await user.click(carolRow);

        await user.click(screen.getByRole("button", { name: "Create group" }));
        await waitFor(() =>
            expect(props.createGroupRoom).toHaveBeenCalledWith({
                inviteUserIds: ["@pbob123:home.example", "@pcarol456:home.example"],
                name: "Deal Review",
            }),
        );
        expect(props.onCreated).toHaveBeenCalledWith("!grp1:home.example");
    });

    it("handles exact-ID lookup with §D.9 prompt, refused-server wording, and long-ID wrapping", async () => {
        const user = userEvent.setup();
        const lookupProfile = vi
            .fn()
            .mockResolvedValueOnce({
                ok: false as const,
                code: "federation-unreachable" as const,
                message: FEDERATION_UNREACHABLE_MESSAGE,
            })
            .mockResolvedValueOnce({
                ok: true as const,
                userId: LONG_FEDERATED_ID,
                displayName: "Jordan Partner",
            });

        const props = makeProps({ lookupProfile });
        render(<NewChatModal {...props} />);

        expect(screen.getByText(EXACT_ID_HELPER_TEXT)).toBeInTheDocument();

        const addressInput = screen.getByPlaceholderText("@name:their-server");
        await user.type(addressInput, "bad-address");
        await user.click(screen.getByRole("button", { name: "Look up" }));
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Enter a full chat address, like @name:their-server.",
        );
        expect(lookupProfile).not.toHaveBeenCalled();

        // Refused federated server -> exact §D.9 wording
        await user.clear(addressInput);
        await user.type(addressInput, "@dave:blocked.example");
        await user.click(screen.getByRole("button", { name: "Look up" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            FEDERATION_UNREACHABLE_MESSAGE,
        );

        // Successful federated lookup -> long ID wraps cleanly, no truncate, accessible remove button
        await user.clear(addressInput);
        await user.type(addressInput, LONG_FEDERATED_ID);
        await user.click(screen.getByRole("button", { name: "Look up" }));

        const longIdNode = await screen.findByText(LONG_FEDERATED_ID);
        expect(longIdNode).toHaveClass("[overflow-wrap:anywhere]");
        expect(longIdNode.className).not.toContain("truncate");
        expect(
            screen.getByRole("button", {
                name: `Remove ${LONG_FEDERATED_ID}`,
            }),
        ).toBeInTheDocument();
    });
});

import { act, render, screen, waitFor } from "@testing-library/react";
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
        expect(resolveContacts).toHaveBeenNthCalledWith(
            2,
            {
                org_id: "org-1",
                cursor: "cursor-1",
                limit: 50,
            },
            expect.any(AbortSignal),
        );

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

        // Refused federated server / hidden profile -> exact §D.9 wording + Add anyway fallback
        await user.clear(addressInput);
        await user.type(addressInput, "@dave:blocked.example");
        await user.click(screen.getByRole("button", { name: "Look up" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            FEDERATION_UNREACHABLE_MESSAGE,
        );
        await user.click(screen.getByRole("button", { name: "Add anyway" }));
        expect(
            screen.getByRole("button", {
                name: "Remove @dave:blocked.example",
            }),
        ).toBeInTheDocument();
        await user.click(
            screen.getByRole("button", {
                name: "Remove @dave:blocked.example",
            }),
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

    it("only shows 'Add anyway' on federation-unreachable, never on other failures or rejections", async () => {
        const user = userEvent.setup();
        const nonFallbackCases = [
            {
                code: "not-found" as const,
                message: "No chat account was found for that address.",
            },
            {
                code: "session-ended" as const,
                message:
                    "Your chat session is not active. Sign in again to continue.",
            },
            {
                code: "forbidden" as const,
                message: "You don't have permission to look up that address.",
            },
            {
                code: "invalid-input" as const,
                message: "Check what you entered and try again.",
            },
            {
                code: "rate-limited" as const,
                message: "Too many requests. Wait a moment and try again.",
            },
            {
                code: "network" as const,
                message:
                    "Couldn't reach your chat server. Check your connection and try again.",
            },
            {
                code: "failed" as const,
                message: "Something went wrong. Please try again.",
            },
        ];

        const lookupProfile = vi.fn();
        for (const failure of nonFallbackCases) {
            lookupProfile.mockResolvedValueOnce({
                ok: false as const,
                ...failure,
            });
        }
        lookupProfile
            .mockRejectedValueOnce(new Error("unexpected lookup rejection"))
            .mockResolvedValueOnce({
                ok: false as const,
                code: "federation-unreachable" as const,
                message: FEDERATION_UNREACHABLE_MESSAGE,
            });

        render(<NewChatModal {...makeProps({ lookupProfile })} />);

        const addressInput = screen.getByPlaceholderText("@name:their-server");
        const lookupButton = screen.getByRole("button", { name: "Look up" });

        for (const failure of nonFallbackCases) {
            await user.clear(addressInput);
            await user.type(addressInput, "@dave:other.example");
            await user.click(lookupButton);
            expect(await screen.findByRole("alert")).toHaveTextContent(
                failure.message,
            );
            expect(
                screen.queryByRole("button", { name: "Add anyway" }),
            ).toBeNull();
        }

        // Rejected promise -> generic error without Add anyway
        await user.clear(addressInput);
        await user.type(addressInput, "@dave:other.example");
        await user.click(lookupButton);
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Could not look up that address. Please try again.",
        );
        expect(
            screen.queryByRole("button", { name: "Add anyway" }),
        ).toBeNull();

        // federation-unreachable -> Add anyway renders and adds the valid MXID
        await user.clear(addressInput);
        await user.type(addressInput, "@dave:blocked.example");
        await user.click(lookupButton);
        expect(await screen.findByRole("alert")).toHaveTextContent(
            FEDERATION_UNREACHABLE_MESSAGE,
        );
        await user.click(screen.getByRole("button", { name: "Add anyway" }));
        expect(
            screen.getByRole("button", {
                name: "Remove @dave:blocked.example",
            }),
        ).toBeInTheDocument();
    });

    it("aborts and ignores stale handleLoadMore responses when switching organisations", async () => {
        const user = userEvent.setup();
        let resolveOrgAMore!: (value: {
            contacts: Array<{ display_name: string; user_id: string }>;
            next_cursor: string | null;
        }) => void;
        let orgAMoreSignal: AbortSignal | undefined;

        const resolveContacts = vi
            .fn()
            .mockResolvedValueOnce({
                contacts: [
                    { display_name: "Alice OrgA", user_id: "@palicea:home.example" },
                ],
                next_cursor: "cursor-org-a",
            })
            .mockImplementationOnce((_req, signal) => {
                orgAMoreSignal = signal;
                return new Promise((resolve) => {
                    resolveOrgAMore = resolve;
                });
            })
            .mockResolvedValueOnce({
                contacts: [
                    { display_name: "Erin OrgB", user_id: "@perinb:home.example" },
                ],
                next_cursor: "cursor-org-b",
            });

        render(
            <NewChatModal
                {...makeProps({
                    listOrganizations: vi.fn().mockResolvedValue([ORG_1, ORG_2]),
                    resolveContacts,
                })}
            />,
        );

        expect(await screen.findByText("Alice OrgA")).toBeInTheDocument();

        // Click "Show more colleagues" in Org A
        await user.click(
            screen.getByRole("button", { name: "Show more colleagues" }),
        );
        expect(orgAMoreSignal).toBeInstanceOf(AbortSignal);
        expect(orgAMoreSignal?.aborted).toBe(false);

        // Switch to Org B before Org A's page resolves
        await user.click(screen.getByRole("button", { name: "Organisation" }));
        await user.click(screen.getByText("Partner Counsel"));
        expect(orgAMoreSignal?.aborted).toBe(true);

        expect(await screen.findByText("Erin OrgB")).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "Show more colleagues" }),
        ).toBeEnabled();

        // Now resolve Org A's stale page
        await act(async () => {
            resolveOrgAMore({
                contacts: [
                    {
                        display_name: "Stale OrgA Person",
                        user_id: "@pstale:home.example",
                    },
                ],
                next_cursor: null,
            });
        });

        expect(screen.queryByText("Stale OrgA Person")).toBeNull();
        expect(screen.getByText("Erin OrgB")).toBeInTheDocument();
        // Org B's next_cursor must remain intact
        expect(
            screen.getByRole("button", { name: "Show more colleagues" }),
        ).toBeInTheDocument();
    });

    it("excludes ownUserId from colleagues, sets aria-busy, handles unexpected rejections safely, and ignores late callbacks after close or mode switch", async () => {
        const user = userEvent.setup();
        let resolveCreate!: (value: {
            ok: true;
            roomId: string;
            directUpdated: boolean;
        }) => void;
        let resolveLookup!: (value: {
            ok: true;
            userId: string;
            displayName: string;
        }) => void;

        const createDirectRoom = vi
            .fn()
            .mockRejectedValueOnce(new Error("raw internal backend failure"))
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveCreate = resolve;
                    }),
            );
        const lookupProfile = vi
            .fn()
            .mockRejectedValueOnce(new Error("raw lookup stack"))
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveLookup = resolve;
                    }),
            );

        const props = makeProps({
            ownUserId: "@alice:home.example",
            createDirectRoom,
            lookupProfile,
            resolveContacts: vi.fn().mockResolvedValue({
                contacts: [
                    { display_name: "Alice Self", user_id: "@alice:home.example" },
                    { display_name: "Bob Associate", user_id: "@pbob123:home.example" },
                ],
                next_cursor: null,
            }),
        });

        const { rerender } = render(<NewChatModal {...props} />);

        // Own user ID is excluded from colleague picker
        expect(await screen.findByText("Bob Associate")).toBeInTheDocument();
        expect(screen.queryByText("Alice Self")).toBeNull();

        // Rejected lookup shows redacted error without leaking raw message
        const addressInput = screen.getByPlaceholderText("@name:their-server");
        await user.type(addressInput, "@carol:other.example");
        await user.click(screen.getByRole("button", { name: "Look up" }));
        const lookupAlert = await screen.findByRole("alert");
        expect(lookupAlert).toHaveTextContent(
            "Could not look up that address. Please try again.",
        );
        expect(lookupAlert.textContent).not.toContain("raw lookup stack");

        // Switching mode while lookup is in flight ignores stale lookup resolution
        await user.click(screen.getByRole("button", { name: "Look up" }));
        await user.click(screen.getByRole("button", { name: "Group room" }));
        await act(async () => {
            resolveLookup({
                ok: true,
                userId: "@carol:other.example",
                displayName: "Carol Stale",
            });
        });
        expect(screen.queryByText("Carol Stale")).toBeNull();

        // Rejected submit shows redacted error without leaking raw message
        await user.click(screen.getByRole("button", { name: "Direct message" }));
        await user.click(
            screen.getByRole("button", { name: /Bob Associate/i }),
        );
        await user.click(screen.getByRole("button", { name: "Start chat" }));
        const submitAlert = await screen.findByRole("alert");
        expect(submitAlert).toHaveTextContent(
            "Something went wrong. Please try again.",
        );
        expect(submitAlert.textContent).not.toContain("raw internal backend failure");

        // Submitting sets aria-busy; closing externally suppresses late onCreated/onClose
        await user.click(screen.getByRole("button", { name: "Start chat" }));
        const busyButton = screen.getByRole("button", { name: "Starting…" });
        expect(busyButton).toHaveAttribute("aria-busy", "true");

        rerender(<NewChatModal {...props} open={false} />);
        await act(async () => {
            resolveCreate({
                ok: true,
                roomId: "!late:home.example",
                directUpdated: true,
            });
        });
        expect(props.onCreated).not.toHaveBeenCalled();
        expect(props.onClose).not.toHaveBeenCalled();
    });
});

import { render, screen, waitFor } from "@testing-library/react";
import { ChatSidebarProvider, useSetChatSidebar, type ChatSidebarSnapshot } from "@/app/contexts/ChatSidebarContext";
import { DEFAULT_SYNC_STATUS, makeRoom } from "@/app/components/directchat/__tests__/fakeChatClient";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatFlagProvider } from "@/app/contexts/ChatFlagContext";
import { getMatrixAccount, listProjectSummaries } from "@/app/lib/mikeApi";
import { AppSidebar } from "./AppSidebar";

const state = vi.hoisted(() => ({
    push: vi.fn(),
    pathname: "/assistant",
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: state.push }),
    usePathname: () => state.pathname,
}));

vi.mock("next/image", () => ({
    default: ({ className, src }: { className?: string; src?: string }) => (
        <span aria-hidden="true" className={className} data-src={src} />
    ),
}));

vi.mock("@/app/lib/mikeApi", () => ({
    listProjectSummaries: vi.fn(),
    getMatrixAccount: vi.fn(),
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({
        user: { id: "user-1", email: "alice@example.com" },
        signOut: vi.fn(),
    }),
}));

vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({
        profile: { displayName: "Alice", tier: "Free" },
    }),
}));

vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    useChatHistoryContext: () => ({
        chats: [],
        loadingMoreChats: false,
        loadMoreChats: vi.fn(),
        setCurrentChatId: vi.fn(),
    }),
}));

vi.mock("@/app/components/chat/mike-icon", () => ({
    MikeIcon: () => <span aria-hidden="true" />,
}));

describe("AppSidebar chat feature flag", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(listProjectSummaries).mockResolvedValue([]);
        state.pathname = "/assistant";
    });

    it("hides the Chat entry when CHAT_CLIENT_ENABLED is off even if the bridge is on", async () => {
        vi.mocked(getMatrixAccount).mockResolvedValue({
            enabled: true,
            server_name: "home.example",
            homeserver_base_url: "https://matrix.home.example",
            user_id: "@alice:home.example",
            state: "active",
        });

        render(
            <ChatFlagProvider enabled={false}>
                <AppSidebar isOpen onToggle={vi.fn()} />
            </ChatFlagProvider>,
        );

        await waitFor(() => expect(listProjectSummaries).toHaveBeenCalled());
        expect(screen.queryByRole("button", { name: "Chat" })).toBeNull();
        expect(getMatrixAccount).not.toHaveBeenCalled();
    });

    it("hides the Chat entry when CHAT_CLIENT_ENABLED is on but the backend bridge is off", async () => {
        vi.mocked(getMatrixAccount).mockResolvedValue({ enabled: false });

        render(
            <ChatFlagProvider enabled>
                <AppSidebar isOpen onToggle={vi.fn()} />
            </ChatFlagProvider>,
        );

        await waitFor(() => expect(getMatrixAccount).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole("button", { name: "Chat" })).toBeNull();
    });

    it("shows the Chat entry and navigates to /chat only when both flags are on", async () => {
        const user = userEvent.setup();
        vi.mocked(getMatrixAccount).mockResolvedValue({
            enabled: true,
            server_name: "home.example",
            homeserver_base_url: "https://matrix.home.example",
            user_id: "@alice:home.example",
            state: "active",
        });

        render(
            <ChatFlagProvider enabled>
                <AppSidebar isOpen onToggle={vi.fn()} />
            </ChatFlagProvider>,
        );

        const chatButton = await screen.findByRole("button", { name: "Chat" });
        await user.click(chatButton);
        expect(state.push).toHaveBeenCalledWith("/chat");
    });

    it("lists human chat rooms and invites in the shared left-sidebar thread list", async () => {
        const user = userEvent.setup();
        const onSelectRoom = vi.fn();
        const snapshot: ChatSidebarSnapshot = {
            rooms: [
                makeRoom({
                    roomId: "!dm:home.example",
                    directWith: "@bob:home.example",
                }),
                makeRoom({
                    roomId: "!invite:other.example",
                    membership: "invite",
                    name: "Hidden Invite Room",
                    directWith: null,
                    invite: {
                        inviter: "@counsel:other.example",
                        inviterDisplayName: "External Counsel",
                        isDirect: true,
                    },
                }),
            ],
            membersByRoom: () => [],
            status: DEFAULT_SYNC_STATUS,
            selectedRoomId: "!dm:home.example",
            loading: false,
            inviteBusy: {},
            inviteErrors: {},
            blockedEntries: [],
            mutedRoomIds: new Set<string>(),
            onSelectRoom,
            onNewChat: vi.fn(),
            onAcceptInvite: vi.fn(),
            onDeclineInvite: vi.fn(),
        };
        function Seeder() {
            const set = useSetChatSidebar();
            return (
                <button type="button" onClick={() => set(snapshot)}>
                    seed sidebar
                </button>
            );
        }
        vi.mocked(getMatrixAccount).mockResolvedValue({ enabled: false });
        render(
            <ChatFlagProvider enabled>
                <ChatSidebarProvider>
                    <AppSidebar isOpen onToggle={vi.fn()} />
                    <Seeder />
                </ChatSidebarProvider>
            </ChatFlagProvider>,
        );
        await user.click(screen.getByRole("button", { name: "seed sidebar" }));
        expect(
            screen.getByRole("complementary", { name: "Sidebar" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "New chat" }),
        ).toBeInTheDocument();
        expect(screen.getByText("Threads")).toBeInTheDocument();
        expect(
            screen.getByRole("region", { name: "Invites" }),
        ).toBeInTheDocument();
        const roomButton = await screen.findByRole("button", {
            name: /@bob:home\.example/,
        });
        await user.click(roomButton);
        expect(onSelectRoom).toHaveBeenCalledWith("!dm:home.example");
        expect(screen.getByText("External Counsel")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Accept" })).toBeInTheDocument();
        expect(screen.queryByText("Hidden Invite Room")).toBeNull();
    });
});

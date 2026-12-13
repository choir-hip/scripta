import { render, screen, waitFor } from "@testing-library/react";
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
});

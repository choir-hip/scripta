import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatFlagProvider } from "@/app/contexts/ChatFlagContext";
import { getMatrixAccount } from "@/app/lib/mikeApi";
import { useChatAvailability } from "./useChatAvailability";

const authState = vi.hoisted(() => ({
    user: { id: "user-1", email: "alice@example.com" } as {
        id: string;
        email: string;
    } | null,
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: authState.user }),
}));

vi.mock("@/app/lib/mikeApi", () => ({
    getMatrixAccount: vi.fn(),
}));

describe("useChatAvailability", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        authState.user = { id: "user-1", email: "alice@example.com" };
    });

    it("stays disabled without calling the bridge when CHAT_CLIENT_ENABLED is off", () => {
        const { result } = renderHook(() => useChatAvailability(), {
            wrapper: ({ children }) => (
                <ChatFlagProvider enabled={false}>{children}</ChatFlagProvider>
            ),
        });

        expect(result.current.webEnabled).toBe(false);
        expect(result.current.enabled).toBe(false);
        expect(result.current.loading).toBe(false);
        expect(getMatrixAccount).not.toHaveBeenCalled();
    });

    it("stays disabled without calling the bridge when signed out", () => {
        authState.user = null;
        const { result } = renderHook(() => useChatAvailability(), {
            wrapper: ({ children }) => (
                <ChatFlagProvider enabled>{children}</ChatFlagProvider>
            ),
        });

        expect(result.current.enabled).toBe(false);
        expect(result.current.loading).toBe(false);
        expect(getMatrixAccount).not.toHaveBeenCalled();
    });

    it("stays disabled when the backend bridge reports enabled: false", async () => {
        vi.mocked(getMatrixAccount).mockResolvedValue({ enabled: false });
        const { result } = renderHook(() => useChatAvailability(), {
            wrapper: ({ children }) => (
                <ChatFlagProvider enabled>{children}</ChatFlagProvider>
            ),
        });

        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(getMatrixAccount).toHaveBeenCalledTimes(1);
        expect(result.current.webEnabled).toBe(true);
        expect(result.current.bridgeEnabled).toBe(false);
        expect(result.current.enabled).toBe(false);
    });

    it("enables chat only when both the web setting and backend bridge are on", async () => {
        vi.mocked(getMatrixAccount).mockResolvedValue({
            enabled: true,
            server_name: "home.example",
            homeserver_base_url: "https://matrix.home.example",
            user_id: "@alice:home.example",
            state: "active",
        });

        const { result } = renderHook(() => useChatAvailability(), {
            wrapper: ({ children }) => (
                <ChatFlagProvider enabled>{children}</ChatFlagProvider>
            ),
        });

        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.enabled).toBe(true);
        expect(result.current.bridgeEnabled).toBe(true);
        expect(result.current.account?.user_id).toBe("@alice:home.example");
    });

    it("surfaces errors and retries cleanly", async () => {
        vi.mocked(getMatrixAccount)
            .mockRejectedValueOnce(new Error("boom"))
            .mockResolvedValueOnce({
                enabled: true,
                server_name: "home.example",
                homeserver_base_url: "https://matrix.home.example",
                user_id: "@alice:home.example",
                state: "active",
            });

        const { result } = renderHook(() => useChatAvailability(), {
            wrapper: ({ children }) => (
                <ChatFlagProvider enabled>{children}</ChatFlagProvider>
            ),
        });

        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.error).toBeInstanceOf(Error);
        expect(result.current.enabled).toBe(false);

        const firstRetry = result.current.retry;
        act(() => result.current.retry());
        await waitFor(() => expect(result.current.enabled).toBe(true));
        expect(result.current.retry).toBe(firstRetry);
    });
});

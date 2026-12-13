import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "./AuthContext";
import { AUTH_SESSION_INVALIDATED_EVENT, AUTH_SYNC_STORAGE_KEY } from "@/app/lib/authEvents";

const {
    getAuthSession,
    logout,
    updateAuthEmail,
    updateAuthPassword,
} = vi.hoisted(() => ({
    getAuthSession: vi.fn(),
    logout: vi.fn(),
    updateAuthEmail: vi.fn(),
    updateAuthPassword: vi.fn(),
}));

const { resetDictationVocabulary } = vi.hoisted(() => ({
    resetDictationVocabulary: vi.fn(),
}));

vi.mock("@/app/lib/voice/dictationVocabulary", () => ({
    resetDictationVocabulary,
}));

vi.mock("@/app/lib/authApi", () => ({
    getAuthSession,
    logout,
    updateAuthEmail,
    updateAuthPassword,
}));

const user = {
    id: "user-1",
    email: "lawyer@example.test",
    pendingEmail: null,
    createdWithGoogle: false,
};

function Consumer() {
    const { user: currentUser, authLoading, authError, signOut } = useAuth();
    return (
        <>
            <span data-testid="user">{currentUser?.email ?? "signed-out"}</span>
            <span data-testid="loading">{String(authLoading)}</span>
            <span data-testid="error">{authError ?? ""}</span>
            <button
                type="button"
                onClick={() => void signOut().catch(() => {})}
            >
                Sign out
            </button>
        </>
    );
}

describe("AuthProvider", () => {
    beforeEach(() => {
        getAuthSession.mockReset();
        logout.mockReset();
        updateAuthEmail.mockReset();
        updateAuthPassword.mockReset();
        resetDictationVocabulary.mockReset();
        window.localStorage.clear();
    });

    it("forgets the dictation vocabulary when the user signs out, not when they sign in", async () => {
        getAuthSession.mockResolvedValue(user);
        logout.mockResolvedValue(undefined);
        render(
            <AuthProvider>
                <Consumer />
            </AuthProvider>,
        );
        await waitFor(() =>
            expect(screen.getByTestId("user")).toHaveTextContent(user.email),
        );
        expect(resetDictationVocabulary).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
        await waitFor(() =>
            expect(screen.getByTestId("user")).toHaveTextContent("signed-out"),
        );
        // An effect after the signed-out render does the reset.
        await waitFor(() => expect(resetDictationVocabulary).toHaveBeenCalledTimes(1));
    });

    it("surfaces an initial session failure without leaving loading stuck", async () => {
        getAuthSession.mockRejectedValue(new Error("gateway unavailable"));

        render(
            <AuthProvider>
                <Consumer />
            </AuthProvider>,
        );

        await waitFor(() =>
            expect(screen.getByTestId("loading")).toHaveTextContent("false"),
        );
        expect(screen.getByTestId("user")).toHaveTextContent("signed-out");
        expect(screen.getByTestId("error")).toHaveTextContent(
            "We could not check your session",
        );
    });

    it("retries a failed first session read once before giving up", async () => {
        getAuthSession
            .mockRejectedValueOnce(new DOMException("stalled", "TimeoutError"))
            .mockResolvedValueOnce(user);

        render(
            <AuthProvider>
                <Consumer />
            </AuthProvider>,
        );

        await waitFor(() =>
            expect(screen.getByTestId("user")).toHaveTextContent(user.email),
        );
        expect(screen.getByTestId("loading")).toHaveTextContent("false");
        expect(screen.getByTestId("error")).toHaveTextContent("");
        expect(getAuthSession).toHaveBeenCalledTimes(2);
    });

    it("clears stale in-memory auth when an API request returns 401", async () => {
        getAuthSession.mockResolvedValue(user);
        render(
            <AuthProvider>
                <Consumer />
            </AuthProvider>,
        );
        await screen.findByText(user.email);

        fireEvent(window, new Event(AUTH_SESSION_INVALIDATED_EVENT));

        expect(screen.getByTestId("user")).toHaveTextContent("signed-out");
        expect(screen.getByTestId("error")).toHaveTextContent(
            "Your session expired",
        );
    });

    it("keeps the user signed in and exposes an error when logout fails", async () => {
        getAuthSession.mockResolvedValue(user);
        logout.mockRejectedValue(new Error("network failure"));
        render(
            <AuthProvider>
                <Consumer />
            </AuthProvider>,
        );
        await screen.findByText(user.email);

        fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

        await waitFor(() =>
            expect(screen.getByTestId("error")).toHaveTextContent(
                "Unable to sign out",
            ),
        );
        expect(screen.getByTestId("user")).toHaveTextContent(user.email);
    });

    it("applies a sign-out broadcast from another tab", async () => {
        getAuthSession.mockResolvedValue(user);
        render(
            <AuthProvider>
                <Consumer />
            </AuthProvider>,
        );
        await screen.findByText(user.email);

        const event = new Event("storage") as StorageEvent;
        Object.defineProperties(event, {
            key: { value: "mike-auth-state-change" },
            newValue: {
                value: JSON.stringify({
                    state: "signed-out",
                    nonce: "another-tab",
                }),
            },
        });
        window.dispatchEvent(event);

        await waitFor(() =>
            expect(screen.getByTestId("user")).toHaveTextContent("signed-out"),
        );
    });

    it("says why it broadcasts a sign-out: the person signed out, or the session expired", async () => {
        const sent = () => JSON.parse(window.localStorage.getItem(AUTH_SYNC_STORAGE_KEY) ?? "null");
        getAuthSession.mockResolvedValue(user);
        logout.mockResolvedValue(undefined);
        render(
            <AuthProvider>
                <Consumer />
            </AuthProvider>,
        );
        await screen.findByText(user.email);

        fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
        await waitFor(() => expect(sent()).toMatchObject({ state: "signed-out", cause: "user" }));

        window.localStorage.clear();
        fireEvent(window, new Event(AUTH_SESSION_INVALIDATED_EVENT));
        expect(sent()).toMatchObject({ state: "signed-out", cause: "expired" });
    });

    it("broadcasts a lost session found by a session check as an expiry, and a signed-in session without a cause", async () => {
        const sent = () => JSON.parse(window.localStorage.getItem(AUTH_SYNC_STORAGE_KEY) ?? "null");
        getAuthSession.mockResolvedValueOnce(user).mockResolvedValue(null);
        function Capture() {
            const { refreshSession } = useAuth();
            return (
                <button type="button" onClick={() => void refreshSession()}>
                    refresh
                </button>
            );
        }
        render(
            <AuthProvider>
                <Capture />
            </AuthProvider>,
        );
        await waitFor(() => expect(getAuthSession).toHaveBeenCalled());
        fireEvent.click(screen.getByRole("button", { name: "refresh" }));
        await waitFor(() => expect(sent()).toMatchObject({ state: "signed-out", cause: "expired" }));

        getAuthSession.mockResolvedValue(user);
        fireEvent.click(screen.getByRole("button", { name: "refresh" }));
        await waitFor(() => expect(sent().state).toBe("signed-in"));
        expect(sent()).not.toHaveProperty("cause");
    });
});

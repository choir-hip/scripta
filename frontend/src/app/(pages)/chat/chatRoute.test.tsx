import { Component, type ReactNode } from "react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatFlagProvider } from "@/app/contexts/ChatFlagContext";
import {
    getMatrixAccount,
    getMatrixChatHandle,
    MikeApiError,
    setMatrixChatHandle,
} from "@/app/lib/mikeApi";

class NotFoundBoundary extends Component<
    { children: ReactNode; onError: (error: Error) => void },
    { caught: boolean }
> {
    state = { caught: false };
    static getDerivedStateFromError() {
        return { caught: true };
    }
    componentDidCatch(error: Error) {
        this.props.onError(error);
    }
    render() {
        return this.state.caught ? <div data-testid="not-found" /> : this.props.children;
    }
}

const { notFound, push, connection } = vi.hoisted(() => ({
    notFound: vi.fn(() => {
        throw new Error("NEXT_NOT_FOUND");
    }),
    push: vi.fn(),
    connection: vi.fn(async () => {}),
}));

vi.mock("next/navigation", () => ({
    notFound,
    useRouter: () => ({ push }),
}));

vi.mock("next/server", () => ({
    connection,
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "user-1", email: "alice@example.com" } }),
}));

vi.mock("@/app/components/directchat/LiveChatGate", () => ({
    LiveChatGate: ({ initialRoomId, appUserId }: { initialRoomId?: string | null; appUserId: string | null }) => (
        <div data-testid="live-chat-gate" data-room={initialRoomId ?? ""} data-user={appUserId ?? ""} />
    ),
}));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/app/lib/mikeApi")>();
    return {
        ...actual,
        getMatrixAccount: vi.fn(),
        getMatrixChatHandle: vi.fn(),
        setMatrixChatHandle: vi.fn(),
    };
});

import ChatRouteLayout from "./layout";
import ChatPage from "./page";
import ChatRoomPage from "./[roomId]/page";
import { ChatRouteEntry } from "./ChatRouteEntry";

describe("/chat route feature gate (G.0)", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal(
            "fetch",
            vi.fn(() => Promise.reject(new Error("no network in test"))),
        );
        vi.mocked(getMatrixChatHandle).mockResolvedValue({
            handle: "alice",
            server_name: "home.example",
        });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it("answers not-found on the server when CHAT_CLIENT_ENABLED is off", async () => {
        vi.stubEnv("CHAT_CLIENT_ENABLED", "false");

        await expect(
            ChatRouteLayout({ children: <div>Child</div> }),
        ).rejects.toThrow("NEXT_NOT_FOUND");
        await expect(ChatPage()).rejects.toThrow("NEXT_NOT_FOUND");
        await expect(
            ChatRoomPage({ params: Promise.resolve({ roomId: "!r1:home" }) }),
        ).rejects.toThrow("NEXT_NOT_FOUND");
        expect(connection).toHaveBeenCalledTimes(3);
    });

    it("renders the client entry when CHAT_CLIENT_ENABLED is true", async () => {
        vi.stubEnv("CHAT_CLIENT_ENABLED", "true");

        const layoutElement = await ChatRouteLayout({
            children: <div>Child</div>,
        });
        expect(layoutElement).toBeTruthy();

        const pageElement = await ChatPage();
        expect(pageElement).toBeTruthy();

        const roomPageElement = await ChatRoomPage({
            params: Promise.resolve({ roomId: "%21room%3Ahome.example" }),
        });
        expect(roomPageElement).toBeTruthy();
        expect(notFound).not.toHaveBeenCalled();
    });

    it("answers not-found in ChatRouteEntry when the web flag is off", () => {
        const onError = vi.fn();
        const consoleError = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});
        try {
            render(
                <ChatFlagProvider enabled={false}>
                    <NotFoundBoundary onError={onError}>
                        <ChatRouteEntry />
                    </NotFoundBoundary>
                </ChatFlagProvider>,
            );
            expect(notFound).toHaveBeenCalled();
            expect(onError).toHaveBeenCalled();
            expect(getMatrixAccount).not.toHaveBeenCalled();
        } finally {
            consoleError.mockRestore();
        }
    });

    it("answers not-found in ChatRouteEntry when the backend bridge is disabled", async () => {
        vi.mocked(getMatrixAccount).mockResolvedValue({ enabled: false });
        const onError = vi.fn();
        const consoleError = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});
        try {
            render(
                <ChatFlagProvider enabled>
                    <NotFoundBoundary onError={onError}>
                        <ChatRouteEntry />
                    </NotFoundBoundary>
                </ChatFlagProvider>,
            );
            await waitFor(() => expect(notFound).toHaveBeenCalled());
            expect(onError).toHaveBeenCalled();
        } finally {
            consoleError.mockRestore();
        }
    });

    it("answers not-found when GET /matrix/account returns 404", async () => {
        vi.mocked(getMatrixAccount).mockRejectedValue(
            new MikeApiError({
                message: "Not found",
                status: 404,
                code: "not_found",
            }),
        );
        const onError = vi.fn();
        const consoleError = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});
        try {
            render(
                <ChatFlagProvider enabled>
                    <NotFoundBoundary onError={onError}>
                        <ChatRouteEntry />
                    </NotFoundBoundary>
                </ChatFlagProvider>,
            );
            await waitFor(() => expect(notFound).toHaveBeenCalled());
            expect(onError).toHaveBeenCalled();
        } finally {
            consoleError.mockRestore();
        }
    });

    it("shows a safe unavailable error when GET /matrix/account fails with 500", async () => {
        vi.mocked(getMatrixAccount).mockRejectedValue(
            new MikeApiError({
                message: "Server error",
                status: 500,
                code: "internal",
            }),
        );

        render(
            <ChatFlagProvider enabled>
                <ChatRouteEntry />
            </ChatFlagProvider>,
        );

        expect(
            await screen.findByText("Chat isn't available right now"),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "Try again" }),
        ).toBeInTheDocument();
    });

    it("renders the gate when both flags are on", async () => {
        vi.mocked(getMatrixAccount).mockResolvedValue({
            enabled: true,
            server_name: "home.example",
            homeserver_base_url: "https://matrix.home.example",
            user_id: "@alice:home.example",
            state: "active",
        });

        render(
            <ChatFlagProvider enabled>
                <ChatRouteEntry
                    gateOverride={{
                        status: "locked",
                        reason: "verify-this-device",
                    }}
                />
            </ChatFlagProvider>,
        );

        expect(
            await screen.findByText(
                "Approve this browser from another device of yours",
            ),
        ).toBeInTheDocument();
    });

    it("mounts LiveChatGate when both flags are on, a handle exists, and no override is provided", async () => {
        vi.mocked(getMatrixAccount).mockResolvedValue({
            enabled: true,
            server_name: "home.example",
            homeserver_base_url: "https://matrix.home.example",
            user_id: "@alice:home.example",
            state: "active",
        });

        render(
            <ChatFlagProvider enabled>
                <ChatRouteEntry initialRoomId="!r1:home.example" />
            </ChatFlagProvider>,
        );

        const live = await screen.findByTestId("live-chat-gate");
        expect(live).toHaveAttribute("data-room", "!r1:home.example");
        expect(live).toHaveAttribute("data-user", "user-1");
    });

    it("asks for a server-local chat name before mounting the encrypted client", async () => {
        const user = userEvent.setup();
        vi.mocked(getMatrixAccount).mockResolvedValue({
            enabled: true,
            server_name: "home.example",
            homeserver_base_url: "https://matrix.home.example",
            user_id: "@alice:home.example",
            state: "active",
        });
        vi.mocked(getMatrixChatHandle).mockResolvedValue({
            handle: null,
            server_name: "home.example",
        });
        vi.mocked(setMatrixChatHandle).mockResolvedValue({
            handle: "alice",
            server_name: "home.example",
        });

        render(
            <ChatFlagProvider enabled>
                <ChatRouteEntry initialRoomId="!r1:home.example" />
            </ChatFlagProvider>,
        );

        expect(
            await screen.findByRole("heading", {
                name: "Choose your chat name",
            }),
        ).toBeInTheDocument();
        expect(screen.queryByTestId("live-chat-gate")).toBeNull();
        await user.type(screen.getByLabelText("Chat name"), "@Alice");
        await user.click(
            screen.getByRole("button", { name: "Continue to chat" }),
        );
        await waitFor(() =>
            expect(setMatrixChatHandle).toHaveBeenCalledWith("alice"),
        );
        expect(await screen.findByTestId("live-chat-gate")).toBeInTheDocument();
    });

    it("never imports crypto.worker or vendored crypto in (pages)/chat or components/directchat", () => {
        const dirs = [
            join(__dirname),
            join(__dirname, "../../components/directchat"),
        ];
        const files: string[] = [];
        const walk = (dir: string) => {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                const full = join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (entry.name !== "__tests__") walk(full);
                } else if (
                    /\.(ts|tsx)$/.test(entry.name) &&
                    !entry.name.endsWith(".test.ts") &&
                    !entry.name.endsWith(".test.tsx")
                ) {
                    files.push(full);
                }
            }
        };
        for (const d of dirs) walk(d);

        expect(files.length).toBeGreaterThan(0);
        for (const file of files) {
            const source = readFileSync(file, "utf8");
            expect(source, file).not.toMatch(/crypto\.worker/);
            expect(source, file).not.toMatch(/vendor\/chat-crypto/);
            expect(source, file).not.toMatch(/\bFakeCrypto\b/);
        }
    });
});

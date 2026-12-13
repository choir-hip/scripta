import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatWebFlag } from "@/app/contexts/ChatFlagContext";

const { connection } = vi.hoisted(() => ({
    connection: vi.fn(async () => {}),
}));

vi.mock("next/server", () => ({
    connection,
}));

vi.mock("./PagesLayoutClient", () => ({
    default: ({ children }: { children: React.ReactNode }) => (
        <div data-testid="pages-layout-client">{children}</div>
    ),
}));

import PagesLayout from "./layout";

function FlagReader() {
    const enabled = useChatWebFlag();
    return <span data-testid="chat-flag">{String(enabled)}</span>;
}

describe("(pages)/layout server flag wrapper", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("awaits connection and passes CHAT_CLIENT_ENABLED=false without Suspense", async () => {
        vi.stubEnv("CHAT_CLIENT_ENABLED", "false");
        const element = await PagesLayout({ children: <FlagReader /> });
        expect(connection).toHaveBeenCalledTimes(1);

        render(element);
        expect(screen.getByTestId("pages-layout-client")).toBeInTheDocument();
        expect(screen.getByTestId("chat-flag")).toHaveTextContent("false");
    });

    it("passes CHAT_CLIENT_ENABLED=true to ChatFlagProvider", async () => {
        vi.stubEnv("CHAT_CLIENT_ENABLED", "true");
        const element = await PagesLayout({ children: <FlagReader /> });
        expect(connection).toHaveBeenCalledTimes(1);

        render(element);
        expect(screen.getByTestId("chat-flag")).toHaveTextContent("true");
    });
});

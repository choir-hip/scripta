import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MikeApiError, setMatrixChatHandle } from "@/app/lib/mikeApi";
import { ChatHandleGate } from "./ChatHandleGate";

vi.mock("@/app/lib/mikeApi", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/app/lib/mikeApi")>();
    return { ...actual, setMatrixChatHandle: vi.fn() };
});

describe("ChatHandleGate", () => {
    beforeEach(() => vi.clearAllMocks());

    it("normalizes and saves a handle before entering chat", async () => {
        const user = userEvent.setup();
        const onSaved = vi.fn();
        vi.mocked(setMatrixChatHandle).mockResolvedValue({
            handle: "yusef",
            server_name: "home.example",
        });
        render(<ChatHandleGate serverName="home.example" onSaved={onSaved} />);

        expect(
            screen.getByRole("heading", { name: "Choose your chat name" }),
        ).toBeInTheDocument();
        await user.type(screen.getByLabelText("Chat name"), "@Yusef");
        await user.click(
            screen.getByRole("button", { name: "Continue to chat" }),
        );
        await waitFor(() =>
            expect(setMatrixChatHandle).toHaveBeenCalledWith("yusef"),
        );
        expect(onSaved).toHaveBeenCalledWith("yusef");
    });

    it("validates locally and surfaces a taken/refused handle safely", async () => {
        const user = userEvent.setup();
        vi.mocked(setMatrixChatHandle).mockRejectedValue(
            new MikeApiError({
                message: "That chat name is already taken.",
                status: 409,
                code: "chat_handle_taken",
            }),
        );
        render(<ChatHandleGate serverName="home.example" onSaved={vi.fn()} />);
        const input = screen.getByLabelText("Chat name");
        await user.type(input, "ab");
        await user.click(
            screen.getByRole("button", { name: "Continue to chat" }),
        );
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Use 3–32 lowercase letters",
        );
        expect(setMatrixChatHandle).not.toHaveBeenCalled();

        await user.clear(input);
        await user.type(input, "taken");
        await user.click(
            screen.getByRole("button", { name: "Continue to chat" }),
        );
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "That chat name is already taken.",
        );
    });
});

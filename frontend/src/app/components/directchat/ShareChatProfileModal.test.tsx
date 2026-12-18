import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import QRCode from "qrcode";
import { getMatrixAccount, getMatrixChatHandle } from "@/app/lib/mikeApi";
import { ShareChatProfileModal } from "./ShareChatProfileModal";

vi.mock("qrcode", () => ({
    default: { toDataURL: vi.fn() },
}));

vi.mock("@/app/lib/mikeApi", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/app/lib/mikeApi")>();
    return {
        ...actual,
        getMatrixAccount: vi.fn(),
        getMatrixChatHandle: vi.fn(),
    };
});

describe("ShareChatProfileModal", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getMatrixAccount).mockResolvedValue({
            enabled: true,
            server_name: "home.example",
            homeserver_base_url: "https://matrix.home.example",
            user_id: "@pabcdefghijklmnopqrst:home.example",
            state: "active",
        });
        vi.mocked(getMatrixChatHandle).mockResolvedValue({
            handle: "yusef",
            server_name: "home.example",
        });
        vi.mocked(QRCode.toDataURL).mockResolvedValue("data:image/png;base64,QR" as never);
    });

    it("shows the handle, immutable address, and an add-link QR", async () => {
        render(<ShareChatProfileModal open onClose={vi.fn()} />);
        const img = await screen.findByAltText("Chat QR code to add me");
        expect(img).toHaveAttribute("src", "data:image/png;base64,QR");
        expect(screen.getByText("@yusef")).toBeInTheDocument();
        expect(
            screen.getByText("@pabcdefghijklmnopqrst:home.example"),
        ).toBeInTheDocument();
        await waitFor(() =>
            expect(QRCode.toDataURL).toHaveBeenCalledWith(
                expect.stringMatching(
                    /\/chat\?add=%40pabcdefghijklmnopqrst%3Ahome\.example$/,
                ),
                expect.objectContaining({ width: 240 }),
            ),
        );
        expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    });

    it("explains when chat is not ready", async () => {
        vi.mocked(getMatrixAccount).mockResolvedValue({ enabled: false });
        render(<ShareChatProfileModal open onClose={vi.fn()} />);
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Your chat account is not ready yet.",
        );
    });
});

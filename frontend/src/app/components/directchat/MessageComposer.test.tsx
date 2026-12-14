import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { MessageComposer } from "./MessageComposer";
import { DEFAULT_SYNC_STATUS, makeRoom } from "./__tests__/fakeChatClient";

function ControlledComposer({
    onSend = () => ({ ok: true as const, key: "local:1" }),
    roomOverrides = {},
    statusOverrides = {},
    identityChangePaused = false,
}: {
    onSend?: React.ComponentProps<typeof MessageComposer>["onSend"];
    roomOverrides?: Parameters<typeof makeRoom>[0];
    statusOverrides?: Partial<typeof DEFAULT_SYNC_STATUS>;
    identityChangePaused?: boolean;
}) {
    const [draft, setDraft] = useState("");
    return (
        <MessageComposer
            room={makeRoom(roomOverrides)}
            status={{ ...DEFAULT_SYNC_STATUS, ...statusOverrides }}
            draft={draft}
            onDraftChange={setDraft}
            onSend={onSend}
            identityChangePaused={identityChangePaused}
        />
    );
}

describe("MessageComposer", () => {
    it("keeps @ completely inert with no mention picker, popup, or autocomplete", async () => {
        const user = userEvent.setup();
        const onSend = vi.fn(() => ({ ok: true as const, key: "local:1" }));
        render(<ControlledComposer onSend={onSend} />);

        const textbox = screen.getByRole("textbox", { name: "Message" });
        await user.type(textbox, "Hello @bot and @alice");

        expect(screen.queryByRole("listbox")).toBeNull();
        expect(screen.queryByRole("menu")).toBeNull();
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(textbox).toHaveValue("Hello @bot and @alice");

        await user.keyboard("{Enter}");
        expect(onSend).toHaveBeenCalledWith("Hello @bot and @alice");
        expect(textbox).toHaveValue("");
    });

    it("maps send refusals to plain messages", async () => {
        const user = userEvent.setup();
        render(
            <ControlledComposer
                onSend={() => ({ ok: false, code: "too-long" })}
            />,
        );

        const textbox = screen.getByRole("textbox", { name: "Message" });
        await user.type(textbox, "Hello");
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(screen.getByRole("alert")).toHaveTextContent(
            "This message is too long to send.",
        );
        expect(textbox).toHaveValue("Hello");
    });

    it("disables sending in unencrypted rooms, storage full, and key-change pause", () => {
        const { rerender } = render(
            <MessageComposer
                room={makeRoom({ encryption: { status: "none" } })}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn()}
            />,
        );
        expect(screen.getByRole("textbox", { name: "Message" })).toBeDisabled();
        expect(
            screen.getByText(
                "This room isn't encrypted, so messages can't be sent from this app.",
            ),
        ).toBeInTheDocument();

        rerender(
            <MessageComposer
                room={makeRoom()}
                status={{ ...DEFAULT_SYNC_STATUS, phase: "storage-full" }}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn()}
            />,
        );
        expect(screen.getByRole("textbox", { name: "Message" })).toBeDisabled();
        expect(
            screen.getByText(
                "Storage on this device is full. Free some space to keep reading and sending.",
            ),
        ).toBeInTheDocument();

        rerender(
            <MessageComposer
                room={makeRoom()}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={vi.fn()}
                identityChangePaused
            />,
        );
        expect(screen.getByRole("textbox", { name: "Message" })).toBeDisabled();
        expect(
            screen.getByText(
                "Sending is paused until you accept the identity change above.",
            ),
        ).toBeInTheDocument();
    });

    it("shows plain-text reply banner, sends pinned replyTo, clears on success, and supports Cancel", async () => {
        const user = userEvent.setup();
        const onSend = vi.fn(() => ({ ok: true as const, key: "local:1" }));
        const onCancelReply = vi.fn();
        const { rerender } = render(
            <MessageComposer
                room={makeRoom()}
                status={DEFAULT_SYNC_STATUS}
                draft="Looks good"
                onDraftChange={vi.fn()}
                onSend={onSend}
                replyTarget={{
                    eventId: "$embed1:home.example",
                    label: "Quarterly Brief",
                    versionN: 7,
                }}
                onCancelReply={onCancelReply}
            />,
        );

        expect(
            screen.getByText("Replying to Quarterly Brief, version 7"),
        ).toBeInTheDocument();
        const cancelBtn = screen.getByRole("button", { name: "Cancel reply" });
        expect(cancelBtn).toHaveAttribute("type", "button");

        await user.click(screen.getByRole("button", { name: "Send message" }));
        expect(onSend).toHaveBeenCalledWith("Looks good", {
            replyTo: { eventId: "$embed1:home.example", pinnedVersion: 7 },
        });
        expect(onCancelReply).toHaveBeenCalledTimes(1);

        rerender(
            <MessageComposer
                room={makeRoom()}
                status={DEFAULT_SYNC_STATUS}
                draft=""
                onDraftChange={vi.fn()}
                onSend={onSend}
                replyTarget={{
                    eventId: "$ext1:home.example",
                    label: "example.com",
                    versionN: null,
                }}
                onCancelReply={onCancelReply}
            />,
        );
        expect(screen.getByText("Replying to example.com")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Cancel reply" }));
        expect(onCancelReply).toHaveBeenCalledTimes(2);
    });
});

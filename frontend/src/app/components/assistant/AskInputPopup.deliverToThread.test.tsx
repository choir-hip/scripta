import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliverToThreadRequestItem } from "@mike/contracts";

const api = vi.hoisted(() => ({ deliverToAgentThread: vi.fn() }));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    ...api,
}));

import { MikeApiError } from "@/app/lib/mikeApi";
import { AskInputPopup } from "./AskInputPopup";

const item = (
    overrides: Partial<DeliverToThreadRequestItem> = {},
): DeliverToThreadRequestItem => ({
    id: "del-req-1",
    kind: "deliver_to_thread",
    grant_id: "11111111-1111-4111-8111-111111111111",
    grant_label: "Deal Room",
    embed_kind: "document",
    url: "https://alpha.pub.example.test/",
    host: "alpha.pub.example.test",
    title: "Board Memo",
    is_own_publication: true,
    version_n: 7,
    living: false,
    access: "open",
    purpose: "Share the board memo with the team.",
    ...overrides,
});

const request = (overrides: Partial<DeliverToThreadRequestItem> = {}) => ({
    type: "ask_inputs" as const,
    event_id: "ask-deliver-1",
    items: [item(overrides)],
});

beforeEach(() => {
    vi.clearAllMocks();
    api.deliverToAgentThread.mockResolvedValue({
        deliveryId: "delivery-uuid-1",
        state: "queued",
        eventId: null,
        refusalCode: null,
        duplicate: false,
    });
});

describe("AskInputPopup deliver_to_thread requests", () => {
    it("renders thread label, kind, title, own-publication host text, and optional purpose", () => {
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={request()}
                onSubmit={vi.fn()}
            />,
        );
        expect(screen.getByText("Send this item to your thread?")).toBeInTheDocument();
        expect(screen.getByText("Thread: Deal Room")).toBeInTheDocument();
        expect(screen.getByText("Document · Version 7")).toBeInTheDocument();
        expect(screen.getByText("Board Memo")).toBeInTheDocument();
        expect(screen.getByText("Your published link")).toBeInTheDocument();
        expect(
            screen.getByText("Share the board memo with the team."),
        ).toBeInTheDocument();
        expect(screen.queryByText(/Living link:/)).toBeNull();
        expect(screen.getByRole("button", { name: "Allow" })).toHaveAttribute(
            "type",
            "button",
        );
        expect(screen.getByRole("button", { name: "Decline" })).toHaveAttribute(
            "type",
            "button",
        );
    });

    it("falls back to host as title and external host when not an own publication", () => {
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={request({
                    embed_kind: "external",
                    is_own_publication: false,
                    title: null,
                    url: "https://example.org/files/report.pdf",
                    host: "example.org",
                    version_n: null,
                    purpose: "",
                })}
                onSubmit={vi.fn()}
            />,
        );
        expect(screen.getByText("External link")).toBeInTheDocument();
        expect(screen.getAllByText("example.org")).toHaveLength(2);
    });

    it("shows the living-link warning with freeze guidance when living is true", () => {
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={request({ living: true })}
                onSubmit={vi.fn()}
            />,
        );
        expect(
            screen.getByText(/Living link: later edits to this document will be visible to everyone in the thread/i),
        ).toBeInTheDocument();
        expect(
            screen.getByText(/freeze or publish a fixed version first/i),
        ).toBeInTheDocument();
    });

    it("calls deliverToAgentThread with idempotent txnId on Allow and submits Sent to thread", async () => {
        const onSubmit = vi.fn();
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={request()}
                onSubmit={onSubmit}
            />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Allow" }));

        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        expect(api.deliverToAgentThread).toHaveBeenCalledWith(
            "11111111-1111-4111-8111-111111111111",
            {
                txnId: "del-req-1",
                kind: "document",
                url: "https://alpha.pub.example.test/",
            },
        );
        const [response, content] = onSubmit.mock.calls[0]!;
        expect(response.responses).toEqual([
            {
                id: "del-req-1",
                kind: "deliver_to_thread",
                decision: "allow",
                delivery_id: "delivery-uuid-1",
            },
        ]);
        expect(content).toContain("Sent to thread");
        expect(JSON.stringify(onSubmit.mock.calls[0])).not.toContain(
            "alpha.pub.example.test",
        );
    });

    it("includes validated title when delivering an external link", async () => {
        const onSubmit = vi.fn();
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={request({
                    embed_kind: "external",
                    is_own_publication: false,
                    url: "https://example.org/brief.pdf",
                    host: "example.org",
                    title: "External Brief",
                    version_n: null,
                })}
                onSubmit={onSubmit}
            />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Allow" }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        expect(api.deliverToAgentThread).toHaveBeenCalledWith(
            "11111111-1111-4111-8111-111111111111",
            {
                txnId: "del-req-1",
                kind: "external",
                url: "https://example.org/brief.pdf",
                title: "External Brief",
            },
        );
    });

    it("submits Declined without calling the delivery API when Decline is clicked", async () => {
        const onSubmit = vi.fn();
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={request()}
                onSubmit={onSubmit}
            />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Decline" }));

        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        expect(api.deliverToAgentThread).not.toHaveBeenCalled();
        expect(onSubmit.mock.calls[0]![0].responses).toEqual([
            {
                id: "del-req-1",
                kind: "deliver_to_thread",
                decision: "decline",
                skipped: true,
            },
        ]);
        expect(onSubmit.mock.calls[0]![1]).toContain("Declined");
    });

    it("renders bg-red-50 text-red-700 alert on error without leaking raw backend messages", async () => {
        api.deliverToAgentThread.mockRejectedValueOnce(
            new MikeApiError({
                status: 403,
                code: "grant_revoked",
                message: "internal sql details",
            }),
        );
        const onSubmit = vi.fn();
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={request()}
                onSubmit={onSubmit}
            />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Allow" }));

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveClass("bg-red-50", "text-red-700");
        expect(alert).toHaveTextContent("This thread grant has been revoked.");
        expect(alert).not.toHaveTextContent("internal sql details");
        expect(onSubmit).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();
    });

    it("waits for remaining items in a multi-item ask_inputs prompt and shows Sent to thread", async () => {
        const onSubmit = vi.fn();
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={{
                    type: "ask_inputs",
                    event_id: "ask-multi",
                    items: [
                        item(),
                        { id: "q1", kind: "text", question: "Any note?" },
                    ],
                }}
                onSubmit={onSubmit}
            />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Allow" }));
        await waitFor(() => expect(api.deliverToAgentThread).toHaveBeenCalled());
        expect(onSubmit).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Send to thread" }));
        expect(screen.getByText("Sent to thread")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Question" }));
        fireEvent.change(screen.getByRole("textbox"), {
            target: { value: "Looks good" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        expect(onSubmit.mock.calls[0]![0].responses).toEqual([
            {
                id: "del-req-1",
                kind: "deliver_to_thread",
                decision: "allow",
                delivery_id: "delivery-uuid-1",
            },
            {
                id: "q1",
                kind: "text",
                question: "Any note?",
                answer: "Looks good",
            },
        ]);
    });
});

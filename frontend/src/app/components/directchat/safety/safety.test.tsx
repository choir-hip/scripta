import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { MikeApiError } from "@/app/lib/mikeApi";
import { BlockedUsersModal } from "./BlockedUsersModal";
import { ReportModal, type ReportModalProps } from "./ReportModal";
import { ShareContextModal } from "./ShareContextModal";
import { TermsAcceptanceGate } from "./TermsAcceptanceGate";

describe("TermsAcceptanceGate", () => {
    it("renders loading skeleton before terms status resolves", () => {
        render(
            <TermsAcceptanceGate
                loading={true}
                termsVersion={null}
                error={null}
                onAccept={vi.fn()}
            />,
        );
        expect(
            screen.getByRole("status", { name: "Checking terms of use" }),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: "Accept and continue" }),
        ).toBeNull();
    });

    it("links to /terms and /privacy, requires checkbox before accepting, and submits", async () => {
        const user = userEvent.setup();
        const onAccept = vi.fn(async () => undefined);
        render(
            <TermsAcceptanceGate
                loading={false}
                termsVersion="2026-12-13"
                error={null}
                onAccept={onAccept}
            />,
        );

        expect(screen.getByRole("link", { name: "Terms of Use" })).toHaveAttribute(
            "href",
            "/terms",
        );
        expect(
            screen.getByRole("link", { name: "Privacy Policy" }),
        ).toHaveAttribute("href", "/privacy");

        const checkbox = screen.getByRole("checkbox");
        const button = screen.getByRole("button", {
            name: "Accept and continue",
        });
        expect(checkbox).not.toBeChecked();
        expect(button).toBeDisabled();

        await user.click(checkbox);
        expect(button).toBeEnabled();
        await user.click(button);
        expect(onAccept).toHaveBeenCalledTimes(1);
    });

    it("renders high-contrast error banner and Try again when terms failed to load", async () => {
        const user = userEvent.setup();
        const onRetry = vi.fn();
        render(
            <TermsAcceptanceGate
                loading={false}
                termsVersion={null}
                error="Could not verify Terms of Use acceptance."
                onAccept={vi.fn()}
                onRetry={onRetry}
            />,
        );

        const alert = screen.getByRole("alert");
        expect(alert).toHaveClass("bg-red-50", "text-red-700");
        expect(alert).toHaveTextContent(
            "Could not verify Terms of Use acceptance.",
        );
        await user.click(screen.getByRole("button", { name: "Try again" }));
        expect(onRetry).toHaveBeenCalledTimes(1);
    });
});

describe("ReportModal", () => {
    it("defaults franked payload opt-in to OFF for message reports and attaches ONLY when checked", async () => {
        const user = userEvent.setup();
        const onSubmitReport = vi.fn<ReportModalProps["onSubmitReport"]>(
            async () => ({
                id: "rep-1",
                targetKind: "message" as const,
                reason: "spam" as const,
                status: "open" as const,
                reviewQueue: "operator-safety",
                createdAt: "2026-12-13T00:00:00.000Z",
            }),
        );

        const { rerender } = render(
            <ReportModal
                open={true}
                target={{
                    targetKind: "message",
                    roomId: "!r1:home.example",
                    eventId: "$ev1",
                    reportedMatrixUserId: "@bob:other.example",
                    reportedDisplayName: "Bob",
                    frankedContent: { body: "Sensitive message body" },
                }}
                onClose={vi.fn()}
                onSubmitReport={onSubmitReport}
            />,
        );

        const optInCheckbox = screen.getByRole("checkbox");
        expect(optInCheckbox).not.toBeChecked();

        await user.selectOptions(screen.getByLabelText("Reason"), "spam");
        await user.type(
            screen.getByLabelText("Additional details (optional)"),
            "Unsolicited link",
        );
        await user.click(screen.getByRole("button", { name: "Submit report" }));

        await waitFor(() =>
            expect(
                screen.getByText("Report submitted for human review."),
            ).toBeInTheDocument(),
        );
        expect(onSubmitReport).toHaveBeenCalledTimes(1);
        expect(onSubmitReport.mock.calls[0]?.[0]).toEqual({
            targetKind: "message",
            roomId: "!r1:home.example",
            eventId: "$ev1",
            reportedMatrixUserId: "@bob:other.example",
            reportedServerName: "other.example",
            reason: "spam",
            details: "Unsolicited link",
        });
        expect(onSubmitReport.mock.calls[0]?.[0]).not.toHaveProperty(
            "frankedPayload",
        );

        // Re-open fresh modal and explicitly opt in to franked payload
        onSubmitReport.mockClear();
        rerender(
            <ReportModal
                open={false}
                target={null}
                onClose={vi.fn()}
                onSubmitReport={onSubmitReport}
            />,
        );
        rerender(
            <ReportModal
                open={true}
                target={{
                    targetKind: "embed",
                    roomId: "!r1:home.example",
                    eventId: "$embed1",
                    reportedMatrixUserId: "@agent1:home.example",
                    frankedContent: {
                        embedUrl: "https://evil.example/payload.html",
                        embedTitle: "Bad Embed",
                        embedKind: "external",
                    },
                }}
                onClose={vi.fn()}
                onSubmitReport={onSubmitReport}
            />,
        );

        const optIn2 = screen.getByRole("checkbox");
        expect(optIn2).not.toBeChecked();
        await user.click(optIn2);
        await user.click(screen.getByRole("button", { name: "Submit report" }));

        await waitFor(() =>
            expect(onSubmitReport).toHaveBeenCalledTimes(1),
        );
        expect(onSubmitReport.mock.calls[0]?.[0]).toMatchObject({
            targetKind: "embed",
            roomId: "!r1:home.example",
            eventId: "$embed1",
            frankedPayload: {
                embedUrl: "https://evil.example/payload.html",
                embedTitle: "Bad Embed",
                embedKind: "external",
            },
        });
    });

    it("supports user target without franked checkbox and displays dark-mode-safe error alert on failure", async () => {
        const user = userEvent.setup();
        const onSubmitReport = vi.fn(async () => {
            throw new MikeApiError({
                status: 500,
                code: "internal",
                message: "Something went wrong. Please try again.",
            });
        });

        render(
            <ReportModal
                open={true}
                target={{
                    targetKind: "user",
                    roomId: "!r1:home.example",
                    reportedMatrixUserId: "@bob:other.example",
                    reportedDisplayName: "Bob",
                }}
                onClose={vi.fn()}
                onSubmitReport={onSubmitReport}
            />,
        );

        expect(screen.queryByRole("checkbox")).toBeNull();
        await user.click(screen.getByRole("button", { name: "Submit report" }));

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveClass("bg-red-50", "text-red-700");
        expect(alert).toHaveTextContent(
            "Could not submit your report right now. Please try again.",
        );
    });
});

describe("BlockedUsersModal", () => {
    it("renders loading skeleton, empty state, and unblocks user/server entries", async () => {
        const user = userEvent.setup();
        const onUnblock = vi.fn(async () => undefined);

        const { rerender } = render(
            <BlockedUsersModal
                open={true}
                onClose={vi.fn()}
                blocks={[]}
                loading={true}
                onUnblock={onUnblock}
            />,
        );
        expect(
            screen.getByRole("status", {
                name: "Loading blocked users and servers",
            }),
        ).toBeInTheDocument();

        rerender(
            <BlockedUsersModal
                open={true}
                onClose={vi.fn()}
                blocks={[]}
                loading={false}
                onUnblock={onUnblock}
            />,
        );
        expect(
            screen.getByText("No blocked users or servers"),
        ).toBeInTheDocument();

        rerender(
            <BlockedUsersModal
                open={true}
                onClose={vi.fn()}
                blocks={[
                    {
                        id: "blk-1",
                        blockKind: "user",
                        target: "@bob:very-long-domain.example.org",
                        createdAt: "2026-12-13T00:00:00.000Z",
                    },
                    {
                        id: "blk-2",
                        blockKind: "server",
                        target: "evil.example.org",
                        createdAt: "2026-12-13T00:01:00.000Z",
                    },
                ]}
                loading={false}
                onUnblock={onUnblock}
            />,
        );

        expect(
            screen.getByText("@bob:very-long-domain.example.org"),
        ).toHaveClass("[overflow-wrap:anywhere]");
        expect(screen.getByText("evil.example.org")).toBeInTheDocument();

        const unblockButtons = screen.getAllByRole("button", {
            name: "Unblock",
        });
        await user.click(unblockButtons[0]!);
        expect(onUnblock).toHaveBeenCalledWith("blk-1");
    });
});

describe("ShareContextModal", () => {
    it("copies text and posts visible room notice on confirm, and does nothing on Cancel", async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();
        const onCopyText = vi.fn(async () => undefined);
        const onSendRoomNotice = vi.fn(() => ({ ok: true as const, key: "k1" }));

        const { rerender } = render(
            <ShareContextModal
                open={true}
                target={{
                    sender: "@bob:other.example",
                    senderDisplayName: "Bob",
                    body: "Important contract clause",
                }}
                onClose={onClose}
                onCopyText={onCopyText}
                onSendRoomNotice={onSendRoomNotice}
            />,
        );

        expect(
            screen.getByText(/will also post a visible notice in this room/i),
        ).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onCopyText).not.toHaveBeenCalled();
        expect(onSendRoomNotice).not.toHaveBeenCalled();

        onClose.mockClear();
        rerender(
            <ShareContextModal
                open={true}
                target={{
                    sender: "@bob:other.example",
                    senderDisplayName: "Bob",
                    body: "Important contract clause",
                }}
                onClose={onClose}
                onCopyText={onCopyText}
                onSendRoomNotice={onSendRoomNotice}
            />,
        );

        await user.click(
            screen.getByRole("button", { name: "Copy & post room notice" }),
        );
        expect(onCopyText).toHaveBeenCalledWith("Important contract clause");
        expect(onSendRoomNotice).toHaveBeenCalledWith(
            "Shared a message from this room to their private assistant.",
        );
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("does not post a room notice when clipboard copy fails", async () => {
        const user = userEvent.setup();
        const onSendRoomNotice = vi.fn(() => ({ ok: true as const, key: "k1" }));
        render(
            <ShareContextModal
                open={true}
                target={{
                    sender: "@bob:other.example",
                    senderDisplayName: null,
                    body: "Context",
                }}
                onClose={vi.fn()}
                onCopyText={async () => {
                    throw new Error("denied");
                }}
                onSendRoomNotice={onSendRoomNotice}
            />,
        );

        await user.click(
            screen.getByRole("button", { name: "Copy & post room notice" }),
        );
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveClass("bg-red-50", "text-red-700");
        expect(onSendRoomNotice).not.toHaveBeenCalled();
    });
});

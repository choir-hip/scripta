import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CorpusPublishRequestItem } from "@mike/contracts";

const api = vi.hoisted(() => ({ publishDocumentToCorpus: vi.fn() }));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    ...api,
}));

import { MikeApiError } from "@/app/lib/mikeApi";
import { AskInputPopup } from "./AskInputPopup";

const sha = "a".repeat(64);

const item = (
    overrides: Partial<CorpusPublishRequestItem> = {},
): CorpusPublishRequestItem => ({
    id: "corpus-req-1",
    kind: "corpus_publish",
    document_id: "doc-1",
    version_id: "v3",
    filename: "Retention Field Note.md",
    title: "Retention field note",
    content_sha256: sha,
    purpose: "Add the retention note to the shared corpus.",
    ...overrides,
});

const request = (overrides: Partial<CorpusPublishRequestItem> = {}) => ({
    type: "ask_inputs" as const,
    event_id: "ask-corpus-1",
    items: [item(overrides)],
});

const receipt = {
    publication: {
        publication_id: "pub-1",
        publication_version_id: "pub-1-v1",
        route_path: "/pub/texture/retention-field-note-abc",
        content_hash: sha,
        retrieval_source_id: "src-1",
        retrieval_span_ids: ["obj:choir.retrieval_span:owner:key-1"],
        citation_ids: ["cite-1"],
        state: "published",
    },
    source: {
        document_id: "doc-1",
        version_id: "v3",
        title: "Retention field note",
        content_sha256: sha,
        source_doc_id: "scripta:doc-1",
        source_revision_id: "scripta:v3",
    },
};

beforeEach(() => {
    vi.clearAllMocks();
    api.publishDocumentToCorpus.mockResolvedValue(receipt);
});

describe("AskInputPopup corpus_publish consent requests", () => {
    it("shows the exact version, title, hash and purpose, disabled until explicit consent is checked", async () => {
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={request()}
                onSubmit={vi.fn()}
            />,
        );
        expect(
            screen.getByText("Publish this to the public Choir corpus?"),
        ).toBeInTheDocument();
        expect(screen.getByText("Retention Field Note.md")).toBeInTheDocument();
        expect(screen.getByText("Retention field note")).toBeInTheDocument();
        expect(screen.getByText(sha)).toBeInTheDocument();
        expect(
            screen.getByText("Add the retention note to the shared corpus."),
        ).toBeInTheDocument();
        const submit = screen.getByRole("button", { name: "Publish to corpus" });
        expect(submit).toBeDisabled();
        const consent = screen.getByRole("checkbox", {
            name: /I own this document and consent to publish this exact version to the public Choir corpus/i,
        });
        expect(consent).not.toBeChecked();
        await userEvent.click(consent);
        expect(consent).toBeChecked();
        expect(submit).toBeEnabled();
    });

    it("submits the publication receipt id and content only after explicit consent", async () => {
        const onSubmit = vi.fn();
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={request()}
                onSubmit={onSubmit}
            />,
        );
        await userEvent.click(
            screen.getByRole("checkbox", { name: /I own this document/i }),
        );
        await userEvent.click(
            screen.getByRole("button", { name: "Publish to corpus" }),
        );
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        expect(api.publishDocumentToCorpus).toHaveBeenCalledWith({
            document_id: "doc-1",
            version_id: "v3",
            title: "Retention field note",
            consent: {
                granted: true,
                audience: "public",
                scope: "document",
                content_sha256: sha,
            },
        });
        expect(onSubmit.mock.calls[0]![0].responses).toEqual([
            {
                id: "corpus-req-1",
                kind: "corpus_publish",
                publication_id: "pub-1",
            },
        ]);
        expect(onSubmit.mock.calls[0]![1]).toContain(
            'Published "Retention Field Note.md" to the public Choir corpus (publication pub-1).',
        );
    });

    it("submits Declined without calling the API when declined", async () => {
        const onSubmit = vi.fn();
        render(
            <AskInputPopup
                assistantMessageId="m1"
                event={request()}
                onSubmit={onSubmit}
            />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Don't publish" }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        expect(api.publishDocumentToCorpus).not.toHaveBeenCalled();
        expect(onSubmit.mock.calls[0]![0].responses).toEqual([
            { id: "corpus-req-1", kind: "corpus_publish", skipped: true },
        ]);
        expect(onSubmit.mock.calls[0]![1]).toContain(
            'Did not publish "Retention Field Note.md" to the Choir corpus.',
        );
    });

    it("maps a changed-document conflict to a clear error without submitting or leaking raw text", async () => {
        api.publishDocumentToCorpus.mockRejectedValueOnce(
            new MikeApiError({
                status: 409,
                code: "corpus_content_changed",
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
        await userEvent.click(
            screen.getByRole("checkbox", { name: /I own this document/i }),
        );
        await userEvent.click(
            screen.getByRole("button", { name: "Publish to corpus" }),
        );
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "The document changed since this request was prepared. Ask the assistant to prepare it again.",
        );
        expect(alert).not.toHaveTextContent("internal sql details");
        expect(onSubmit).not.toHaveBeenCalled();
    });

    it("waits for another item in a multi-item prompt after publishing", async () => {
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
        await userEvent.click(
            screen.getByRole("checkbox", { name: /I own this document/i }),
        );
        await userEvent.click(
            screen.getByRole("button", { name: "Publish to corpus" }),
        );
        await waitFor(() =>
            expect(api.publishDocumentToCorpus).toHaveBeenCalledTimes(1),
        );
        expect(onSubmit).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Publish corpus" }));
        expect(
            screen.getByText("Published to the Choir corpus"),
        ).toBeInTheDocument();
        expect(
            screen.getByText("/pub/texture/retention-field-note-abc"),
        ).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Question" }));
        fireEvent.change(screen.getByRole("textbox"), {
            target: { value: "Looks good" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        expect(onSubmit.mock.calls[0]![0].responses).toEqual([
            {
                id: "corpus-req-1",
                kind: "corpus_publish",
                publication_id: "pub-1",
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

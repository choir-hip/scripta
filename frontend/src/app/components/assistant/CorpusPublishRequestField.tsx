"use client";

import { useId, useState } from "react";
import { Check, Globe2 } from "lucide-react";
import type {
    AskInputItem,
    CorpusPublicationReceipt,
} from "@mike/contracts";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TABLE_CHECKBOX_CLASS } from "@/app/components/shared/TablePrimitive";
import { publishDocumentToCorpus } from "@/app/lib/mikeApi";
import { knownErrorCodeMessage } from "@/app/lib/userFacingError";

type CorpusPublishRequestItem = Extract<
    AskInputItem,
    { kind: "corpus_publish" }
>;

const CORPUS_PUBLISH_ERRORS: Record<string, string> = {
    corpus_consent_required:
        "Explicit consent is required to publish this document to the corpus.",
    corpus_consent_principal:
        "Only the signed-in owner can consent to publish this document.",
    corpus_consent_scope:
        "Corpus consent must cover this document and make it public in the corpus.",
    corpus_consent_stale:
        "That consent expired. Review the document and confirm again.",
    corpus_consent_invalid:
        "The consent confirmation was incomplete. Please try again.",
    corpus_content_changed:
        "The document changed since this request was prepared. Ask the assistant to prepare it again.",
    corpus_unsupported_type:
        "Only text, Markdown and HTML documents can be published to the corpus yet.",
    corpus_document_too_large:
        "This document is too large to publish to the corpus (limit 2 MB).",
    corpus_document_empty: "This document has no text to publish.",
    corpus_not_owner:
        "Only the document's owner can publish it to the corpus.",
    corpus_publish_unconfigured: "Choir corpus publishing is not configured.",
    corpus_publish_content_mismatch:
        "Choir returned a receipt for different content. Nothing was recorded.",
};

/**
 * Explicit consent form for `publish_to_corpus`: shows the document version,
 * title, filename and content hash the owner is being asked to publish to the
 * public Choir corpus. Nothing is sent until they tick the consent checkbox.
 */
export function CorpusPublishRequestField({
    item,
    published,
    disabled,
    onPublished,
    onDecline,
}: {
    item: CorpusPublishRequestItem;
    published?: CorpusPublicationReceipt;
    disabled?: boolean;
    onPublished: (receipt: CorpusPublicationReceipt) => void;
    onDecline?: () => void;
}) {
    const [consented, setConsented] = useState(false);
    const [publishing, setPublishing] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const formId = useId();
    const checkboxId = useId();
    const purpose = item.purpose.trim();
    const ready = consented && !publishing && !disabled;

    const publish = async () => {
        if (!ready) return;
        setPublishing(true);
        setError(null);
        try {
            const receipt = await publishDocumentToCorpus({
                document_id: item.document_id,
                version_id: item.version_id,
                title: item.title,
                consent: {
                    granted: true,
                    audience: "public",
                    scope: "document",
                    content_sha256: item.content_sha256,
                },
            });
            onPublished(receipt);
        } catch (failure) {
            setError(
                knownErrorCodeMessage(
                    failure,
                    CORPUS_PUBLISH_ERRORS,
                    "Could not publish this document to the Choir corpus. Please try again.",
                ),
            );
        } finally {
            setPublishing(false);
        }
    };

    return (
        <div className="space-y-3 font-sans text-sm">
            <div className="space-y-1.5 rounded-lg bg-gray-100/70 px-3 py-2.5">
                <div className="flex items-start gap-2 text-xs text-gray-500">
                    <Globe2
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-500"
                        aria-hidden
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">
                            {item.filename}
                        </p>
                        <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                            {item.title}
                        </p>
                    </div>
                </div>
                <p className="text-xs text-gray-600 [overflow-wrap:anywhere]">
                    Content SHA-256:{" "}
                    <span className="font-mono text-[10px] [overflow-wrap:anywhere]">
                        {item.content_sha256}
                    </span>
                </p>
                {purpose && (
                    <p className="text-xs text-gray-600 [overflow-wrap:anywhere]">
                        {purpose}
                    </p>
                )}
            </div>

            {published ? (
                <section aria-label="Published to Choir corpus" className="space-y-1.5">
                    <p className="flex items-center gap-1.5 text-gray-700">
                        <Check className="h-3.5 w-3.5" aria-hidden />
                        Published to the Choir corpus
                    </p>
                    <p className="text-xs text-gray-700 [overflow-wrap:anywhere]">
                        {published.publication.route_path}
                    </p>
                    <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">
                        Publication{" "}
                        {published.publication.publication_version_id}
                    </p>
                </section>
            ) : (
                <>
                    <p className="text-xs leading-relaxed text-gray-600 [overflow-wrap:anywhere]">
                        Publishing makes a frozen copy of this version public
                        in the shared Choir corpus, where it can be indexed,
                        searched and cited by others. Private computer files are
                        not included.
                    </p>
                    <form
                        id={formId}
                        className="space-y-3"
                        onSubmit={(event) => {
                            event.preventDefault();
                            void publish();
                        }}
                    >
                        <label
                            htmlFor={checkboxId}
                            className="flex cursor-pointer items-start gap-2 text-xs text-gray-700"
                        >
                            <input
                                id={checkboxId}
                                type="checkbox"
                                checked={consented}
                                onChange={(event) =>
                                    setConsented(event.target.checked)
                                }
                                disabled={disabled || publishing}
                                className={`${TABLE_CHECKBOX_CLASS} mt-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400`}
                            />
                            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                                I own this document and consent to publish this
                                exact version to the public Choir corpus.
                            </span>
                        </label>
                        {error && (
                            <p
                                role="alert"
                                className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 [overflow-wrap:anywhere]"
                            >
                                {error}
                            </p>
                        )}
                    </form>
                </>
            )}

            {!published && (
                <div className="flex items-center justify-end gap-3">
                    {onDecline && (
                        <button
                            type="button"
                            onClick={onDecline}
                            disabled={disabled || publishing}
                            className="rounded px-1 font-sans text-xs text-gray-500 transition-colors hover:text-gray-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400 disabled:opacity-40"
                        >
                            Don&apos;t publish
                        </button>
                    )}
                    <PillButtonUI
                        tone="black"
                        size="xs"
                        type="submit"
                        form={formId}
                        disabled={!ready}
                        loading={publishing}
                        className="max-w-full font-sans"
                    >
                        Publish to corpus
                    </PillButtonUI>
                </div>
            )}
        </div>
    );
}

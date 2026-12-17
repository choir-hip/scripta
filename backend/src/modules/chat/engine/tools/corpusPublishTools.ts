// publish_to_corpus (CORPUS_PUBLISH_TOOLS in toolSchemas.ts): the assistant asks
// the owner to publish a frozen Scripta document version to the public Choir
// corpus (Mission 22 E4). It only proposes; the turn pauses on a consent form
// showing the exact version and content hash. Nothing is handed off unless the
// person explicitly confirms there.

import crypto from "node:crypto";
import type { CorpusPublishRequestItem } from "@mike/contracts";
import type { Db } from "../../../../lib/db";
import { prepareScriptaDocumentForCorpus } from "../../../choir/choir.service";

export const PUBLISH_TO_CORPUS_TOOL_NAME = "publish_to_corpus";

const REFUSAL: Record<string, string> = {
  corpus_unsupported_type: "Only text, Markdown and HTML documents can be published to the corpus yet.",
  corpus_document_too_large: "This document is too large to publish to the corpus (limit 2 MB).",
  corpus_document_empty: "This document has no text to publish.",
  corpus_not_owner: "Only the document's owner can publish it to the corpus.",
  corpus_unreadable: "The document could not be read.",
};

export async function runPublishToCorpusTool(input: {
  db: Db;
  args: Record<string, unknown>;
  userId: string;
  userEmail?: string | null;
  /** The document the model named, resolved from its label. */
  document: { document_id: string; version_id?: string | null } | null;
  canAsk: boolean;
}): Promise<{ content: string; item?: CorpusPublishRequestItem }> {
  const fail = (error: string) => ({ content: JSON.stringify({ ok: false, error }) });
  if (!input.canAsk) {
    return fail("This conversation cannot pause for the person. Ask them to publish from the document viewer.");
  }
  if (!input.document) return fail("doc_id must name a document in this conversation.");
  const prepared = await prepareScriptaDocumentForCorpus(input.db, {
    userId: input.userId,
    userEmail: input.userEmail ?? null,
    documentId: input.document.document_id,
    versionId: input.document.version_id ?? null,
    title: typeof input.args.title === "string" ? input.args.title.trim() : undefined,
  });
  if (!prepared.ok) {
    if (prepared.kind === "error") return fail("The document could not be prepared for corpus publication.");
    return fail((prepared.code && REFUSAL[prepared.code]) || prepared.detail);
  }
  const preparedDoc = prepared.data;
  const item: CorpusPublishRequestItem = {
    id: crypto.randomUUID(),
    kind: "corpus_publish",
    document_id: preparedDoc.document_id,
    version_id: preparedDoc.version_id,
    filename: preparedDoc.filename,
    title: preparedDoc.title,
    content_sha256: preparedDoc.content_sha256,
    purpose: typeof input.args.purpose === "string" ? input.args.purpose.trim().slice(0, 300) : "",
  };
  return {
    content: JSON.stringify({
      ok: false,
      status: "awaiting_user",
      message:
        "The person has been shown a form to publish this exact document version to the public Choir corpus. Nothing is published yet: only an explicit confirmation from them grants consent, and their answer, with the publication route and id if they publish, arrives in the next message.",
    }),
    item,
  };
}

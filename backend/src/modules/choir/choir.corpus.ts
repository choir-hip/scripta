// Mission 22 E4: the consent-gated handoff from a Scripta document version to
// the shared Choir corpus. Scripta owns the document and the user's explicit
// publication consent; Choir owns the public route, retrieval spans, citations
// and index. Nothing is handed off unless the consent names the current
// version's exact content hash and the signed-in user granted it.

import crypto from "node:crypto";
import type { Db } from "../../lib/db";
import { loadActiveVersion, type ActiveVersion } from "../../lib/documentVersions";
import { can } from "../../lib/permissions";
import { downloadFile } from "../../lib/storage";
import { stripHtmlToText } from "../../lib/search/engine";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import { ensureDocumentAccess } from "../documents/documents.service";
import { resolveChoirIdentityCredential } from "./choir.connections";

export const CORPUS_PUBLICATION_SCHEMA = "choir.corpus_publication_handoff.v1";
const MAX_CORPUS_CONTENT_BYTES = 2 * 1024 * 1024;
const CONSENT_MAX_AGE_MS = 60 * 60_000;

/**
 * Binds an explicit browser confirmation to the signed-in Scripta owner and
 * the server's current time. Principal and timestamp fields from the client
 * are ignored, so a caller cannot consent on another user's behalf or backdate
 * consent freshness.
 */
export function bindCorpusConsentToSession(
  rawConsent: unknown,
  userId: string,
  now: Date,
): unknown {
  if (!rawConsent || typeof rawConsent !== "object" || Array.isArray(rawConsent)) {
    return rawConsent;
  }
  const consent = rawConsent as Record<string, unknown>;
  if (consent.granted !== true) return rawConsent;
  return {
    granted: true,
    granted_by: userId,
    granted_at: now.toISOString(),
    audience: consent.audience,
    scope: consent.scope,
    content_sha256: consent.content_sha256,
  };
}

/** Whether Scripta is configured to hand documents to the Choir corpus. */
export function choirCorpusPublishConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CHOIR_CORPUS_PUBLISH_URL ?? "").trim().length > 0;
}

export type CorpusPublicationConsent = {
  granted: true;
  granted_by: string;
  granted_at: string;
  audience: "public";
  scope: "document";
  content_sha256: string;
};

export type ChoirCorpusPublicationRequest = {
  schema: typeof CORPUS_PUBLICATION_SCHEMA;
  source_doc_id: string;
  source_revision_id: string;
  revision_number: number;
  title: string;
  content: string;
  content_sha256: string;
  consent: CorpusPublicationConsent;
  metadata: {
    source_kind: "scripta_document";
    document_id: string;
    version_id: string;
    filename: string;
    project_id: string | null;
    provenance: {
      origin: "scripta";
      user_id: string;
      extracted_at: string;
    };
  };
};

export type ChoirCorpusPublicationResponse = {
  publication_id: string;
  publication_version_id: string;
  route_path: string;
  content_hash: string;
  retrieval_source_id?: string;
  retrieval_span_ids?: string[];
  citation_ids?: string[];
  consent_id?: string;
  state?: string;
  replayed?: boolean;
};

export type PublishScriptaDocumentInput = {
  userId: string;
  userEmail?: string | null;
  documentId: string;
  versionId?: string | null;
  title?: unknown;
  consent?: unknown;
};

export type CorpusPublicationRecord = {
  scripta_user_id: string;
  document_id: string;
  version_id: string;
  title: string;
  content_sha256: string;
  publication_id: string;
  publication_version_id: string;
  route_path: string;
  retrieval_source_id: string | null;
  retrieval_span_ids: string[];
  citation_ids: string[];
  state: string | null;
  replayed: boolean;
  consent_audience: "public";
  consent_scope: "document";
};

export type StoredCorpusPublication = {
  scripta_user_id: string;
  document_id: string;
  version_id: string;
  content_sha256: string;
  publication_id: string;
  publication_version_id: string;
  route_path: string;
};

export type PreparedCorpusDocument = {
  document_id: string;
  version_id: string;
  revision_number: number;
  title: string;
  filename: string;
  project_id: string | null;
  content: string;
  content_sha256: string;
};

export type CorpusPublishDeps = {
  access?: typeof ensureDocumentAccess;
  loadVersion?: (documentId: string, db: Db, versionId?: string | null) => Promise<ActiveVersion | null>;
  download?: (storagePath: string) => Promise<ArrayBuffer | null>;
  fetch?: typeof fetch;
  now?: () => Date;
  endpoint?: string;
  recordPublication?: (db: Db, row: CorpusPublicationRecord) => Promise<void>;
  choirCredential?: (db: Db, userId: string) => Promise<{ host: string; choirUserId: string; apiKey: string } | null>;
};

const sha256 = (text: string) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

function cleanTitle(value: unknown, fallback: string): string | null {
  const raw = typeof value === "string" && value.trim() ? value.trim() : fallback;
  const title = raw.replace(/\s+/g, " ").trim();
  if (!title || title.length > 200) return null;
  return title;
}

function documentText(raw: ArrayBuffer, fileType: string): ServiceResult<string> {
  const bytes = Buffer.from(raw);
  if (bytes.byteLength > MAX_CORPUS_CONTENT_BYTES) {
    return failure("validation", "This document is too large to publish to the corpus (limit 2 MB).", "corpus_document_too_large");
  }
  const type = (fileType || "").toLowerCase().replace(/^\./, "");
  let text: string;
  if (type === "txt" || type === "text" || type === "md" || type === "markdown") {
    text = bytes.toString("utf8");
  } else if (type === "html" || type === "htm") {
    text = stripHtmlToText(bytes.toString("utf8"));
  } else {
    return failure("validation", "Only text, Markdown and HTML documents can be handed to the corpus yet.", "corpus_unsupported_type");
  }
  if (!text.trim()) return failure("validation", "This document has no text to publish.", "corpus_document_empty");
  return ok(text);
}

function parseConsent(raw: unknown): { ok: true; consent: CorpusPublicationConsent } | { ok: false; detail: string; code: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, detail: "Explicit publication consent is required.", code: "corpus_consent_required" };
  }
  const c = raw as Record<string, unknown>;
  if (c.granted !== true) {
    return { ok: false, detail: "Explicit publication consent is required.", code: "corpus_consent_required" };
  }
  if (c.audience !== "public" || c.scope !== "document") {
    return { ok: false, detail: "Corpus publication consent must cover this document and make it public in the corpus.", code: "corpus_consent_scope" };
  }
  const by = typeof c.granted_by === "string" ? c.granted_by.trim() : "";
  const at = typeof c.granted_at === "string" ? c.granted_at.trim() : "";
  const hash = typeof c.content_sha256 === "string" ? c.content_sha256.trim().toLowerCase() : "";
  if (!by || !at || !/^[0-9a-f]{64}$/.test(hash)) {
    return { ok: false, detail: "Publication consent is incomplete.", code: "corpus_consent_invalid" };
  }
  return {
    ok: true,
    consent: { granted: true, granted_by: by, granted_at: at, audience: "public", scope: "document", content_sha256: hash },
  };
}

function parsePublicationResponse(raw: unknown): ChoirCorpusPublicationResponse | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const required = ["publication_id", "publication_version_id", "route_path", "content_hash"];
  if (required.some((key) => typeof r[key] !== "string" || !(r[key] as string).trim())) return null;
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : undefined;
  return {
    publication_id: r.publication_id as string,
    publication_version_id: r.publication_version_id as string,
    route_path: r.route_path as string,
    content_hash: r.content_hash as string,
    ...(typeof r.retrieval_source_id === "string" ? { retrieval_source_id: r.retrieval_source_id } : {}),
    ...(strings(r.retrieval_span_ids) ? { retrieval_span_ids: strings(r.retrieval_span_ids) } : {}),
    ...(strings(r.citation_ids) ? { citation_ids: strings(r.citation_ids) } : {}),
    ...(typeof r.consent_id === "string" ? { consent_id: r.consent_id } : {}),
    ...(typeof r.state === "string" ? { state: r.state } : {}),
    ...(r.replayed === true ? { replayed: true } : {}),
  };
}

type PrepareCorpusDeps = Pick<CorpusPublishDeps, "access" | "loadVersion" | "download">;

/**
 * Loads the exact document version text a corpus handoff would send, without
 * sending anything. Chat consent requests use this to show the owner the title,
 * filename and content hash that their confirmation will bind to.
 */
export async function prepareScriptaDocumentForCorpus(
  db: Db,
  input: { userId: string; userEmail?: string | null; documentId: string; versionId?: string | null; title?: unknown },
  deps: PrepareCorpusDeps = {},
): Promise<ServiceResult<PreparedCorpusDocument>> {
  const documentId = String(input.documentId ?? "").trim();
  if (!documentId) return failure("validation", "document_id is required.");
  const access = await (deps.access ?? ensureDocumentAccess)(documentId, input.userId, input.userEmail ?? undefined, db, {
    select: "id, user_id, project_id, org_id, workflow_id",
  });
  if (!access.ok) return failure("not_found", "Document not found.");
  if (!can(access.projectRole, "access.manage")) {
    return failure("forbidden", "Only the document's owner can publish it to the corpus.", "corpus_not_owner");
  }
  const version = await (deps.loadVersion ?? loadActiveVersion)(documentId, db, input.versionId ?? null);
  if (!version) return failure("not_found", "Document version not found.");
  const raw = await (deps.download ?? downloadFile)(version.storage_path);
  if (!raw) return failure("unavailable", "The document could not be read.", "corpus_unreadable");
  const extracted = documentText(raw, version.file_type ?? "");
  if (!extracted.ok) return extracted;
  const content = extracted.data;
  const contentSha256 = sha256(content);
  const fallbackTitle = (version.filename ?? "Untitled").replace(/\.[^.]+$/, "");
  const title = cleanTitle(input.title, fallbackTitle);
  if (!title) return failure("validation", "The title must be one line of at most 200 characters.");
  return ok({
    document_id: documentId,
    version_id: version.id,
    revision_number: version.version_number ?? 1,
    title,
    filename: version.filename ?? `${title}.txt`,
    project_id: access.doc.project_id ?? null,
    content,
    content_sha256: contentSha256,
  });
}

/** Reads one stored corpus handoff receipt belonging to the signed-in owner. */
export async function findCorpusPublicationReceipt(
  db: Db,
  userId: string,
  publicationId: string,
): Promise<ServiceResult<StoredCorpusPublication | null>> {
  try {
    const { data, error } = await db
      .from("choir_corpus_publications")
      .select("scripta_user_id, document_id, version_id, content_sha256, publication_id, publication_version_id, route_path")
      .eq("scripta_user_id", userId)
      .eq("publication_id", publicationId)
      .maybeSingle();
    if (error) return internalFailure(error);
    if (!data || typeof data !== "object") return ok(null);
    const row = data as Record<string, unknown>;
    if (
      typeof row.scripta_user_id !== "string" ||
      typeof row.document_id !== "string" ||
      typeof row.version_id !== "string" ||
      typeof row.content_sha256 !== "string" ||
      typeof row.publication_id !== "string" ||
      typeof row.publication_version_id !== "string" ||
      typeof row.route_path !== "string"
    ) {
      return ok(null);
    }
    return ok({
      scripta_user_id: row.scripta_user_id,
      document_id: row.document_id,
      version_id: row.version_id,
      content_sha256: row.content_sha256,
      publication_id: row.publication_id,
      publication_version_id: row.publication_version_id,
      route_path: row.route_path,
    });
  } catch (error) {
    return internalFailure(error);
  }
}

async function recordCorpusPublication(db: Db, row: CorpusPublicationRecord): Promise<void> {
  const { error } = await db
    .from("choir_corpus_publications")
    .upsert(row, { onConflict: "scripta_user_id,publication_id,publication_version_id" });
  if (error) throw error;
}

export type PublishedDocumentSummary = {
  document_id: string;
  version_id: string;
  title: string;
  content_sha256: string;
  source_doc_id: string;
  source_revision_id: string;
};

export async function publishScriptaDocumentToCorpus(
  db: Db,
  input: PublishScriptaDocumentInput,
  deps: CorpusPublishDeps = {},
): Promise<ServiceResult<{ publication: ChoirCorpusPublicationResponse; source: PublishedDocumentSummary }>> {
  const now = deps.now ?? (() => new Date());
  const documentId = String(input.documentId ?? "").trim();
  if (!documentId) return failure("validation", "document_id is required.");
  const parsedConsent = parseConsent(input.consent);
  if (!parsedConsent.ok) return failure("forbidden", parsedConsent.detail, parsedConsent.code);
  const consent = parsedConsent.consent;
  if (consent.granted_by !== input.userId) {
    return failure("forbidden", "Publication consent must come from the signed-in document owner.", "corpus_consent_principal");
  }
  const grantedAt = Date.parse(consent.granted_at);
  if (!Number.isFinite(grantedAt) || Math.abs(now().getTime() - grantedAt) > CONSENT_MAX_AGE_MS) {
    return failure("validation", "Publication consent is missing or too old; review the document and confirm again.", "corpus_consent_stale");
  }

  const prepared = await prepareScriptaDocumentForCorpus(
    db,
    { userId: input.userId, userEmail: input.userEmail, documentId, versionId: input.versionId ?? null, title: input.title },
    deps,
  );
  if (!prepared.ok) return prepared;
  const doc = prepared.data;
  if (consent.content_sha256 !== doc.content_sha256) {
    return failure("conflict", "The document changed since consent was given; review it and confirm again.", "corpus_content_changed");
  }

  const endpoint = (deps.endpoint ?? process.env.CHOIR_CORPUS_PUBLISH_URL ?? "").trim();
  if (!endpoint) {
    return failure("unavailable", "Choir corpus publishing is not configured.", "corpus_publish_unconfigured");
  }
  const credential = await (deps.choirCredential ?? resolveChoirIdentityCredential)(db, input.userId);
  if (!credential?.apiKey || !credential.choirUserId) {
    return failure("forbidden", "Link your Choir account before publishing to the Choir corpus.", "choir_not_linked");
  }
  let endpointOrigin = "";
  let credentialOrigin = "";
  try {
    endpointOrigin = new URL(endpoint).origin;
    credentialOrigin = new URL(credential.host).origin;
  } catch {
    return failure("unavailable", "Choir corpus publishing is not configured.", "corpus_publish_unconfigured");
  }
  if (!endpointOrigin || endpointOrigin !== credentialOrigin) {
    return failure("unavailable", "Choir corpus publishing is not configured for the linked Choir host.", "corpus_publish_host_mismatch");
  }
  const nowIso = now().toISOString();
  const request: ChoirCorpusPublicationRequest = {
    schema: CORPUS_PUBLICATION_SCHEMA,
    source_doc_id: `scripta:${doc.document_id}`,
    source_revision_id: `scripta:${doc.version_id}`,
    revision_number: doc.revision_number,
    title: doc.title,
    content: doc.content,
    content_sha256: doc.content_sha256,
    // Choir binds consent to its own authenticated owner, while provenance
    // keeps the Scripta user/account that owns the document version.
    consent: { ...consent, granted_by: credential.choirUserId },
    metadata: {
      source_kind: "scripta_document",
      document_id: doc.document_id,
      version_id: doc.version_id,
      filename: doc.filename,
      project_id: doc.project_id,
      provenance: { origin: "scripta", user_id: input.userId, extracted_at: nowIso },
    },
  };
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${credential.apiKey}`,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return internalFailure(error);
  }
  if (!response.ok) {
    return failure("unavailable", "Choir could not publish this document to the corpus right now.", "corpus_publish_failed");
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    return internalFailure(error);
  }
  const publication = parsePublicationResponse(body);
  if (!publication) {
    return failure("unavailable", "Choir returned an incomplete corpus publication receipt.", "corpus_publish_invalid_receipt");
  }
  if (publication.content_hash !== doc.content_sha256) {
    return failure("unavailable", "Choir returned a publication for different content.", "corpus_publish_content_mismatch");
  }
  const row: CorpusPublicationRecord = {
    scripta_user_id: input.userId,
    document_id: doc.document_id,
    version_id: doc.version_id,
    title: doc.title,
    content_sha256: doc.content_sha256,
    publication_id: publication.publication_id,
    publication_version_id: publication.publication_version_id,
    route_path: publication.route_path,
    retrieval_source_id: publication.retrieval_source_id ?? null,
    retrieval_span_ids: publication.retrieval_span_ids ?? [],
    citation_ids: publication.citation_ids ?? [],
    state: publication.state ?? null,
    replayed: publication.replayed === true,
    consent_audience: "public",
    consent_scope: "document",
  };
  try {
    await (deps.recordPublication ?? recordCorpusPublication)(db, row);
  } catch (error) {
    return internalFailure(error);
  }
  return ok({
    publication,
    source: {
      document_id: doc.document_id,
      version_id: doc.version_id,
      title: doc.title,
      content_sha256: doc.content_sha256,
      source_doc_id: request.source_doc_id,
      source_revision_id: request.source_revision_id,
    },
  });
}

// Typed `DeliverEmbed` delivery service and content-free delivery status listing
// (Mission 21 S6 §B.2, §B.3, §D.1-D.4, §F, Package G2).
//
// Invariants:
// - There is NO generic "send an event" function anywhere in this module. The
//   only delivery entry point accepts a typed `DeliverEmbed` request and
//   assembles a closed-schema `ArtifactEmbedContent` (`x.artifact.embed`).
// - Never fetches the delivered URL.
// - Always refuses own-origin URLs (`FRONTEND_URL` origin).
// - Content-origin URLs MUST resolve to the grant owner's own live publication
//   via `resolveOwnLivePublicationByUrl`; backend writes `title`, `mime_type`,
//   `version`, and `access` from the publication row and ignores agent-supplied
//   values for those fields.
// - Persists ONLY `url_host` and `url_sha256` in `agent_deliveries` and audit
//   events — NEVER title, URL, or content.

import crypto from "node:crypto";
import type {
  AgentDeliverySummary,
  ArtifactEmbedContent,
  ArtifactEmbedKind,
  ArtifactEmbedRefusalReason,
} from "@mike/contracts";
import { recordAudit, type AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import { enqueueDbJob } from "../../lib/dbq/enqueue";
import { failure, internalFailure, ok, type ServiceFailureKind, type ServiceResult } from "../../lib/serviceResult";
import {
  publishingConfig,
  resolveOwnLivePublicationByUrl,
} from "../publications/publications.service";
import { revokeAgentThreadGrant } from "./agentThreads.grants";
import { isAgentMatrixUserId, isMatrixUserId, isTxnId } from "./agentThreads.matrixClient";
import {
  AGENT_EMBED_DELIVERY_JOB,
  DEFAULT_PRINCIPAL_MAX_PER_DAY,
  EMBED_KINDS,
  type AgentDeliveryDeps,
  type AgentDeliveryRow,
  type AgentEmbedDeliveryJobPayload,
  type AgentPrincipalRow,
  type AgentThreadGrantRow,
  type DeliverEmbedInput,
  type DeliverEmbedResult,
  type EmbedKind,
  type ListAgentGrantDeliveriesInput,
} from "./agentThreads.types";
import { EMBED_LIMITS, validateEmbed } from "./embedValidator";

const AGENT_PRINCIPALS_TABLE = "agent_principals";
const AGENT_THREAD_GRANTS_TABLE = "agent_thread_grants";
const AGENT_DELIVERIES_TABLE = "agent_deliveries";
const MATRIX_ACCOUNTS_TABLE = "matrix_accounts";

const AGENT_PRINCIPAL_COLUMNS = [
  "id",
  "matrix_account_id",
  "owner_user_id",
  "runtime",
  "device_id",
  "state",
  "created_at",
  "revoked_at",
  "revoked_reason",
].join(", ");

const AGENT_THREAD_GRANT_COLUMNS = [
  "id",
  "principal_id",
  "owner_user_id",
  "room_id",
  "label",
  "kinds",
  "max_per_hour",
  "max_per_day",
  "standing",
  "expires_at",
  "state",
  "revoke_reason",
  "created_at",
  "activated_at",
  "revoked_at",
].join(", ");

const AGENT_DELIVERY_COLUMNS = [
  "id",
  "grant_id",
  "principal_id",
  "txn_id",
  "kind",
  "url_host",
  "url_sha256",
  "event_id",
  "state",
  "refusal_code",
  "created_at",
  "completed_at",
].join(", ");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIQUE_VIOLATION = "23505";
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const JOB_MAX_ATTEMPTS = 5;
const EMBED_KIND_SET = new Set<string>(EMBED_KINDS);

const MIME_ALLOWLIST: Record<Exclude<ArtifactEmbedKind, "external">, ReadonlySet<string>> = {
  document: new Set(["application/pdf", "text/markdown", "text/plain", "text/html"]),
  image: new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]),
  video: new Set(["video/mp4", "video/webm", "video/quicktime"]),
  audio: new Set(["audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg"]),
  interactive_code: new Set(["text/html"]),
};
const ALL_ALLOWED_MIMES: ReadonlySet<string> = new Set(
  Object.values(MIME_ALLOWLIST).flatMap((set) => [...set]),
);

// Control chars and line/paragraph separators become spaces in publication titles;
// zero-width and directional override characters are stripped.
// eslint-disable-next-line no-control-regex
const TITLE_WHITESPACE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028-\u2029]/g;
const TITLE_INVISIBLE_BIDI = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

interface MatrixAccountLookupRow {
  id: string;
  kind: string;
  owner_user_id: string | null;
  server_name: string;
  localpart: string;
  state: string;
}

export const DELIVERY_RATE_LIMIT_CODES = new Set<string>([
  "rate_limit_grant_hourly",
  "rate_limit_grant_daily",
  "rate_limit_principal_daily",
]);

function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function extractUrlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Normalize `FRONTEND_URL` to its HTTP/HTTPS origin, or `null` if unset/invalid. */
export function normalizeOwnOrigin(rawFrontendUrl: string | undefined): string | null {
  const trimmed = rawFrontendUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!parsed.origin || parsed.origin === "null") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export type AgentPublishingConfig = ReturnType<typeof publishingConfig>;

/**
 * Determine whether `parsedUrl` targets this install's configured publishing
 * content origin (covering both `subdomain` and `path` styles so unowned or
 * malformed content-origin links cannot fall through as external URLs).
 */
export function isContentOriginUrl(config: AgentPublishingConfig, parsedUrl: URL): boolean {
  if (!config.enabled) return false;
  if (parsedUrl.protocol !== config.baseUrl.protocol) return false;
  if (parsedUrl.port !== config.baseUrl.port) return false;
  if (config.style === "path") {
    return parsedUrl.origin === config.baseUrl.origin;
  }
  const baseHost = config.baseUrl.hostname.toLowerCase();
  const hostname = parsedUrl.hostname.toLowerCase();
  return hostname === baseHost || hostname.endsWith(`.${baseHost}`);
}

function isMimeAllowedForKind(kind: ArtifactEmbedKind, mimeType: unknown): mimeType is string {
  if (typeof mimeType !== "string") return false;
  if (kind === "external") return ALL_ALLOWED_MIMES.has(mimeType);
  return MIME_ALLOWLIST[kind].has(mimeType);
}

/**
 * Deterministically adapt an author-supplied publication title from
 * `publications.title` to satisfy S6 §D.3 (`<= 80` code points, NFC, single line,
 * trimmed, no control/bidi/zero-width chars, or `null` if empty).
 * Agent-supplied titles for external URLs NEVER pass through here and are
 * rejected strictly by `validateEmbed`.
 */
export function normalizePublicationTitle(rawTitle: string): string | null {
  let withoutLoneSurrogates = "";
  for (let i = 0; i < rawTitle.length; i += 1) {
    const code = rawTitle.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < rawTitle.length ? rawTitle.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        withoutLoneSurrogates += rawTitle.slice(i, i + 2);
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    withoutLoneSurrogates += rawTitle[i]!;
  }

  let cleaned = withoutLoneSurrogates
    .replace(TITLE_INVISIBLE_BIDI, "")
    .replace(TITLE_WHITESPACE_CONTROL, " ")
    .normalize("NFC")
    .trim();

  const codePoints = [...cleaned];
  if (codePoints.length > EMBED_LIMITS.maxTitleCodePoints) {
    cleaned = codePoints
      .slice(0, EMBED_LIMITS.maxTitleCodePoints)
      .join("")
      .normalize("NFC")
      .trim();
  }
  return cleaned.length > 0 ? cleaned : null;
}

function mapEmbedValidationFailure(reason: ArtifactEmbedRefusalReason): {
  code: string;
  kind: Exclude<ServiceFailureKind, "error">;
  detail: string;
} {
  switch (reason) {
    case "own-origin-url":
      return {
        code: "own_origin_not_allowed",
        kind: "forbidden",
        detail: "Own-origin URLs are not allowed for agent delivery.",
      };
    case "invalid-url":
      return {
        code: "invalid_url",
        kind: "validation",
        detail: "URL does not satisfy embed URL rules.",
      };
    case "invalid-title":
      return {
        code: "invalid_title",
        kind: "validation",
        detail: "title does not satisfy embed title rules.",
      };
    case "invalid-mime-type":
      return {
        code: "invalid_mime_type",
        kind: "validation",
        detail: "mimeType is not allowed for this embed kind.",
      };
    case "invalid-size":
      return {
        code: "invalid_size",
        kind: "validation",
        detail: "sizeBytes must be null or a non-negative safe integer.",
      };
    case "content-too-large":
      return {
        code: "content_too_large",
        kind: "validation",
        detail: "Assembled embed exceeds maximum content size.",
      };
    case "invalid-kind":
      return {
        code: "invalid_kind",
        kind: "validation",
        detail: "kind must be a valid embed kind.",
      };
    default:
      return {
        code: "invalid_embed",
        kind: "validation",
        detail: "Embed payload failed schema validation.",
      };
  }
}

function toDeliverySummary(row: AgentDeliveryRow): AgentDeliverySummary {
  return {
    id: row.id,
    grantId: row.grant_id,
    principalId: row.principal_id,
    txnId: row.txn_id,
    kind: row.kind,
    urlHost: row.url_host,
    state: row.state,
    refusalCode: row.refusal_code ?? null,
    eventId: row.event_id ?? null,
    createdAt: row.created_at,
    completedAt: row.completed_at ?? null,
  };
}

function toDuplicateResult(row: AgentDeliveryRow): DeliverEmbedResult {
  return {
    deliveryId: row.id,
    state: row.state,
    eventId: row.event_id ?? null,
    refusalCode: row.refusal_code ?? null,
    duplicate: true,
  };
}

function auditWriter(db: Db, deps?: AgentDeliveryDeps): (event: AuditEventInput) => Promise<void> {
  return deps?.audit ?? ((event) => recordAudit(db, event));
}

async function resolveMatrixAccountsForDelivery(
  db: Db,
  principal: AgentPrincipalRow,
  grant: AgentThreadGrantRow,
  deps: AgentDeliveryDeps,
): Promise<
  | { ok: true; principalMatrixUserId: string; ownerMatrixUserId: string }
  | { ok: false; code: string; kind: Exclude<ServiceFailureKind, "error">; detail: string }
  | { ok: false; kind: "error"; error: unknown }
> {
  const { data: agentAcctData, error: agentAcctError } = await db
    .from(MATRIX_ACCOUNTS_TABLE)
    .select("id, kind, owner_user_id, server_name, localpart, state")
    .eq("id", principal.matrix_account_id)
    .maybeSingle();
  if (agentAcctError) return { ok: false, kind: "error", error: agentAcctError };

  const agentAccount = (agentAcctData as MatrixAccountLookupRow | null) ?? null;
  const principalMatrixUserId = agentAccount
    ? `@${agentAccount.localpart}:${agentAccount.server_name}`
    : "";
  if (
    !agentAccount ||
    agentAccount.kind !== "agent" ||
    agentAccount.state !== "active" ||
    !isAgentMatrixUserId(principalMatrixUserId)
  ) {
    return {
      ok: false,
      code: "principal_inactive",
      kind: "forbidden",
      detail: "Agent Matrix account is not active.",
    };
  }

  let ownerMatrixUserId: string | null = null;
  if (deps.resolveOwnerMatrixUserId) {
    ownerMatrixUserId = await deps.resolveOwnerMatrixUserId(grant.owner_user_id);
  } else {
    const { data: ownerAcctData, error: ownerAcctError } = await db
      .from(MATRIX_ACCOUNTS_TABLE)
      .select("id, kind, owner_user_id, server_name, localpart, state")
      .eq("owner_user_id", grant.owner_user_id)
      .eq("kind", "person")
      .eq("server_name", agentAccount.server_name)
      .eq("state", "active")
      .maybeSingle();
    if (ownerAcctError) return { ok: false, kind: "error", error: ownerAcctError };
    const ownerAccount = (ownerAcctData as MatrixAccountLookupRow | null) ?? null;
    if (ownerAccount) {
      ownerMatrixUserId = `@${ownerAccount.localpart}:${ownerAccount.server_name}`;
    }
  }

  if (!ownerMatrixUserId || !isMatrixUserId(ownerMatrixUserId) || isAgentMatrixUserId(ownerMatrixUserId)) {
    return {
      ok: false,
      code: "owner_account_inactive",
      kind: "forbidden",
      detail: "Owner chat account is not active.",
    };
  }

  return { ok: true, principalMatrixUserId, ownerMatrixUserId };
}

/**
 * The single delivery entry point for agent embeds: validates a typed
 * `DeliverEmbed` request, enforces grant/principal/kind/own-origin/publication/
 * rate-limit rules, guarantees idempotency on `(grant_id, txn_id)`, persists
 * a content-free `agent_deliveries` row, and enqueues the durable job.
 */
export async function deliverEmbed(
  db: Db,
  input: DeliverEmbedInput,
  deps: AgentDeliveryDeps = {},
): Promise<ServiceResult<DeliverEmbedResult>> {
  if (!isValidUuid(input.grantId)) {
    return failure("validation", "grantId must be a valid UUID.", "invalid_grant_id");
  }
  if (!isTxnId(input.txnId)) {
    return failure("validation", "txnId is invalid.", "invalid_txn_id");
  }
  if (typeof input.kind !== "string" || !EMBED_KIND_SET.has(input.kind)) {
    return failure("validation", "kind must be a valid embed kind.", "invalid_kind");
  }
  const kind = input.kind as EmbedKind;
  if (typeof input.url !== "string" || input.url.length === 0) {
    return failure("validation", "url must be a non-empty string.", "invalid_url");
  }
  const rawUrl = input.url;

  const { data: grantData, error: grantError } = await db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .select(AGENT_THREAD_GRANT_COLUMNS)
    .eq("id", input.grantId)
    .maybeSingle();
  if (grantError) return internalFailure(grantError);
  const grant = (grantData as AgentThreadGrantRow | null) ?? null;
  if (!grant) {
    return failure("not_found", "Grant not found.", "grant_not_found");
  }
  if (input.callerPrincipalId !== undefined && grant.principal_id !== input.callerPrincipalId) {
    return failure("not_found", "Grant not found.", "grant_not_found");
  }
  if (input.callerOwnerUserId !== undefined && grant.owner_user_id !== input.callerOwnerUserId) {
    return failure("not_found", "Grant not found.", "grant_not_found");
  }

  const { data: principalData, error: principalError } = await db
    .from(AGENT_PRINCIPALS_TABLE)
    .select(AGENT_PRINCIPAL_COLUMNS)
    .eq("id", grant.principal_id)
    .maybeSingle();
  if (principalError) return internalFailure(principalError);
  const principal = (principalData as AgentPrincipalRow | null) ?? null;
  if (!principal) {
    return failure("not_found", "Agent principal not found.", "agent_principal_not_found");
  }

  const urlSha256 = sha256Hex(rawUrl);
  const urlHost = extractUrlHost(rawUrl);
  const txnId = input.txnId;

  const resolveExistingTxn = async (): Promise<ServiceResult<DeliverEmbedResult> | null> => {
    const { data: existingData, error: existingError } = await db
      .from(AGENT_DELIVERIES_TABLE)
      .select(AGENT_DELIVERY_COLUMNS)
      .eq("grant_id", grant.id)
      .eq("txn_id", txnId)
      .maybeSingle();
    if (existingError) return internalFailure(existingError);
    const existing = (existingData as AgentDeliveryRow | null) ?? null;
    if (!existing) return null;
    if (existing.url_sha256 !== urlSha256 || existing.kind !== kind) {
      return failure(
        "conflict",
        "Transaction ID has already been used for a different delivery.",
        "txn_id_conflict",
      );
    }
    return ok(toDuplicateResult(existing));
  };

  // Idempotency check BEFORE rate-limit counting, expiry, or enqueueing.
  const preExisting = await resolveExistingTxn();
  if (preExisting) return preExisting;

  const env = deps.env ?? process.env;
  const nowFn = deps.now ?? (() => new Date());
  const now = nowFn();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const audit = auditWriter(db, deps);

  const recordRefusal = async (
    refusalCode: string,
    failureKind: Exclude<ServiceFailureKind, "error">,
    detail: string,
  ): Promise<ServiceResult<DeliverEmbedResult>> => {
    const { data: insertedData, error: insertError } = await db
      .from(AGENT_DELIVERIES_TABLE)
      .insert({
        grant_id: grant.id,
        principal_id: principal.id,
        txn_id: txnId,
        kind,
        url_host: urlHost,
        url_sha256: urlSha256,
        event_id: null,
        state: "refused",
        refusal_code: refusalCode,
        completed_at: nowIso,
      })
      .select(AGENT_DELIVERY_COLUMNS)
      .single();

    if (insertError) {
      if ((insertError as { code?: unknown }).code === UNIQUE_VIOLATION) {
        const raced = await resolveExistingTxn();
        if (raced) return raced;
      }
      return internalFailure(insertError);
    }

    const row = insertedData as AgentDeliveryRow;
    await audit({
      userId: grant.owner_user_id,
      action: "agent.delivery.refused",
      surface: "agent-threads",
      detail: {
        grantId: grant.id,
        principalId: principal.id,
        deliveryId: row.id,
        kind,
        urlHost,
        state: "refused",
        refusalCode,
      },
    });
    return failure(failureKind, detail, refusalCode);
  };

  if (principal.state !== "active") {
    return recordRefusal("principal_inactive", "forbidden", "Agent principal is not active.");
  }
  if (grant.state === "revoked") {
    return recordRefusal("grant_revoked", "forbidden", "Grant has been revoked.");
  }
  if (grant.state !== "active") {
    return recordRefusal("grant_not_active", "forbidden", "Grant is not active.");
  }

  const expiresAtMs = Date.parse(grant.expires_at);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    await revokeAgentThreadGrant(
      db,
      { grantId: grant.id, reason: "expired" },
      { audit, now: nowFn },
    );
    return recordRefusal("grant_expired", "forbidden", "Grant has expired.");
  }

  if (!grant.kinds.includes(kind)) {
    return recordRefusal("kind_not_allowed", "forbidden", "Embed kind is not allowed by this grant.");
  }

  const accountsRes = await resolveMatrixAccountsForDelivery(db, principal, grant, deps);
  if (!accountsRes.ok) {
    if (accountsRes.kind === "error") {
      return internalFailure(accountsRes.error);
    }
    return recordRefusal(accountsRes.code, accountsRes.kind, accountsRes.detail);
  }
  const { principalMatrixUserId, ownerMatrixUserId } = accountsRes;

  const ownOrigin = normalizeOwnOrigin(env.FRONTEND_URL);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return recordRefusal("invalid_url", "validation", "URL is invalid.");
  }
  if (ownOrigin && parsedUrl.origin === ownOrigin) {
    return recordRefusal(
      "own_origin_not_allowed",
      "forbidden",
      "Own-origin URLs are not allowed for agent delivery.",
    );
  }

  const pubConfig = publishingConfig(env);
  let resolvedTitle: unknown;
  let resolvedMimeType: unknown;
  let resolvedVersion: { n: number | null; living: boolean };
  let resolvedAccess: "open" | "gated" | null;
  const resolvedSizeBytes: unknown = input.sizeBytes === undefined ? null : input.sizeBytes;

  if (isContentOriginUrl(pubConfig, parsedUrl)) {
    // Reject explicitly invalid agent mimeType hints even on own publications,
    // while ignoring agent-supplied title/version/access.
    if (
      input.mimeType !== undefined &&
      input.mimeType !== null &&
      !isMimeAllowedForKind(kind, input.mimeType)
    ) {
      return recordRefusal(
        "invalid_mime_type",
        "validation",
        "mimeType is not allowed for this embed kind.",
      );
    }
    const resolvePub = deps.resolvePublication ?? resolveOwnLivePublicationByUrl;
    const pub = await resolvePub(db, { userId: grant.owner_user_id, url: rawUrl }, env, nowMs);
    if (!pub) {
      return recordRefusal(
        "publication_not_found",
        "not_found",
        "Publication not found or not accessible.",
      );
    }
    resolvedTitle = normalizePublicationTitle(pub.title);
    resolvedMimeType = isMimeAllowedForKind(kind, pub.mimeType) ? pub.mimeType : null;
    resolvedVersion = { n: pub.version.n, living: pub.version.living };
    resolvedAccess = pub.access;
  } else {
    resolvedTitle = input.title === undefined ? null : input.title;
    resolvedMimeType = input.mimeType === undefined ? null : input.mimeType;
    resolvedVersion = { n: null, living: false };
    resolvedAccess = null;
  }

  const candidateEmbed = {
    v: 1 as const,
    kind,
    url: rawUrl,
    title: resolvedTitle,
    mime_type: resolvedMimeType,
    version: resolvedVersion,
    access: resolvedAccess,
    size_bytes: resolvedSizeBytes,
    agent_attribution: {
      principal: principalMatrixUserId,
      on_behalf_of: ownerMatrixUserId,
      runtime: principal.runtime,
    },
  };

  const validation = validateEmbed(candidateEmbed, {
    sender: principalMatrixUserId,
    ownOrigin,
  });
  if (!validation.ok) {
    const mapped = mapEmbedValidationFailure(validation.reason);
    return recordRefusal(mapped.code, mapped.kind, mapped.detail);
  }

  // Rolling rate limits over active deliveries ('queued' or 'sent').
  const oneHourAgoMs = nowMs - MS_PER_HOUR;
  const oneDayAgoIso = new Date(nowMs - MS_PER_DAY).toISOString();

  const { data: grantRecentData, error: grantRecentError } = await db
    .from(AGENT_DELIVERIES_TABLE)
    .select("id, created_at")
    .eq("grant_id", grant.id)
    .in("state", ["queued", "sent"])
    .gte("created_at", oneDayAgoIso);
  if (grantRecentError) return internalFailure(grantRecentError);

  const grantRecent = (grantRecentData as Array<{ id: string; created_at: string }> | null) ?? [];
  const grantHourlyCount = grantRecent.filter((r) => {
    const ts = Date.parse(r.created_at);
    return !Number.isFinite(ts) || ts >= oneHourAgoMs;
  }).length;
  if (grantHourlyCount >= grant.max_per_hour) {
    return recordRefusal(
      "rate_limit_grant_hourly",
      "conflict",
      "Hourly delivery limit exceeded for this grant.",
    );
  }
  if (grantRecent.length >= grant.max_per_day) {
    return recordRefusal(
      "rate_limit_grant_daily",
      "conflict",
      "Daily delivery limit exceeded for this grant.",
    );
  }

  const { data: principalRecentData, error: principalRecentError } = await db
    .from(AGENT_DELIVERIES_TABLE)
    .select("id")
    .eq("principal_id", principal.id)
    .in("state", ["queued", "sent"])
    .gte("created_at", oneDayAgoIso);
  if (principalRecentError) return internalFailure(principalRecentError);

  const principalRecent = (principalRecentData as Array<{ id: string }> | null) ?? [];
  if (principalRecent.length >= DEFAULT_PRINCIPAL_MAX_PER_DAY) {
    return recordRefusal(
      "rate_limit_principal_daily",
      "conflict",
      "Daily delivery limit exceeded for this agent principal.",
    );
  }

  const { data: queuedData, error: queueInsertError } = await db
    .from(AGENT_DELIVERIES_TABLE)
    .insert({
      grant_id: grant.id,
      principal_id: principal.id,
      txn_id: txnId,
      kind,
      url_host: urlHost,
      url_sha256: urlSha256,
      event_id: null,
      state: "queued",
      refusal_code: null,
      completed_at: null,
    })
    .select(AGENT_DELIVERY_COLUMNS)
    .single();

  if (queueInsertError) {
    if ((queueInsertError as { code?: unknown }).code === UNIQUE_VIOLATION) {
      const raced = await resolveExistingTxn();
      if (raced) return raced;
    }
    return internalFailure(queueInsertError);
  }

  const queuedRow = queuedData as AgentDeliveryRow;
  const payload: AgentEmbedDeliveryJobPayload = {
    deliveryId: queuedRow.id,
    grantId: grant.id,
    principalId: principal.id,
    roomId: grant.room_id,
    txnId,
    embed: validation.value as ArtifactEmbedContent,
  };

  const enqueue = deps.enqueueJob ?? enqueueDbJob;
  try {
    await enqueue(db, {
      kind: AGENT_EMBED_DELIVERY_JOB,
      payload: payload as unknown as Record<string, unknown>,
      dedupeKey: `${AGENT_EMBED_DELIVERY_JOB}:${queuedRow.id}`,
      maxAttempts: JOB_MAX_ATTEMPTS,
    });
  } catch (err) {
    const failedAt = nowFn().toISOString();
    await db
      .from(AGENT_DELIVERIES_TABLE)
      .update({
        state: "failed",
        refusal_code: "enqueue_failed",
        completed_at: failedAt,
      })
      .eq("id", queuedRow.id)
      .eq("state", "queued");
    await audit({
      userId: grant.owner_user_id,
      action: "agent.delivery.failed",
      surface: "agent-threads",
      status: "failed",
      detail: {
        grantId: grant.id,
        principalId: principal.id,
        deliveryId: queuedRow.id,
        kind,
        urlHost,
        state: "failed",
        refusalCode: "enqueue_failed",
      },
    });
    return internalFailure(err);
  }

  await audit({
    userId: grant.owner_user_id,
    action: "agent.delivery.queued",
    surface: "agent-threads",
    detail: {
      grantId: grant.id,
      principalId: principal.id,
      deliveryId: queuedRow.id,
      kind,
      urlHost,
      state: "queued",
    },
  });

  return ok({
    deliveryId: queuedRow.id,
    state: "queued",
    eventId: null,
    refusalCode: null,
    duplicate: false,
  });
}

/**
 * List recent content-free delivery statuses for a grant owned by the caller.
 * Never returns URL, title, or content.
 */
export async function listAgentGrantDeliveries(
  db: Db,
  input: ListAgentGrantDeliveriesInput,
): Promise<ServiceResult<AgentDeliverySummary[]>> {
  if (!isValidUuid(input.ownerUserId)) {
    return failure("validation", "ownerUserId must be a valid UUID.", "invalid_owner_id");
  }
  if (!isValidUuid(input.grantId)) {
    return failure("not_found", "Grant not found.", "grant_not_found");
  }

  let limit = DEFAULT_LIST_LIMIT;
  if (input.limit !== undefined) {
    const parsedLimit =
      typeof input.limit === "number"
        ? input.limit
        : typeof input.limit === "string" && /^\d+$/.test(input.limit)
          ? Number(input.limit)
          : Number.NaN;
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_LIST_LIMIT) {
      return failure(
        "validation",
        `limit must be an integer between 1 and ${MAX_LIST_LIMIT}.`,
        "invalid_limit",
      );
    }
    limit = parsedLimit;
  }

  const { data: grantData, error: grantError } = await db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .select("id, owner_user_id")
    .eq("id", input.grantId)
    .maybeSingle();
  if (grantError) return internalFailure(grantError);
  const grant = (grantData as Pick<AgentThreadGrantRow, "id" | "owner_user_id"> | null) ?? null;
  if (!grant || grant.owner_user_id !== input.ownerUserId) {
    return failure("not_found", "Grant not found.", "grant_not_found");
  }

  const { data: rowsData, error: rowsError } = await db
    .from(AGENT_DELIVERIES_TABLE)
    .select(AGENT_DELIVERY_COLUMNS)
    .eq("grant_id", grant.id)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (rowsError) return internalFailure(rowsError);

  const rows = (rowsData as AgentDeliveryRow[] | null) ?? [];
  return ok(rows.map(toDeliverySummary));
}

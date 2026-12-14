// deliver_to_thread (DELIVER_THREAD_TOOLS in toolSchemas.ts): the assistant
// asks the person to deliver an existing published document or external HTTPS
// link to an authorized thread via their agent, or delivers immediately when
// the grant has standing permission. Never creates a publication and never
// exposes Matrix IDs, room names, member lists, or Matrix event IDs.

import crypto from "node:crypto";
import type {
  ArtifactEmbedAccess,
  ArtifactEmbedKind,
  ArtifactEmbedRefusalReason,
  DeliverToThreadRequestItem,
} from "@mike/contracts";
import type { Db } from "../../../../lib/db";
import {
  EMBED_KINDS,
  agentThreadsEnabled,
  deliverEmbed,
  isContentOriginUrl,
  listAgentThreadGrants,
  normalizeOwnOrigin,
  normalizePublicationTitle,
  validateEmbed,
} from "../../../agent-threads/agentThreads.service";
import {
  describeOwnPublication,
  listPublications,
  publishingConfig,
  resolveOwnLivePublicationByUrl,
} from "../../../publications/publications.service";

export const DELIVER_TO_THREAD_TOOL_NAME = "deliver_to_thread";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMBED_KIND_SET = new Set<string>(EMBED_KINDS);

// Synthetic local identifiers used solely to validate assembled embed metadata
// through validateEmbed; never returned to the model or persisted.
const VALIDATION_AGENT_ID = "@a00000000000000000000:validation.invalid";
const VALIDATION_OWNER_ID = "@p00000000000000000000:validation.invalid";

const REFUSAL: Record<string, string> = {
  agent_threads_off: "Agent thread delivery is not turned on for this deployment.",
  cannot_ask: "This conversation cannot pause for the person to approve thread delivery.",
  invalid_grant_id: "grant_id must be a valid thread grant handle.",
  invalid_kind:
    "kind must be one of document, image, video, audio, interactive_code, or external.",
  missing_target:
    "Provide either doc_id (for a published document in this conversation) or url.",
  ambiguous_target: "Provide either doc_id or url, not both.",
  unknown_document: "doc_id must name a document in this conversation.",
  external_cannot_use_doc:
    "Use kind 'document', 'image', 'video', 'audio', or 'interactive_code' when delivering a document from this conversation.",
  no_live_publication:
    "This document does not have a live publication yet. Ask the person to publish it first.",
  grant_lookup_failed: "Could not verify thread grant availability right now.",
  grant_not_found: "No active thread grant matches that grant_id for this person.",
  grant_not_active: "This thread grant is not active yet.",
  grant_expired: "This thread grant has expired.",
  kind_not_allowed: "This thread grant does not allow delivering that kind of item.",
  own_origin:
    "App URLs cannot be delivered to a thread. Publish the document first or use an external HTTPS URL.",
  invalid_url: "URL must be a valid absolute HTTPS URL.",
  invalid_title:
    "title must be a single line of up to 80 characters with no control or formatting characters.",
  publication_not_accessible:
    "That published link was not found, has expired or been revoked, or belongs to someone else.",
  content_too_large: "The assembled thread item exceeds the maximum allowed size.",
  invalid_embed: "The item could not be prepared for thread delivery.",
  rate_limited: "Delivery rate limit reached for this thread. Try again later.",
  delivery_failed: "The item could not be delivered to that thread.",
};

function mapEmbedReasonToRefusal(reason: ArtifactEmbedRefusalReason): string {
  switch (reason) {
    case "own-origin-url":
      return REFUSAL.own_origin;
    case "invalid-url":
      return REFUSAL.invalid_url;
    case "invalid-title":
      return REFUSAL.invalid_title;
    case "invalid-kind":
      return REFUSAL.invalid_kind;
    case "content-too-large":
      return REFUSAL.content_too_large;
    default:
      return REFUSAL.invalid_embed;
  }
}

function mapDeliveryCodeToRefusal(code?: string): string {
  switch (code) {
    case "grant_not_found":
      return REFUSAL.grant_not_found;
    case "grant_revoked":
    case "grant_not_active":
      return REFUSAL.grant_not_active;
    case "grant_expired":
      return REFUSAL.grant_expired;
    case "kind_not_allowed":
      return REFUSAL.kind_not_allowed;
    case "own_origin_not_allowed":
      return REFUSAL.own_origin;
    case "invalid_url":
      return REFUSAL.invalid_url;
    case "invalid_title":
      return REFUSAL.invalid_title;
    case "publication_not_found":
      return REFUSAL.publication_not_accessible;
    case "rate_limit_grant_hourly":
    case "rate_limit_grant_daily":
    case "rate_limit_principal_daily":
      return REFUSAL.rate_limited;
    default:
      return REFUSAL.delivery_failed;
  }
}

export async function runDeliverToThreadTool(input: {
  db: Db;
  args: Record<string, unknown>;
  userId: string;
  /** The document the model named via doc_id, resolved from docIndex. */
  document: { document_id: string; version_id?: string | null } | null;
  /** True when the caller supplied a non-empty doc_id argument. */
  hasDocIdArg?: boolean;
  canAsk: boolean;
  standingDisabled?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}): Promise<{ content: string; item?: DeliverToThreadRequestItem }> {
  const fail = (error: string) => ({ content: JSON.stringify({ ok: false, error }) });
  const env = input.env ?? process.env;
  const nowFn = input.now ?? (() => new Date());
  const nowMs = nowFn().getTime();

  if (!agentThreadsEnabled(env)) {
    return fail(REFUSAL.agent_threads_off);
  }

  const { args } = input;
  const rawGrantId = typeof args.grant_id === "string" ? args.grant_id.trim() : "";
  if (!UUID_PATTERN.test(rawGrantId)) {
    return fail(REFUSAL.invalid_grant_id);
  }

  const rawKind = typeof args.kind === "string" ? args.kind.trim() : "";
  if (!EMBED_KIND_SET.has(rawKind)) {
    return fail(REFUSAL.invalid_kind);
  }
  const kind = rawKind as ArtifactEmbedKind;

  const hasDocId =
    input.hasDocIdArg ??
    (typeof args.doc_id === "string" && args.doc_id.trim().length > 0);
  const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
  const hasUrl = rawUrl.length > 0;

  if (!hasDocId && !hasUrl) {
    return fail(REFUSAL.missing_target);
  }
  if (hasDocId && hasUrl) {
    return fail(REFUSAL.ambiguous_target);
  }
  if (hasDocId && !input.document) {
    return fail(REFUSAL.unknown_document);
  }
  if (hasDocId && kind === "external") {
    return fail(REFUSAL.external_cannot_use_doc);
  }

  // Verify the grant belongs to this owner, is active, not expired, and permits `kind`.
  const grantsRes = await listAgentThreadGrants(
    input.db,
    { ownerUserId: input.userId },
    { now: nowFn },
  );
  if (!grantsRes.ok) {
    return fail(REFUSAL.grant_lookup_failed);
  }
  const grant = grantsRes.data.find((candidate) => candidate.id === rawGrantId);
  if (!grant) {
    return fail(REFUSAL.grant_not_found);
  }
  if (grant.state !== "active") {
    return fail(REFUSAL.grant_not_active);
  }
  const expiresMs = Date.parse(grant.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    return fail(REFUSAL.grant_expired);
  }
  if (!grant.kinds.includes(kind)) {
    return fail(REFUSAL.kind_not_allowed);
  }

  const ownOrigin = normalizeOwnOrigin(env.FRONTEND_URL);
  const pubConfig = publishingConfig(env);

  let resolvedUrl: string;
  let isOwnPublication: boolean;
  let resolvedTitle: unknown;
  let resolvedVersionN: number | null;
  let resolvedLiving: boolean;
  let resolvedAccess: ArtifactEmbedAccess;

  if (hasDocId && input.document) {
    const pubsRes = await listPublications(
      input.db,
      input.userId,
      input.document.document_id,
      env,
    );
    if (!pubsRes.ok) {
      return fail(REFUSAL.no_live_publication);
    }
    const candidate = pubsRes.data.find(
      (pub) =>
        !pub.revoked_at &&
        (!pub.expires_at || Date.parse(pub.expires_at) > nowMs) &&
        typeof pub.url === "string" &&
        pub.url.length > 0,
    );
    if (!candidate) {
      return fail(REFUSAL.no_live_publication);
    }
    const described = await describeOwnPublication(
      input.db,
      input.userId,
      candidate.id,
      input.document.document_id,
      env,
    );
    if (
      !described ||
      !described.url ||
      (described.expires_at && Date.parse(described.expires_at) <= nowMs)
    ) {
      return fail(REFUSAL.no_live_publication);
    }
    const ownPub = await resolveOwnLivePublicationByUrl(
      input.db,
      { userId: input.userId, url: described.url },
      env,
      nowMs,
    );
    if (!ownPub) {
      return fail(REFUSAL.no_live_publication);
    }
    resolvedUrl = described.url;
    isOwnPublication = true;
    // Model-supplied title is always ignored for own publications.
    resolvedTitle = normalizePublicationTitle(ownPub.title);
    resolvedVersionN = ownPub.version.n;
    resolvedLiving = ownPub.version.living;
    resolvedAccess = ownPub.access;
  } else {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return fail(REFUSAL.invalid_url);
    }
    if (ownOrigin && parsedUrl.origin === ownOrigin) {
      return fail(REFUSAL.own_origin);
    }
    if (isContentOriginUrl(pubConfig, parsedUrl)) {
      const ownPub = await resolveOwnLivePublicationByUrl(
        input.db,
        { userId: input.userId, url: rawUrl },
        env,
        nowMs,
      );
      if (!ownPub) {
        return fail(REFUSAL.publication_not_accessible);
      }
      resolvedUrl = rawUrl;
      isOwnPublication = true;
      // Model-supplied title is always ignored for own publications.
      resolvedTitle = normalizePublicationTitle(ownPub.title);
      resolvedVersionN = ownPub.version.n;
      resolvedLiving = ownPub.version.living;
      resolvedAccess = ownPub.access;
    } else {
      resolvedUrl = rawUrl;
      isOwnPublication = false;
      resolvedTitle = args.title === undefined || args.title === null ? null : args.title;
      resolvedVersionN = null;
      resolvedLiving = false;
      resolvedAccess = null;
    }
  }

  const candidateEmbed = {
    v: 1 as const,
    kind,
    url: resolvedUrl,
    title: resolvedTitle,
    mime_type: null,
    version: { n: resolvedVersionN, living: resolvedLiving },
    access: resolvedAccess,
    size_bytes: null,
    agent_attribution: {
      principal: VALIDATION_AGENT_ID,
      on_behalf_of: VALIDATION_OWNER_ID,
      runtime: "private-agent" as const,
    },
  };
  const validation = validateEmbed(candidateEmbed, { ownOrigin });
  if (!validation.ok) {
    return fail(mapEmbedReasonToRefusal(validation.reason));
  }

  if (grant.standing === true && !input.standingDisabled) {
    const deliveryRes = await deliverEmbed(
      input.db,
      {
        grantId: grant.id,
        txnId: crypto.randomUUID(),
        kind,
        url: resolvedUrl,
        ...(isOwnPublication ? {} : { title: validation.value.title }),
        callerOwnerUserId: input.userId,
      },
      { env, now: nowFn },
    );
    if (!deliveryRes.ok) {
      return fail(
        mapDeliveryCodeToRefusal(
          deliveryRes.kind === "error" ? undefined : deliveryRes.code,
        ),
      );
    }
    return {
      content: JSON.stringify({
        ok: true,
        status: "sent",
        message: "Delivered to the thread.",
      }),
    };
  }

  if (!input.canAsk) {
    return fail(REFUSAL.cannot_ask);
  }

  const host = new URL(resolvedUrl).hostname.toLowerCase();
  const item: DeliverToThreadRequestItem = {
    id: crypto.randomUUID(),
    kind: "deliver_to_thread",
    grant_id: grant.id,
    grant_label: grant.label,
    embed_kind: kind,
    url: resolvedUrl,
    host,
    title: validation.value.title,
    is_own_publication: isOwnPublication,
    version_n: resolvedVersionN,
    living: resolvedLiving,
    access: resolvedAccess,
    purpose: typeof args.purpose === "string" ? args.purpose.trim().slice(0, 300) : "",
  };

  return {
    content: JSON.stringify({
      ok: false,
      status: "awaiting_user",
      message:
        "The person has been shown a card to approve delivering this item to their thread. Nothing has been delivered yet; their decision arrives in the next message.",
    }),
    item,
  };
}

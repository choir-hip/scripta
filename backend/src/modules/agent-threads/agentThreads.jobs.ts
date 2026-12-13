// Durable-queue job handler and terminal failure hook for `agent_threads.deliver_embed`
// (Mission 21 S6 §C.6, §C.7 / O6, Package G2).
//
// Invariants:
// - Idempotent on restart: if `agent_deliveries.state` is already `sent`,
//   `refused`, or `failed`, returns cleanly without re-sending.
// - Fails closed if `agentGatewayEnabled()` is false or no crypto runtime is
//   wired (`gateway_not_configured`).
// - Re-validates the embed through `validateEmbed` before calling G1's
//   `deliverEncryptedEmbed`.
// - Never auto-acknowledges `identity-needs-acknowledgement` and never throws it
//   for retry (O6).
// - Never logs or persists URL, title, or content in job errors or audit rows.

import { recordAudit, type AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import type { DbJob } from "../../lib/dbq/types";
import { safeError } from "../../lib/safeError";
import {
  deliverEncryptedEmbed,
  type AgentGateway,
  type DeliverEncryptedEmbedDeps,
  type DeliverEncryptedEmbedInput,
  type DeliverEncryptedEmbedResult,
} from "./agentThreads.gateway";
import { isAgentMatrixUserId } from "./agentThreads.matrixClient";
import { normalizeOwnOrigin } from "./agentThreads.deliveries";
import { agentGatewayEnabled } from "./agentThreads.sealedStore";
import {
  AGENT_EMBED_DELIVERY_JOB,
  type AgentDeliveryRow,
  type AgentPrincipalRow,
  type AgentThreadGrantRow,
} from "./agentThreads.types";
import { validateEmbed } from "./embedValidator";

export { AGENT_EMBED_DELIVERY_JOB };

const AGENT_DELIVERIES_TABLE = "agent_deliveries";
const AGENT_PRINCIPALS_TABLE = "agent_principals";
const AGENT_THREAD_GRANTS_TABLE = "agent_thread_grants";
const MATRIX_ACCOUNTS_TABLE = "matrix_accounts";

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

const TRANSIENT_MATRIX_FAILURE_CODES = new Set<string>([
  "rate-limited",
  "server-error",
  "network",
  "aborted",
]);

export type GatewayDeliveryResult =
  | DeliverEncryptedEmbedResult
  | { readonly ok: false; readonly reason: "gateway-not-configured" };

export type DeliverEmbedJobRunner = (
  db: Db,
  input: DeliverEncryptedEmbedInput,
) => Promise<GatewayDeliveryResult>;

export interface AgentEmbedDeliveryJobDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  readonly audit?: (event: AuditEventInput) => Promise<void>;
  readonly deliver?: DeliverEmbedJobRunner;
  readonly expectedPrincipal?: string;
}

/**
 * Closed-code retryable error thrown to `dbq` for transient delivery faults
 * (`lease_busy`, `lease_error`, `homeserver_rate_limited`, `homeserver_network`,
 * etc.). Never includes any delivered URL or title.
 */
export class AgentDeliveryRetryableError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`agent delivery retryable failure: ${code}`);
    this.name = "AgentDeliveryRetryableError";
    this.code = code;
  }
}

function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/**
 * Helper wiring G1's `deliverEncryptedEmbed` (with resolved `DeliverEncryptedEmbedDeps`)
 * into the durable delivery job runner signature.
 */
export function createDeliverEncryptedEmbedRunner(
  resolveDeps: (
    db: Db,
    input: DeliverEncryptedEmbedInput,
  ) => Promise<DeliverEncryptedEmbedDeps | null>,
): DeliverEmbedJobRunner {
  return async (db, input) => {
    const gatewayDeps = await resolveDeps(db, input);
    if (!gatewayDeps) {
      return { ok: false, reason: "gateway-not-configured" };
    }
    return deliverEncryptedEmbed(db, input, gatewayDeps);
  };
}

/**
 * Helper wiring a live `AgentGateway` instance into the durable delivery job
 * runner signature.
 */
export function createGatewayDeliveryRunner(
  resolveGateway: (principalId: string) => Promise<AgentGateway | null> | AgentGateway | null,
): DeliverEmbedJobRunner {
  return async (_db, input) => {
    const gateway = await resolveGateway(input.principalId);
    if (!gateway) {
      return { ok: false, reason: "gateway-not-configured" };
    }
    return gateway.deliverEncryptedEmbed({
      grantId: input.grantId,
      roomId: input.roomId,
      txnId: input.txnId,
      embed: input.embed,
    });
  };
}

const defaultDeliveryRunner: DeliverEmbedJobRunner = async () => ({
  ok: false,
  reason: "gateway-not-configured",
});

type ClassifiedFailure =
  | { readonly retryable: true; readonly code: string }
  | { readonly retryable: false; readonly code: string };

function classifyGatewayFailure(
  result: Exclude<GatewayDeliveryResult, { ok: true }>,
): ClassifiedFailure {
  switch (result.reason) {
    case "lease-busy":
      return { retryable: true, code: "lease_busy" };
    case "lease-error":
      return { retryable: true, code: "lease_error" };
    case "homeserver-send-failed": {
      const code = result.failure.code;
      if (TRANSIENT_MATRIX_FAILURE_CODES.has(code)) {
        return { retryable: true, code: `homeserver_${code.replaceAll("-", "_")}` };
      }
      return { retryable: false, code: "homeserver_send_failed" };
    }
    case "gateway-disabled":
      return { retryable: false, code: "gateway_disabled" };
    case "gateway-not-configured":
      return { retryable: false, code: "gateway_not_configured" };
    case "invalid-principal":
      return { retryable: false, code: "invalid_principal" };
    case "principal-inactive":
      return { retryable: false, code: "principal_revoked" };
    case "grant-not-found":
      return { retryable: false, code: "grant_not_found" };
    case "grant-revoked":
      return { retryable: false, code: "grant_revoked" };
    case "grant-not-active":
      return { retryable: false, code: "grant_inactive" };
    case "grant-expired":
      return { retryable: false, code: "grant_expired" };
    case "kind-not-allowed":
      return { retryable: false, code: "kind_not_allowed" };
    case "invalid-embed":
      return { retryable: false, code: "invalid_embed" };
    case "invalid-txn-id":
      return { retryable: false, code: "invalid_txn_id" };
    case "room-unsupported":
      return { retryable: false, code: "room_unsupported" };
    case "owner-left":
      return { retryable: false, code: "owner_left" };
    case "agent-not-joined":
      return { retryable: false, code: "agent_not_joined" };
    case "no-human-recipients":
      return { retryable: false, code: "no_human_recipients" };
    case "identity-needs-acknowledgement":
      return { retryable: false, code: "identity_needs_acknowledgement" };
    case "crypto-error":
      if (result.code === "recipient-refused") {
        return { retryable: false, code: "recipient_refused" };
      }
      return { retryable: false, code: "crypto_error" };
  }
}

type PrincipalMatrixResolution =
  | { readonly ok: true; readonly matrixUserId: string }
  | { readonly ok: false; readonly kind: "db-error" | "principal-revoked" | "principal-not-found" };

async function resolveExpectedPrincipalMatrixId(
  db: Db,
  principalId: string,
): Promise<PrincipalMatrixResolution> {
  let principalData: unknown;
  let principalError: unknown;
  try {
    ({ data: principalData, error: principalError } = await db
      .from(AGENT_PRINCIPALS_TABLE)
      .select("matrix_account_id, state")
      .eq("id", principalId)
      .maybeSingle());
  } catch {
    return { ok: false, kind: "db-error" };
  }
  if (principalError) {
    return { ok: false, kind: "db-error" };
  }
  const principal = principalData as Pick<AgentPrincipalRow, "matrix_account_id" | "state"> | null;
  if (!principal) {
    return { ok: false, kind: "principal-not-found" };
  }
  if (principal.state !== "active") {
    return { ok: false, kind: "principal-revoked" };
  }
  if (!principal.matrix_account_id) {
    return { ok: false, kind: "principal-not-found" };
  }

  let acctData: unknown;
  let acctError: unknown;
  try {
    ({ data: acctData, error: acctError } = await db
      .from(MATRIX_ACCOUNTS_TABLE)
      .select("kind, localpart, server_name")
      .eq("id", principal.matrix_account_id)
      .maybeSingle());
  } catch {
    return { ok: false, kind: "db-error" };
  }
  if (acctError) {
    return { ok: false, kind: "db-error" };
  }
  const acct = acctData as { kind?: unknown; localpart?: unknown; server_name?: unknown } | null;
  if (
    !acct ||
    acct.kind !== "agent" ||
    typeof acct.localpart !== "string" ||
    typeof acct.server_name !== "string"
  ) {
    return { ok: false, kind: "principal-not-found" };
  }
  const matrixUserId = `@${acct.localpart}:${acct.server_name}`;
  if (!isAgentMatrixUserId(matrixUserId)) {
    return { ok: false, kind: "principal-not-found" };
  }
  return { ok: true, matrixUserId };
}

async function resolveAuditOwnerUserId(
  db: Db,
  grantId: string,
): Promise<string | null> {
  try {
    const { data } = await db
      .from(AGENT_THREAD_GRANTS_TABLE)
      .select("owner_user_id")
      .eq("id", grantId)
      .maybeSingle();
    const row = data as Pick<AgentThreadGrantRow, "owner_user_id"> | null;
    return row?.owner_user_id ?? null;
  } catch {
    return null;
  }
}

async function markDeliveryTerminalFailed(
  db: Db,
  delivery: AgentDeliveryRow,
  refusalCode: string,
  nowIso: string,
  auditFn: (event: AuditEventInput) => Promise<void>,
): Promise<Record<string, unknown>> {
  const { error: updateError } = await db
    .from(AGENT_DELIVERIES_TABLE)
    .update({
      state: "failed",
      refusal_code: refusalCode,
      completed_at: nowIso,
    })
    .eq("id", delivery.id)
    .eq("state", "queued");
  if (updateError) {
    throw new AgentDeliveryRetryableError("db_update_failed");
  }

  const ownerUserId = await resolveAuditOwnerUserId(db, delivery.grant_id);
  if (ownerUserId) {
    await auditFn({
      userId: ownerUserId,
      action: "agent.delivery.failed",
      surface: "agent-threads",
      status: "failed",
      detail: {
        grantId: delivery.grant_id,
        principalId: delivery.principal_id,
        deliveryId: delivery.id,
        kind: delivery.kind,
        urlHost: delivery.url_host,
        state: "failed",
        refusalCode,
      },
    });
  }

  return { outcome: "failed", deliveryId: delivery.id, refusalCode };
}

/**
 * Durable-queue handler for `agent_threads.deliver_embed`.
 * Idempotent on restart, fails closed if gateway is disabled/unconfigured,
 * re-validates the embed payload, and maps terminal vs transient outcomes.
 */
export async function handleAgentEmbedDelivery(
  db: Db,
  job: DbJob,
  deps: AgentEmbedDeliveryJobDeps = {},
): Promise<Record<string, unknown>> {
  const payload = (job.payload ?? {}) as Record<string, unknown>;
  const deliveryId = payload.deliveryId;
  if (!isValidUuid(deliveryId)) {
    return { outcome: "invalid_payload" };
  }

  const { data: rowData, error: findError } = await db
    .from(AGENT_DELIVERIES_TABLE)
    .select(AGENT_DELIVERY_COLUMNS)
    .eq("id", deliveryId)
    .maybeSingle();
  if (findError) {
    throw new AgentDeliveryRetryableError("db_read_failed");
  }
  const delivery = (rowData as AgentDeliveryRow | null) ?? null;
  if (!delivery) {
    return { outcome: "missing", deliveryId };
  }
  // Idempotent replay: never re-deliver a settled row.
  if (delivery.state === "sent" || delivery.state === "refused" || delivery.state === "failed") {
    return {
      outcome: "already_settled",
      deliveryId: delivery.id,
      state: delivery.state,
      eventId: delivery.event_id ?? null,
    };
  }

  const env = deps.env ?? process.env;
  const nowFn = deps.now ?? (() => new Date());
  const nowIso = nowFn().toISOString();
  const auditFn = deps.audit ?? ((event: AuditEventInput) => recordAudit(db, event));

  if (!agentGatewayEnabled(env)) {
    return markDeliveryTerminalFailed(db, delivery, "gateway_disabled", nowIso, auditFn);
  }

  const grantId = payload.grantId;
  const principalId = payload.principalId;
  const roomId = typeof payload.roomId === "string" ? payload.roomId : undefined;
  const txnId = payload.txnId;
  if (
    grantId !== delivery.grant_id ||
    principalId !== delivery.principal_id ||
    txnId !== delivery.txn_id
  ) {
    return markDeliveryTerminalFailed(db, delivery, "invalid_payload", nowIso, auditFn);
  }

  const ownOrigin = normalizeOwnOrigin(env.FRONTEND_URL);
  let expectedPrincipal: string;
  if (deps.expectedPrincipal !== undefined) {
    expectedPrincipal = deps.expectedPrincipal;
  } else {
    const resolved = await resolveExpectedPrincipalMatrixId(db, delivery.principal_id);
    if (!resolved.ok) {
      if (resolved.kind === "db-error") {
        throw new AgentDeliveryRetryableError("db_read_failed");
      }
      const refusalCode =
        resolved.kind === "principal-revoked" ? "principal_revoked" : "principal_not_found";
      return markDeliveryTerminalFailed(db, delivery, refusalCode, nowIso, auditFn);
    }
    expectedPrincipal = resolved.matrixUserId;
  }
  const validation = validateEmbed(payload.embed, {
    sender: expectedPrincipal,
    ownOrigin,
  });
  if (!validation.ok || validation.value.kind !== delivery.kind) {
    return markDeliveryTerminalFailed(db, delivery, "invalid_embed", nowIso, auditFn);
  }

  const runner = deps.deliver ?? defaultDeliveryRunner;
  let result: GatewayDeliveryResult;
  try {
    result = await runner(db, {
      principalId: delivery.principal_id,
      grantId: delivery.grant_id,
      roomId,
      txnId: delivery.txn_id,
      embed: validation.value,
    });
  } catch (err) {
    if (err instanceof AgentDeliveryRetryableError) {
      throw err;
    }
    const category = safeError(err).category;
    throw new AgentDeliveryRetryableError(`transient_${category}`);
  }

  if (result.ok) {
    const completedAt = nowFn().toISOString();
    const { error: updateError } = await db
      .from(AGENT_DELIVERIES_TABLE)
      .update({
        state: "sent",
        event_id: result.eventId,
        refusal_code: null,
        completed_at: completedAt,
      })
      .eq("id", delivery.id)
      .eq("state", "queued");
    if (updateError) {
      throw new AgentDeliveryRetryableError("db_update_failed");
    }

    const ownerUserId = await resolveAuditOwnerUserId(db, delivery.grant_id);
    if (ownerUserId) {
      await auditFn({
        userId: ownerUserId,
        action: "agent.delivery.sent",
        surface: "agent-threads",
        detail: {
          grantId: delivery.grant_id,
          principalId: delivery.principal_id,
          deliveryId: delivery.id,
          kind: delivery.kind,
          urlHost: delivery.url_host,
          eventId: result.eventId,
          state: "sent",
        },
      });
    }

    return {
      outcome: "sent",
      deliveryId: delivery.id,
      eventId: result.eventId,
    };
  }

  const classified = classifyGatewayFailure(result);
  if (classified.retryable) {
    throw new AgentDeliveryRetryableError(classified.code);
  }

  return markDeliveryTerminalFailed(db, delivery, classified.code, nowFn().toISOString(), auditFn);
}

/**
 * Terminal failure hook invoked by `dbq` when retry attempts are exhausted for
 * an `agent_threads.deliver_embed` job.
 */
export async function markAgentEmbedDeliveryFailed(
  db: Db,
  job: DbJob,
  deps: Pick<AgentEmbedDeliveryJobDeps, "now" | "audit"> = {},
): Promise<void> {
  const payload = (job.payload ?? {}) as Record<string, unknown>;
  const deliveryId = payload.deliveryId;
  if (!isValidUuid(deliveryId)) return;

  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const { data, error } = await db
    .from(AGENT_DELIVERIES_TABLE)
    .update({
      state: "failed",
      refusal_code: "delivery_exhausted",
      completed_at: nowIso,
    })
    .eq("id", deliveryId)
    .eq("state", "queued")
    .select(AGENT_DELIVERY_COLUMNS)
    .maybeSingle();

  if (error || !data) return;
  const delivery = data as AgentDeliveryRow;
  const auditFn = deps.audit ?? ((event: AuditEventInput) => recordAudit(db, event));
  const ownerUserId = await resolveAuditOwnerUserId(db, delivery.grant_id);
  if (ownerUserId) {
    await auditFn({
      userId: ownerUserId,
      action: "agent.delivery.failed",
      surface: "agent-threads",
      status: "failed",
      detail: {
        grantId: delivery.grant_id,
        principalId: delivery.principal_id,
        deliveryId: delivery.id,
        kind: delivery.kind,
        urlHost: delivery.url_host,
        state: "failed",
        refusalCode: "delivery_exhausted",
      },
    });
  }
}

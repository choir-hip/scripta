import { recordAudit, type AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import { safeError } from "../../lib/safeError";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import { getMatrixAccount, readyMatrixIdentityConfig } from "../matrix-identity/matrixIdentity.service";
import {
  AGENT_GRANT_REVOKE_REASONS,
  EMBED_KINDS,
  type AgentGrantRevokeReason,
  type AgentPrincipalRow,
  type AgentThreadGrantDeps,
  type AgentThreadGrantRow,
  type CreateAgentThreadGrantInput,
  type EmbedKind,
  type ListAgentThreadGrantsInput,
  type RevokeAgentThreadGrantInput,
  type RevokeGrantsForOwnerInput,
  type RevokeGrantsForOwnerResult,
  type RevokeGrantsForRoomInput,
  type RevokeGrantsForRoomResult,
  type RoomMembershipStatus,
} from "./agentThreads.types";

const AGENT_PRINCIPALS_TABLE = "agent_principals";
const AGENT_THREAD_GRANTS_TABLE = "agent_thread_grants";
const AGENT_DELIVERY_CREDENTIALS_TABLE = "agent_delivery_credentials";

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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MATRIX_ROOM_ID_PATTERN =
  /^![A-Za-z0-9._~+-]+:(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/;
// Matrix room v12+ (MSC4291) room IDs are `!` followed by the unpadded base64url digest (no `:server_name`).
const MATRIX_V12_ROOM_ID_PATTERN = /^![A-Za-z0-9._~+-]{32,254}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;

const UNIQUE_VIOLATION = "23505";

const DEFAULT_MAX_PER_HOUR = 10;
const MAX_PER_HOUR_LIMIT = 100;
const DEFAULT_MAX_PER_DAY = 40;
const MAX_PER_DAY_LIMIT = 500;
const DEFAULT_EXPIRES_IN_DAYS = 90;
const MAX_EXPIRES_IN_DAYS = 365;
const MAX_LABEL_LENGTH = 120;
const MS_PER_DAY = 86_400_000;

const EMBED_KIND_SET = new Set<string>(EMBED_KINDS);
const REVOKE_REASON_SET = new Set<string>(AGENT_GRANT_REVOKE_REASONS);

/** Whether agent thread features are switched on for this deployment. */
export function agentThreadsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.CHAT_AGENTS_ENABLED?.trim() === "true" &&
    env.MATRIX_IDENTITY_ENABLED?.trim() === "true"
  );
}

function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isValidRoomId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    (MATRIX_ROOM_ID_PATTERN.test(value) || MATRIX_V12_ROOM_ID_PATTERN.test(value))
  );
}

function validateLabel(raw: unknown): ServiceResult<string> {
  if (typeof raw !== "string") {
    return failure("validation", "label must be a string.", "invalid_label");
  }
  if (CONTROL_CHARS_PATTERN.test(raw)) {
    return failure("validation", "label must not contain control characters.", "invalid_label");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LABEL_LENGTH) {
    return failure(
      "validation",
      `label must be between 1 and ${MAX_LABEL_LENGTH} characters.`,
      "invalid_label",
    );
  }
  return ok(trimmed);
}

function validateKinds(raw: unknown): ServiceResult<EmbedKind[]> {
  if (raw === undefined) return ok([...EMBED_KINDS]);
  if (!Array.isArray(raw)) {
    return failure("validation", "kinds must be an array of embed kinds.", "invalid_kinds");
  }
  const deduped: EmbedKind[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !EMBED_KIND_SET.has(item)) {
      return failure("validation", "kinds contains an unsupported embed kind.", "invalid_kinds");
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item as EmbedKind);
    }
  }
  if (deduped.length === 0) {
    return failure("validation", "kinds must include at least one embed kind.", "invalid_kinds");
  }
  return ok(deduped);
}

function validateBoundedInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string,
  code: string,
): ServiceResult<number> {
  if (raw === undefined) return ok(fallback);
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    return failure("validation", `${field} must be an integer between ${min} and ${max}.`, code);
  }
  return ok(raw);
}

function validateRevokeReason(raw: unknown): ServiceResult<AgentGrantRevokeReason> {
  if (typeof raw !== "string" || !REVOKE_REASON_SET.has(raw)) {
    return failure("validation", "Invalid grant revoke reason.", "invalid_revoke_reason");
  }
  return ok(raw as AgentGrantRevokeReason);
}

function auditWriter(db: Db, deps?: AgentThreadGrantDeps): (event: AuditEventInput) => Promise<void> {
  return deps?.audit ?? ((event) => recordAudit(db, event));
}

async function emitRevokedGrantAudits(
  audit: (event: AuditEventInput) => Promise<void>,
  grants: AgentThreadGrantRow[],
  reason: AgentGrantRevokeReason,
  actorUserId?: string,
  extraDetail?: Record<string, unknown>,
): Promise<void> {
  for (const grant of grants) {
    await audit({
      userId: actorUserId ?? grant.owner_user_id,
      action: "agent.grant.revoked",
      surface: "agent-threads",
      detail: {
        grantId: grant.id,
        principalId: grant.principal_id,
        roomId: grant.room_id,
        reason,
        ...(extraDetail ?? {}),
      },
    });
  }
}

/**
 * Default live room-membership check against Synapse's admin interface.
 * Never returns or logs raw homeserver error text.
 */
async function checkHomeserverRoomMembership(args: {
  roomId: string;
  matrixUserId: string;
}): Promise<RoomMembershipStatus> {
  const config = readyMatrixIdentityConfig();
  if (!config) {
    return { ok: false, unconfigured: true, error: new Error("matrix identity bridge is not configured") };
  }
  let response: Response;
  try {
    response = await fetch(
      `${config.homeserverUrl}/_synapse/admin/v1/rooms/${encodeURIComponent(args.roomId)}/members`,
      {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${config.adminAccessToken}`,
        },
        redirect: "error",
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      },
    );
  } catch (error) {
    return {
      ok: false,
      error: new Error(`homeserver membership check unreachable (${safeError(error).category})`),
    };
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = (await response.json()) as unknown;
    parsed = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }

  if (response.status === 404 && parsed?.errcode === "M_NOT_FOUND") {
    return { ok: true, joined: false };
  }
  if (response.status >= 200 && response.status < 300) {
    const members = parsed?.members;
    if (!Array.isArray(members) || !members.every((entry): entry is string => typeof entry === "string")) {
      return { ok: false, error: new Error("homeserver membership response invalid") };
    }
    return { ok: true, joined: members.includes(args.matrixUserId) };
  }
  return {
    ok: false,
    error: new Error(`homeserver membership check failed with status ${response.status}`),
  };
}

async function expireGrantsInScope(
  db: Db,
  scope: { ownerUserId?: string; principalId?: string; roomId?: string },
  nowIso: string,
  audit: (event: AuditEventInput) => Promise<void>,
): Promise<ServiceResult<null>> {
  let query = db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .update({
      state: "revoked",
      revoke_reason: "expired",
      revoked_at: nowIso,
    });
  if (scope.ownerUserId) query = query.eq("owner_user_id", scope.ownerUserId);
  if (scope.principalId) query = query.eq("principal_id", scope.principalId);
  if (scope.roomId) query = query.eq("room_id", scope.roomId);

  const { data, error } = await query
    .in("state", ["pending", "active"])
    .lte("expires_at", nowIso)
    .select(AGENT_THREAD_GRANT_COLUMNS);
  if (error) return internalFailure(error);

  const expiredRows = (data as AgentThreadGrantRow[] | null) ?? [];
  if (expiredRows.length > 0) {
    await emitRevokedGrantAudits(audit, expiredRows, "expired");
  }
  return ok(null);
}

/** Mint a pending write-only thread grant for the owner's own active principal. */
export async function createAgentThreadGrant(
  db: Db,
  input: CreateAgentThreadGrantInput,
  deps: AgentThreadGrantDeps = {},
): Promise<ServiceResult<AgentThreadGrantRow>> {
  if (!isValidUuid(input.ownerUserId)) {
    return failure("validation", "ownerUserId must be a valid UUID.", "invalid_owner_id");
  }
  if (!isValidUuid(input.principalId)) {
    return failure("validation", "principalId must be a valid UUID.", "invalid_principal_id");
  }
  if (!isValidRoomId(input.roomId)) {
    return failure("validation", "roomId must be a valid Matrix room id.", "invalid_room_id");
  }
  const labelResult = validateLabel(input.label);
  if (!labelResult.ok) return labelResult;
  const kindsResult = validateKinds(input.kinds);
  if (!kindsResult.ok) return kindsResult;
  const maxPerHourResult = validateBoundedInt(
    input.maxPerHour,
    DEFAULT_MAX_PER_HOUR,
    1,
    MAX_PER_HOUR_LIMIT,
    "maxPerHour",
    "invalid_max_per_hour",
  );
  if (!maxPerHourResult.ok) return maxPerHourResult;
  const maxPerDayResult = validateBoundedInt(
    input.maxPerDay,
    DEFAULT_MAX_PER_DAY,
    1,
    MAX_PER_DAY_LIMIT,
    "maxPerDay",
    "invalid_max_per_day",
  );
  if (!maxPerDayResult.ok) return maxPerDayResult;
  if (maxPerDayResult.data < maxPerHourResult.data) {
    return failure(
      "validation",
      "maxPerDay must be greater than or equal to maxPerHour.",
      "invalid_rate_limits",
    );
  }
  if (input.standing !== undefined && typeof input.standing !== "boolean") {
    return failure("validation", "standing must be a boolean.", "invalid_standing");
  }
  const standing = input.standing ?? false;
  const expiresInDaysResult = validateBoundedInt(
    input.expiresInDays,
    DEFAULT_EXPIRES_IN_DAYS,
    1,
    MAX_EXPIRES_IN_DAYS,
    "expiresInDays",
    "invalid_expires_in_days",
  );
  if (!expiresInDaysResult.ok) return expiresInDaysResult;

  // Verify the principal exists, belongs to this owner, and is active.
  const { data: principalData, error: principalError } = await db
    .from(AGENT_PRINCIPALS_TABLE)
    .select(AGENT_PRINCIPAL_COLUMNS)
    .eq("id", input.principalId)
    .maybeSingle();
  if (principalError) return internalFailure(principalError);
  const principal = (principalData as AgentPrincipalRow | null) ?? null;
  if (!principal || principal.owner_user_id !== input.ownerUserId) {
    return failure("not_found", "Agent principal not found.", "agent_principal_not_found");
  }
  if (principal.state !== "active") {
    return failure(
      "conflict",
      "This agent principal has been revoked and cannot receive grants.",
      "agent_principal_inactive",
    );
  }

  // Verify the owner has an active person Matrix account on the bridge.
  const getOwnerAccount = deps.getOwnerAccount ?? ((userId: string) => getMatrixAccount(db, { userId }));
  const accountResult = await getOwnerAccount(input.ownerUserId);
  if (!accountResult.ok) return accountResult;
  if (!accountResult.data.enabled) {
    return failure("unavailable", "Chat identity bridge is not configured.", "chat_identity_unavailable");
  }
  if (accountResult.data.state !== "active" || !accountResult.data.user_id) {
    return failure(
      "forbidden",
      "An active chat account is required to grant thread access.",
      "chat_account_not_active",
    );
  }

  // Check live membership on the homeserver admin interface; never trust client claims.
  const checkMembership = deps.checkRoomMembership ?? checkHomeserverRoomMembership;
  const membership = await checkMembership({
    roomId: input.roomId,
    matrixUserId: accountResult.data.user_id,
  });
  if (!membership.ok) {
    if (membership.unconfigured) {
      return failure("unavailable", "Chat identity bridge is not configured.", "chat_identity_unavailable");
    }
    return internalFailure(membership.error);
  }
  if (!membership.joined) {
    return failure(
      "forbidden",
      "You must be a joined member of this room to add an agent.",
      "room_membership_required",
    );
  }

  const now = (deps.now ?? (() => new Date()))();
  const nowIso = now.toISOString();
  const expiresAtIso = new Date(now.getTime() + expiresInDaysResult.data * MS_PER_DAY).toISOString();
  const audit = auditWriter(db, deps);

  // Lazily expire any stale grant for this (principal, room) before creating a new one.
  const expired = await expireGrantsInScope(
    db,
    { principalId: principal.id, roomId: input.roomId },
    nowIso,
    audit,
  );
  if (!expired.ok) return expired;

  const { data: inserted, error: insertError } = await db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .insert({
      principal_id: principal.id,
      owner_user_id: input.ownerUserId,
      room_id: input.roomId,
      label: labelResult.data,
      kinds: kindsResult.data,
      max_per_hour: maxPerHourResult.data,
      max_per_day: maxPerDayResult.data,
      standing,
      expires_at: expiresAtIso,
      state: "pending",
    })
    .select(AGENT_THREAD_GRANT_COLUMNS)
    .single();
  if (insertError) {
    if ((insertError as { code?: unknown }).code === UNIQUE_VIOLATION) {
      return failure(
        "conflict",
        "An active or pending grant already exists for this agent in this room.",
        "agent_grant_exists",
      );
    }
    return internalFailure(insertError);
  }

  const created = inserted as AgentThreadGrantRow;
  await audit({
    userId: input.ownerUserId,
    action: "agent.grant.created",
    surface: "agent-threads",
    detail: {
      grantId: created.id,
      principalId: created.principal_id,
      roomId: created.room_id,
      kinds: created.kinds,
      maxPerHour: created.max_per_hour,
      maxPerDay: created.max_per_day,
      standing: created.standing,
      expiresAt: created.expires_at,
    },
  });
  return ok(created);
}

/** List thread grants belonging strictly to the owner, expiring overdue rows first. */
export async function listAgentThreadGrants(
  db: Db,
  input: ListAgentThreadGrantsInput,
  deps: AgentThreadGrantDeps = {},
): Promise<ServiceResult<AgentThreadGrantRow[]>> {
  if (!isValidUuid(input.ownerUserId)) {
    return failure("validation", "ownerUserId must be a valid UUID.", "invalid_owner_id");
  }
  if (input.roomId !== undefined && !isValidRoomId(input.roomId)) {
    return failure("validation", "roomId must be a valid Matrix room id.", "invalid_room_id");
  }

  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const audit = auditWriter(db, deps);

  const expired = await expireGrantsInScope(
    db,
    { ownerUserId: input.ownerUserId },
    nowIso,
    audit,
  );
  if (!expired.ok) return expired;

  let query = db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .select(AGENT_THREAD_GRANT_COLUMNS)
    .eq("owner_user_id", input.ownerUserId);

  if (typeof input.roomId === "string") {
    query = query.eq("room_id", input.roomId);
  }
  if (!input.includeRevoked) {
    query = query.in("state", ["pending", "active"]);
  }

  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) return internalFailure(error);
  return ok((data as AgentThreadGrantRow[] | null) ?? []);
}

/** Revoke one grant idempotently with a closed reason code. */
export async function revokeAgentThreadGrant(
  db: Db,
  input: RevokeAgentThreadGrantInput,
  deps: AgentThreadGrantDeps = {},
): Promise<ServiceResult<AgentThreadGrantRow>> {
  const reasonResult = validateRevokeReason(input.reason);
  if (!reasonResult.ok) return reasonResult;
  const reason = reasonResult.data;

  if (reason === "owner" && !input.actorUserId) {
    return failure("forbidden", "Owner actor is required.", "actor_required");
  }
  if (!isValidUuid(input.grantId)) {
    return failure("not_found", "Grant not found.", "agent_grant_not_found");
  }

  const { data: existingData, error: findError } = await db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .select(AGENT_THREAD_GRANT_COLUMNS)
    .eq("id", input.grantId)
    .maybeSingle();
  if (findError) return internalFailure(findError);

  const existing = (existingData as AgentThreadGrantRow | null) ?? null;
  if (!existing) {
    return failure("not_found", "Grant not found.", "agent_grant_not_found");
  }
  // Hide foreign grants as 404 when an owner-initiated route attempts revocation.
  if (reason === "owner" && existing.owner_user_id !== input.actorUserId) {
    return failure("not_found", "Grant not found.", "agent_grant_not_found");
  }
  if (existing.state === "revoked") {
    return ok(existing);
  }

  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const { data: updatedData, error: updateError } = await db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .update({
      state: "revoked",
      revoke_reason: reason,
      revoked_at: nowIso,
    })
    .eq("id", existing.id)
    .in("state", ["pending", "active"])
    .select(AGENT_THREAD_GRANT_COLUMNS)
    .maybeSingle();
  if (updateError) return internalFailure(updateError);

  let updated = (updatedData as AgentThreadGrantRow | null) ?? null;
  if (!updated) {
    // Lost a race to another concurrent revocation: re-read the settled row.
    const { data: rereadData, error: rereadError } = await db
      .from(AGENT_THREAD_GRANTS_TABLE)
      .select(AGENT_THREAD_GRANT_COLUMNS)
      .eq("id", existing.id)
      .maybeSingle();
    if (rereadError) return internalFailure(rereadError);
    updated = (rereadData as AgentThreadGrantRow | null) ?? null;
    if (!updated) return failure("not_found", "Grant not found.", "agent_grant_not_found");
    return ok(updated);
  }

  const audit = auditWriter(db, deps);
  await emitRevokedGrantAudits(audit, [updated], reason, input.actorUserId);
  return ok(updated);
}

/**
 * Offboarding & account-deletion hook: revoke every live grant owned by
 * `ownerUserId`, deactivate every active agent principal they own, and revoke
 * all unrevoked delivery credentials for those principals.
 */
export async function revokeGrantsForOwner(
  db: Db,
  input: RevokeGrantsForOwnerInput,
  deps: AgentThreadGrantDeps = {},
): Promise<ServiceResult<RevokeGrantsForOwnerResult>> {
  if (!isValidUuid(input.ownerUserId)) {
    return failure("validation", "ownerUserId must be a valid UUID.", "invalid_owner_id");
  }
  const reasonResult = validateRevokeReason(input.reason ?? "offboarding");
  if (!reasonResult.ok) return reasonResult;
  const reason = reasonResult.data;
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const audit = auditWriter(db, deps);

  const { data: revokedData, error: grantError } = await db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .update({
      state: "revoked",
      revoke_reason: reason,
      revoked_at: nowIso,
    })
    .eq("owner_user_id", input.ownerUserId)
    .in("state", ["pending", "active"])
    .select(AGENT_THREAD_GRANT_COLUMNS);
  if (grantError) return internalFailure(grantError);
  const revokedGrants = (revokedData as AgentThreadGrantRow[] | null) ?? [];

  const { data: deactivatedData, error: principalError } = await db
    .from(AGENT_PRINCIPALS_TABLE)
    .update({
      state: "revoked",
      revoked_at: nowIso,
      revoked_reason: reason,
    })
    .eq("owner_user_id", input.ownerUserId)
    .eq("state", "active")
    .select("id, owner_user_id");
  if (principalError) return internalFailure(principalError);
  const deactivatedPrincipals = (deactivatedData as Array<{ id: string; owner_user_id: string }> | null) ?? [];

  const { data: allPrincipalsData, error: listPrincipalsError } = await db
    .from(AGENT_PRINCIPALS_TABLE)
    .select("id")
    .eq("owner_user_id", input.ownerUserId);
  if (listPrincipalsError) return internalFailure(listPrincipalsError);
  const principalIds = ((allPrincipalsData as Array<{ id: string }> | null) ?? []).map((p) => p.id);

  if (principalIds.length > 0) {
    const { error: credError } = await db
      .from(AGENT_DELIVERY_CREDENTIALS_TABLE)
      .update({ revoked_at: nowIso })
      .in("principal_id", principalIds)
      .is("revoked_at", null);
    if (credError) return internalFailure(credError);
  }

  const orgDetail = input.orgId ? { orgId: input.orgId } : undefined;
  const auditUserId = input.actorUserId ?? input.ownerUserId;
  if (revokedGrants.length > 0) {
    await emitRevokedGrantAudits(audit, revokedGrants, reason, auditUserId, orgDetail);
  }
  for (const principal of deactivatedPrincipals) {
    await audit({
      userId: auditUserId,
      action: "agent.principal.revoked",
      surface: "agent-threads",
      detail: {
        principalId: principal.id,
        ...(input.actorUserId ? { ownerUserId: input.ownerUserId } : {}),
        reason,
        ...(orgDetail ?? {}),
      },
    });
  }

  return ok({
    revokedGrants: revokedGrants.length,
    deactivatedPrincipals: deactivatedPrincipals.length,
  });
}

/** Revoke every pending or active grant targeting `roomId`. */
export async function revokeGrantsForRoom(
  db: Db,
  input: RevokeGrantsForRoomInput,
  deps: AgentThreadGrantDeps = {},
): Promise<ServiceResult<RevokeGrantsForRoomResult>> {
  if (!isValidRoomId(input.roomId)) {
    return failure("validation", "roomId must be a valid Matrix room id.", "invalid_room_id");
  }
  const reasonResult = validateRevokeReason(input.reason ?? "removed");
  if (!reasonResult.ok) return reasonResult;
  const reason = reasonResult.data;
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const audit = auditWriter(db, deps);

  const { data: revokedData, error } = await db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .update({
      state: "revoked",
      revoke_reason: reason,
      revoked_at: nowIso,
    })
    .eq("room_id", input.roomId)
    .in("state", ["pending", "active"])
    .select(AGENT_THREAD_GRANT_COLUMNS);
  if (error) return internalFailure(error);

  const revokedGrants = (revokedData as AgentThreadGrantRow[] | null) ?? [];
  if (revokedGrants.length > 0) {
    await emitRevokedGrantAudits(audit, revokedGrants, reason);
  }

  return ok({ revokedGrants: revokedGrants.length });
}

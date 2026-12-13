// Delivery credentials for external agent runtimes (Mission 21 S6 §B.3 & G2).
//
// Invariants:
// - Raw bearer secrets (`atc_<random>`) are shown ONCE at mint time and never
//   stored, logged, audited, or returned on list/revoke calls.
// - Only `secret_sha256` (lowercase 64-char hex SHA-256) is persisted.
// - Authentication enforces active principal state (`agent_principals.state === 'active'`),
//   unrevoked credential (`revoked_at is null`), and constant-time hash comparison.

import crypto from "node:crypto";
import type { AgentDeliveryCredentialSummary } from "@mike/contracts";
import { recordAudit, type AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import type {
  AgentDeliveryCredentialDeps,
  AgentDeliveryCredentialRow,
  AgentPrincipalRow,
  AuthenticatedDeliveryCredential,
  CreateAgentDeliveryCredentialInput,
  CreateAgentDeliveryCredentialResult,
  ListAgentDeliveryCredentialsInput,
  RevokeAgentDeliveryCredentialInput,
} from "./agentThreads.types";

const AGENT_PRINCIPALS_TABLE = "agent_principals";
const AGENT_DELIVERY_CREDENTIALS_TABLE = "agent_delivery_credentials";

// Never select `secret_sha256` on user-facing queries.
const SAFE_CREDENTIAL_COLUMNS = [
  "id",
  "principal_id",
  "label",
  "created_at",
  "last_used_at",
  "revoked_at",
].join(", ");

const AUTH_CREDENTIAL_COLUMNS = [
  "id",
  "principal_id",
  "secret_sha256",
  "revoked_at",
].join(", ");

export const DELIVERY_CREDENTIAL_PREFIX = "atc_";
const TOKEN_RANDOM_BYTES = 32;
const MAX_LABEL_LENGTH = 120;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const TOKEN_DISALLOWED_PATTERN = /[\s\u0000-\u001f\u007f]/;

type SafeCredentialRow = Omit<AgentDeliveryCredentialRow, "secret_sha256">;

function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function validateOptionalLabel(raw: unknown): ServiceResult<string | null> {
  if (raw === undefined || raw === null) return ok(null);
  if (typeof raw !== "string") {
    return failure("validation", "label must be a string or null.", "invalid_label");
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

function toSummary(row: SafeCredentialRow): AgentDeliveryCredentialSummary {
  return {
    id: row.id,
    principalId: row.principal_id,
    label: row.label ?? null,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    revokedAt: row.revoked_at ?? null,
  };
}

function auditWriter(
  db: Db,
  deps?: AgentDeliveryCredentialDeps,
): (event: AuditEventInput) => Promise<void> {
  return deps?.audit ?? ((event) => recordAudit(db, event));
}

async function loadOwnedPrincipal(
  db: Db,
  ownerUserId: string,
  principalId: unknown,
): Promise<ServiceResult<Pick<AgentPrincipalRow, "id" | "owner_user_id" | "state">>> {
  if (!isValidUuid(ownerUserId)) {
    return failure("validation", "ownerUserId must be a valid UUID.", "invalid_owner_id");
  }
  if (!isValidUuid(principalId)) {
    return failure("not_found", "Agent principal not found.", "agent_principal_not_found");
  }

  const { data, error } = await db
    .from(AGENT_PRINCIPALS_TABLE)
    .select("id, owner_user_id, state")
    .eq("id", principalId)
    .maybeSingle();
  if (error) return internalFailure(error);
  const principal = (data as Pick<AgentPrincipalRow, "id" | "owner_user_id" | "state"> | null) ?? null;
  if (!principal || principal.owner_user_id !== ownerUserId) {
    return failure("not_found", "Agent principal not found.", "agent_principal_not_found");
  }
  return ok(principal);
}

/**
 * Mint an external-runtime delivery bearer token for an owner's active
 * agent principal. Stores only SHA-256 of the token and returns the raw
 * token once.
 */
export async function createAgentDeliveryCredential(
  db: Db,
  input: CreateAgentDeliveryCredentialInput,
  deps: AgentDeliveryCredentialDeps = {},
): Promise<ServiceResult<CreateAgentDeliveryCredentialResult>> {
  const labelRes = validateOptionalLabel(input.label);
  if (!labelRes.ok) return labelRes;

  const principalRes = await loadOwnedPrincipal(db, input.ownerUserId, input.principalId);
  if (!principalRes.ok) return principalRes;
  const principal = principalRes.data;
  if (principal.state !== "active") {
    return failure(
      "conflict",
      "This agent principal has been revoked and cannot receive credentials.",
      "agent_principal_inactive",
    );
  }

  const token = `${DELIVERY_CREDENTIAL_PREFIX}${crypto.randomBytes(TOKEN_RANDOM_BYTES).toString("base64url")}`;
  const secretSha256 = sha256Hex(token);

  const { data, error } = await db
    .from(AGENT_DELIVERY_CREDENTIALS_TABLE)
    .insert({
      principal_id: principal.id,
      secret_sha256: secretSha256,
      label: labelRes.data,
    })
    .select(SAFE_CREDENTIAL_COLUMNS)
    .single();
  if (error || !data) return internalFailure(error ?? new Error("credential insert returned no row"));

  const created = data as SafeCredentialRow;
  const audit = auditWriter(db, deps);
  await audit({
    userId: input.ownerUserId,
    action: "agent.credential.created",
    surface: "agent-threads",
    detail: {
      credentialId: created.id,
      principalId: created.principal_id,
    },
  });

  return ok({
    credential: toSummary(created),
    token,
  });
}

/** List metadata for all delivery credentials belonging to an owner's principal. */
export async function listAgentDeliveryCredentials(
  db: Db,
  input: ListAgentDeliveryCredentialsInput,
): Promise<ServiceResult<AgentDeliveryCredentialSummary[]>> {
  const principalRes = await loadOwnedPrincipal(db, input.ownerUserId, input.principalId);
  if (!principalRes.ok) return principalRes;

  const { data, error } = await db
    .from(AGENT_DELIVERY_CREDENTIALS_TABLE)
    .select(SAFE_CREDENTIAL_COLUMNS)
    .eq("principal_id", principalRes.data.id)
    .order("created_at", { ascending: false });
  if (error) return internalFailure(error);

  const rows = (data as SafeCredentialRow[] | null) ?? [];
  return ok(rows.map(toSummary));
}

/** Idempotently revoke one delivery credential belonging to an owner's principal. */
export async function revokeAgentDeliveryCredential(
  db: Db,
  input: RevokeAgentDeliveryCredentialInput,
  deps: AgentDeliveryCredentialDeps = {},
): Promise<ServiceResult<AgentDeliveryCredentialSummary>> {
  const principalRes = await loadOwnedPrincipal(db, input.ownerUserId, input.principalId);
  if (!principalRes.ok) return principalRes;
  if (!isValidUuid(input.credentialId)) {
    return failure("not_found", "Delivery credential not found.", "delivery_credential_not_found");
  }

  const { data: existingData, error: findError } = await db
    .from(AGENT_DELIVERY_CREDENTIALS_TABLE)
    .select(SAFE_CREDENTIAL_COLUMNS)
    .eq("id", input.credentialId)
    .eq("principal_id", principalRes.data.id)
    .maybeSingle();
  if (findError) return internalFailure(findError);
  const existing = (existingData as SafeCredentialRow | null) ?? null;
  if (!existing) {
    return failure("not_found", "Delivery credential not found.", "delivery_credential_not_found");
  }
  if (existing.revoked_at !== null) {
    return ok(toSummary(existing));
  }

  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const { data: updatedData, error: updateError } = await db
    .from(AGENT_DELIVERY_CREDENTIALS_TABLE)
    .update({ revoked_at: nowIso })
    .eq("id", existing.id)
    .eq("principal_id", principalRes.data.id)
    .is("revoked_at", null)
    .select(SAFE_CREDENTIAL_COLUMNS)
    .maybeSingle();
  if (updateError) return internalFailure(updateError);

  let updated = (updatedData as SafeCredentialRow | null) ?? null;
  if (!updated) {
    const { data: rereadData, error: rereadError } = await db
      .from(AGENT_DELIVERY_CREDENTIALS_TABLE)
      .select(SAFE_CREDENTIAL_COLUMNS)
      .eq("id", existing.id)
      .eq("principal_id", principalRes.data.id)
      .maybeSingle();
    if (rereadError) return internalFailure(rereadError);
    updated = (rereadData as SafeCredentialRow | null) ?? null;
    if (!updated) {
      return failure("not_found", "Delivery credential not found.", "delivery_credential_not_found");
    }
    return ok(toSummary(updated));
  }

  const audit = auditWriter(db, deps);
  await audit({
    userId: input.ownerUserId,
    action: "agent.credential.revoked",
    surface: "agent-threads",
    detail: {
      credentialId: updated.id,
      principalId: updated.principal_id,
    },
  });

  return ok(toSummary(updated));
}

/**
 * Authenticate an external runtime's bearer delivery credential.
 * Returns `{ credentialId, principalId, ownerUserId }` when active and valid,
 * or `null` when missing/invalid/revoked/principal-revoked.
 */
export async function authenticateDeliveryCredential(
  db: Db,
  rawToken: unknown,
  deps: Pick<AgentDeliveryCredentialDeps, "now"> = {},
): Promise<ServiceResult<AuthenticatedDeliveryCredential | null>> {
  if (
    typeof rawToken !== "string" ||
    !rawToken.startsWith(DELIVERY_CREDENTIAL_PREFIX) ||
    rawToken.length < 20 ||
    rawToken.length > 200 ||
    TOKEN_DISALLOWED_PATTERN.test(rawToken)
  ) {
    return ok(null);
  }

  const tokenHash = sha256Hex(rawToken);
  const { data: credData, error: credError } = await db
    .from(AGENT_DELIVERY_CREDENTIALS_TABLE)
    .select(AUTH_CREDENTIAL_COLUMNS)
    .eq("secret_sha256", tokenHash)
    .is("revoked_at", null)
    .maybeSingle();
  if (credError) return internalFailure(credError);

  const cred = (credData as Pick<
    AgentDeliveryCredentialRow,
    "id" | "principal_id" | "secret_sha256" | "revoked_at"
  > | null) ?? null;
  if (!cred || cred.revoked_at !== null || !HEX_SHA256_PATTERN.test(cred.secret_sha256)) {
    return ok(null);
  }

  const storedDigest = Buffer.from(cred.secret_sha256, "hex");
  const candidateDigest = Buffer.from(tokenHash, "hex");
  if (storedDigest.length !== candidateDigest.length || !crypto.timingSafeEqual(storedDigest, candidateDigest)) {
    return ok(null);
  }

  const { data: principalData, error: principalError } = await db
    .from(AGENT_PRINCIPALS_TABLE)
    .select("id, owner_user_id, state")
    .eq("id", cred.principal_id)
    .maybeSingle();
  if (principalError) return internalFailure(principalError);

  const principal = (principalData as Pick<
    AgentPrincipalRow,
    "id" | "owner_user_id" | "state"
  > | null) ?? null;
  if (!principal || principal.state !== "active") {
    return ok(null);
  }

  // Best-effort last_used_at update; do not block delivery if timestamp write fails.
  try {
    const nowIso = (deps.now ?? (() => new Date()))().toISOString();
    await db
      .from(AGENT_DELIVERY_CREDENTIALS_TABLE)
      .update({ last_used_at: nowIso })
      .eq("id", cred.id)
      .is("revoked_at", null);
  } catch {
    // Non-fatal by design.
  }

  return ok({
    credentialId: cred.id,
    principalId: principal.id,
    ownerUserId: principal.owner_user_id,
  });
}

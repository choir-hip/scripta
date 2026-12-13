// Row types, the localpart format and the re-authentication password, shared
// by the module's topic files (not exported through the facade).
import crypto from "node:crypto";
import { carriesProductName } from "../../lib/matrixIdentityConfig";

export const MATRIX_ACCOUNTS_TABLE = "matrix_accounts";
export const AGENT_PRINCIPALS_TABLE = "agent_principals";
export const AGENT_THREAD_GRANTS_TABLE = "agent_thread_grants";
export const AGENT_DELIVERY_CREDENTIALS_TABLE = "agent_delivery_credentials";

export type MatrixAccountKind = "person" | "reset_sink" | "agent";
export type MatrixAccountState = "provisioning" | "active" | "conflict" | "deactivating" | "deactivated";

export const AGENT_RUNTIMES = ["private-agent", "computer"] as const;
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number];

export const AGENT_PRINCIPAL_STATES = ["active", "revoked"] as const;
export type AgentPrincipalState = (typeof AGENT_PRINCIPAL_STATES)[number];

export const AGENT_GRANT_REVOKE_REASONS = [
  "owner",
  "removed",
  "owner-left",
  "offboarding",
  "account-deleted",
  "identity-changed",
  "expired",
] as const;
export type AgentGrantRevokeReason = (typeof AGENT_GRANT_REVOKE_REASONS)[number];

/**
 * Fixed neutral homeserver display name for provisioned agent principals (§C.8):
 * never user/agent free text and never the product name.
 */
export const AGENT_DISPLAY_NAME = "Agent";

/** One row of public.matrix_accounts (backend/migrations/20261211_01_matrix_accounts.sql & 20261213_01_agent_threads.sql). */
export interface MatrixAccountRow {
  id: string;
  /**
   * `person`: a human user's account;
   * `reset_sink`: the one owner-less account per home that closes reset sessions (matrixIdentity.sink.ts);
   * `agent`: a write-only agent principal account (`^a[a-z2-7]{20}$`).
   */
  kind: MatrixAccountKind;
  /** Null only on a closed row whose owner was deleted (a tombstone) or on `reset_sink`. */
  owner_user_id: string | null;
  server_name: string;
  localpart: string;
  state: MatrixAccountState;
  reauth_secret_ciphertext: string | null;
  reauth_secret_iv: string | null;
  reauth_secret_tag: string | null;
  provisioning_attempts: number;
  provisioning_lease_until: string | null;
  created_at: string;
  updated_at: string;
  provisioned_at: string | null;
  conflict_detected_at: string | null;
  deactivation_requested_at: string | null;
  deactivated_at: string | null;
  /** When recent identity resets were authorised (database time); at most three in any 24 hours. */
  identity_reset_times: unknown[];
  /** The interactive-auth session of the reset just authorised, sealed; null once closed. */
  identity_reset_session_ciphertext: string | null;
  identity_reset_session_iv: string | null;
  identity_reset_session_tag: string | null;
  /** When the backend closes that session at the latest. */
  identity_reset_session_close_after: string | null;
}

export const MATRIX_ACCOUNT_COLUMNS = [
  "id",
  "kind",
  "owner_user_id",
  "server_name",
  "localpart",
  "state",
  "reauth_secret_ciphertext",
  "reauth_secret_iv",
  "reauth_secret_tag",
  "provisioning_attempts",
  "provisioning_lease_until",
  "created_at",
  "updated_at",
  "provisioned_at",
  "conflict_detected_at",
  "deactivation_requested_at",
  "deactivated_at",
  "identity_reset_times",
  "identity_reset_session_ciphertext",
  "identity_reset_session_iv",
  "identity_reset_session_tag",
  "identity_reset_session_close_after",
].join(", ");

export interface AgentPrincipalRow {
  id: string;
  matrix_account_id: string;
  owner_user_id: string;
  runtime: AgentRuntime;
  device_id: string | null;
  state: AgentPrincipalState;
  created_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
}

export const AGENT_PRINCIPAL_COLUMNS = [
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

/** A person's localpart: `p` and 20 characters of lower-case base32 (RFC 4648). */
export const PERSON_LOCALPART = /^p[a-z2-7]{20}$/;
/** An agent principal's localpart: `a` and 20 characters of lower-case base32 (RFC 4648). */
export const AGENT_LOCALPART = /^a[a-z2-7]{20}$/;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * A new random person localpart (100 bits). Never derived from the account
 * id, the email, the display name or the product name: it goes into
 * permanent room state on every home that federates with this one.
 */
export function newPersonLocalpart(
  randomIndex: (size: number) => number = crypto.randomInt,
  productName?: string,
): string {
  for (;;) {
    let out = "p";
    for (let i = 0; i < 20; i += 1) out += BASE32[randomIndex(BASE32.length)];
    // Random letters can spell a short product name (about 1 in 60,000 for a
    // four-letter one); such a draw is thrown away rather than published.
    if (!carriesProductName(out, productName)) return out;
  }
}

/**
 * A new random agent localpart (100 bits, `a` + 20 base32 chars).
 * Uses `crypto.randomBytes` by default so each character draws 5 uniform bits.
 */
export function newAgentLocalpart(
  randomIndex?: (size: number) => number,
  productName?: string,
): string {
  for (;;) {
    let out = "a";
    if (randomIndex) {
      for (let i = 0; i < 20; i += 1) out += BASE32[randomIndex(BASE32.length)];
    } else {
      const bytes = crypto.randomBytes(20);
      for (let i = 0; i < 20; i += 1) out += BASE32[bytes[i]! & 31];
    }
    if (!carriesProductName(out, productName)) return out;
  }
}

export function isPersonLocalpart(value: unknown): value is string {
  return typeof value === "string" && PERSON_LOCALPART.test(value);
}

export function isAgentLocalpart(value: unknown): value is string {
  return typeof value === "string" && AGENT_LOCALPART.test(value);
}

export function matrixUserId(localpart: string, serverName: string): string {
  return `@${localpart}:${serverName}`;
}

/** The secret's associated-data binding: the row it was sealed for. */
export function secretBinding(row: Pick<MatrixAccountRow, "id" | "owner_user_id" | "server_name" | "localpart">): {
  accountId: string;
  ownerUserId: string;
  serverName: string;
  localpart: string;
} {
  return { accountId: row.id, ownerUserId: row.owner_user_id ?? "", serverName: row.server_name, localpart: row.localpart };
}

/**
 * The account's re-authentication password: 256 bits from the CSPRNG. Under
 * `password_config: only_for_reauth` it cannot sign in; it is the only thing
 * that can authorise replacing the account's cross-signing identity. Never
 * returned by a route and never logged.
 */
export function newReauthPassword(): string {
  return crypto.randomBytes(32).toString("base64url");
}

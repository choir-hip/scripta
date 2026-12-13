import type { AuditEventInput } from "../../lib/audit";
import type { ServiceResult } from "../../lib/serviceResult";

export const EMBED_KINDS = [
  "document",
  "image",
  "video",
  "audio",
  "interactive_code",
  "external",
] as const;

export type EmbedKind = (typeof EMBED_KINDS)[number];

export const AGENT_RUNTIMES = ["private-agent", "computer"] as const;
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number];

export const AGENT_PRINCIPAL_STATES = ["active", "revoked"] as const;
export type AgentPrincipalState = (typeof AGENT_PRINCIPAL_STATES)[number];

export const AGENT_GRANT_STATES = ["pending", "active", "revoked"] as const;
export type AgentGrantState = (typeof AGENT_GRANT_STATES)[number];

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

export const AGENT_DELIVERY_STATES = ["queued", "sent", "refused", "failed"] as const;
export type AgentDeliveryState = (typeof AGENT_DELIVERY_STATES)[number];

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

export interface AgentThreadGrantRow {
  id: string;
  principal_id: string;
  owner_user_id: string;
  room_id: string;
  label: string;
  kinds: EmbedKind[];
  max_per_hour: number;
  max_per_day: number;
  standing: boolean;
  expires_at: string;
  state: AgentGrantState;
  revoke_reason: AgentGrantRevokeReason | null;
  created_at: string;
  activated_at: string | null;
  revoked_at: string | null;
}

export interface AgentDeliveryCredentialRow {
  id: string;
  principal_id: string;
  secret_sha256: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface AgentDeliveryRow {
  id: string;
  grant_id: string;
  principal_id: string;
  txn_id: string;
  kind: EmbedKind;
  url_host: string;
  url_sha256: string;
  event_id: string | null;
  state: AgentDeliveryState;
  refusal_code: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface CreateAgentThreadGrantInput {
  ownerUserId: string;
  principalId: unknown;
  roomId: unknown;
  label: unknown;
  kinds?: unknown;
  maxPerHour?: unknown;
  maxPerDay?: unknown;
  standing?: unknown;
  expiresInDays?: unknown;
}

export interface ListAgentThreadGrantsInput {
  ownerUserId: string;
  roomId?: unknown;
  includeRevoked?: boolean;
}

export interface RevokeAgentThreadGrantInput {
  grantId: unknown;
  actorUserId?: string;
  reason: unknown;
}

export interface RevokeGrantsForOwnerInput {
  ownerUserId: string;
  orgId?: string;
  reason?: AgentGrantRevokeReason;
}

export interface RevokeGrantsForOwnerResult {
  revokedGrants: number;
  deactivatedPrincipals: number;
}

export interface RevokeGrantsForRoomInput {
  roomId: unknown;
  reason?: AgentGrantRevokeReason;
}

export interface RevokeGrantsForRoomResult {
  revokedGrants: number;
}

export type RoomMembershipStatus =
  | { ok: true; joined: boolean }
  | { ok: false; unconfigured?: boolean; error: unknown };

export type RoomMembershipChecker = (args: {
  roomId: string;
  matrixUserId: string;
}) => Promise<RoomMembershipStatus>;

export type OwnerAccountLookup = (
  userId: string,
) => Promise<
  ServiceResult<
    | { enabled: false }
    | { enabled: true; state: "none" | "provisioning" | "active" | "unavailable"; user_id: string | null }
  >
>;

export interface AgentThreadGrantDeps {
  now?: () => Date;
  checkRoomMembership?: RoomMembershipChecker;
  getOwnerAccount?: OwnerAccountLookup;
  audit?: (event: AuditEventInput) => Promise<void>;
}

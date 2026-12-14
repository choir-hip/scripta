import type {
  AgentDeliveryCredentialSummary,
  AgentDeliveryState as ContractAgentDeliveryState,
  AgentDeliverySummary,
  ArtifactEmbedContent,
  DeliverEmbedResponse,
} from "@mike/contracts";
import type { AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import type { ServiceResult } from "../../lib/serviceResult";
import type { resolveOwnLivePublicationByUrl } from "../publications/publications.service";

export const AGENT_EMBED_DELIVERY_JOB = "agent_threads.deliver_embed" as const;
export const DEFAULT_PRINCIPAL_MAX_PER_DAY = 200;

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
export type AgentDeliveryState = ContractAgentDeliveryState;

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
  actorUserId?: string;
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

export interface CreateAgentDeliveryCredentialInput {
  ownerUserId: string;
  principalId: unknown;
  label?: unknown;
}

export interface CreateAgentDeliveryCredentialResult {
  credential: AgentDeliveryCredentialSummary;
  token: string;
}

export interface ListAgentDeliveryCredentialsInput {
  ownerUserId: string;
  principalId: unknown;
}

export interface RevokeAgentDeliveryCredentialInput {
  ownerUserId: string;
  principalId: unknown;
  credentialId: unknown;
}

export interface AuthenticatedDeliveryCredential {
  credentialId: string;
  principalId: string;
  ownerUserId: string;
}

export interface AgentDeliveryCredentialDeps {
  now?: () => Date;
  audit?: (event: AuditEventInput) => Promise<void>;
}

export interface DeliverEmbedInput {
  grantId: unknown;
  txnId: unknown;
  kind: unknown;
  url: unknown;
  title?: unknown;
  mimeType?: unknown;
  sizeBytes?: unknown;
  callerPrincipalId?: string;
  callerOwnerUserId?: string;
}

export type DeliverEmbedResult = DeliverEmbedResponse;

export interface ListAgentGrantDeliveriesInput {
  ownerUserId: string;
  grantId: unknown;
  limit?: unknown;
}

export type AgentDeliveryView = AgentDeliverySummary;

export interface AgentEmbedDeliveryJobPayload {
  deliveryId: string;
  grantId: string;
  principalId: string;
  roomId: string;
  txnId: string;
  embed: ArtifactEmbedContent;
}

export interface AgentDeliveryDeps {
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  audit?: (event: AuditEventInput) => Promise<void>;
  enqueueJob?: (
    db: Db,
    input: {
      kind: string;
      payload: Record<string, unknown>;
      dedupeKey?: string;
      maxAttempts?: number;
    },
  ) => Promise<{ id: string | null; deduped: boolean }>;
  resolvePublication?: typeof resolveOwnLivePublicationByUrl;
  resolveOwnerMatrixUserId?: (ownerUserId: string) => Promise<string | null>;
}

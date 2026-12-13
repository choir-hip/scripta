import type {
  ArtifactEmbedKind,
  SafetyBlockEntry,
  SafetyBlockKind,
  SafetyReportFrankedPayload,
  SafetyReportReason,
  SafetyReportResponse,
  SafetyReportStatus,
  SafetyReportTargetKind,
  SafetyReviewQueueReport,
  TermsAcceptanceStatusResponse,
} from "@mike/contracts";
import type { AuditEventInput } from "../../lib/audit";

export const SAFETY_REPORT_TARGET_KINDS = ["message", "user", "embed"] as const;

export const SAFETY_REPORT_REASONS = [
  "harassment",
  "spam",
  "impersonation",
  "illegal_content",
  "malicious_link",
  "other",
] as const;

export const SAFETY_REPORT_STATUSES = [
  "open",
  "reviewing",
  "actioned",
  "dismissed",
] as const;

export const SAFETY_REPORT_RESOLVE_STATUSES = [
  "reviewing",
  "actioned",
  "dismissed",
] as const;

export const SAFETY_BLOCK_KINDS = ["user", "server"] as const;

export const SAFETY_FRANKED_PAYLOAD_KEYS = [
  "body",
  "embedUrl",
  "embedTitle",
  "embedKind",
  "senderDeviceId",
] as const;

export const SAFETY_EMBED_KINDS: readonly ArtifactEmbedKind[] = [
  "document",
  "image",
  "video",
  "audio",
  "interactive_code",
  "external",
];

export const SAFETY_FRANKED_PAYLOAD_MAX_BYTES = 8192;
export const SAFETY_TEXT_MAX_CHARS = 1000;

export interface SafetyReportRow {
  id: string;
  reporter_user_id: string;
  target_kind: SafetyReportTargetKind;
  room_id: string | null;
  event_id: string | null;
  reported_matrix_user_id: string | null;
  reported_server_name: string | null;
  reason: SafetyReportReason;
  details: string | null;
  franked_payload: SafetyReportFrankedPayload | null;
  review_queue: string;
  status: SafetyReportStatus;
  reviewer_user_id: string | null;
  resolution_note: string | null;
  created_at: string;
  reviewed_at: string | null;
}

export interface SafetyBlockRow {
  id: string;
  blocker_user_id: string;
  block_kind: SafetyBlockKind;
  target: string;
  created_at: string;
}

export interface UserTermsAcceptanceRow {
  id: string;
  user_id: string;
  terms_version: string;
  accepted_at: string;
}

export interface SafetyServiceDeps {
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  audit?: (event: AuditEventInput) => Promise<void>;
}

export interface CreateSafetyReportInput {
  reporterUserId: string;
  targetKind: unknown;
  roomId?: unknown;
  eventId?: unknown;
  reportedMatrixUserId?: unknown;
  reportedServerName?: unknown;
  reason: unknown;
  details?: unknown;
  frankedPayload?: unknown;
}

export interface ListOwnSafetyReportsInput {
  reporterUserId: string;
}

export interface ListReviewQueueReportsInput {
  status?: unknown;
  limit?: unknown;
}

export interface ResolveSafetyReportInput {
  reportId: unknown;
  reviewerUserId: string;
  status: unknown;
  resolutionNote?: unknown;
}

export interface CheckSafetyReviewerInput {
  userId: string;
  userEmail?: string;
}

export interface ListUserBlocksInput {
  userId: string;
}

export interface AddUserBlockInput {
  userId: string;
  blockKind: unknown;
  target: unknown;
}

export interface RemoveUserBlockInput {
  userId: string;
  blockId: unknown;
}

export interface GetTermsAcceptanceStatusInput {
  userId: string;
}

export interface RecordTermsAcceptanceInput {
  userId: string;
  termsVersion: unknown;
}

export type {
  SafetyBlockEntry,
  SafetyBlockKind,
  SafetyReportFrankedPayload,
  SafetyReportReason,
  SafetyReportResponse,
  SafetyReportStatus,
  SafetyReportTargetKind,
  SafetyReviewQueueReport,
  TermsAcceptanceStatusResponse,
};

import type { Db } from "../../lib/db";
import {
  failure,
  internalFailure,
  ok,
  type ServiceResult,
} from "../../lib/serviceResult";
import {
  auditWriter,
  hasControlOrLoneSurrogate,
  hasOwn,
  isPlainObject,
  isValidMatrixEventId,
  isValidServerName,
  isValidUuid,
  normalizeServerName,
  parseMatrixRoomId,
  parseMatrixUserId,
  validateOptionalBoundedText,
} from "./safety.shared";
import {
  SAFETY_EMBED_KINDS,
  SAFETY_FRANKED_PAYLOAD_KEYS,
  SAFETY_FRANKED_PAYLOAD_MAX_BYTES,
  SAFETY_REPORT_REASONS,
  SAFETY_REPORT_RESOLVE_STATUSES,
  SAFETY_REPORT_STATUSES,
  SAFETY_REPORT_TARGET_KINDS,
  type CheckSafetyReviewerInput,
  type CreateSafetyReportInput,
  type ListOwnSafetyReportsInput,
  type ListReviewQueueReportsInput,
  type ResolveSafetyReportInput,
  type SafetyReportFrankedPayload,
  type SafetyReportReason,
  type SafetyReportResponse,
  type SafetyReportRow,
  type SafetyReportStatus,
  type SafetyReportTargetKind,
  type SafetyReviewQueueReport,
  type SafetyServiceDeps,
} from "./safety.types";

const SAFETY_REPORTS_TABLE = "safety_reports";
const ORG_MEMBERS_TABLE = "org_members";

export const DEFAULT_SAFETY_REVIEW_QUEUE = "operator-safety";
const MAX_REVIEW_QUEUE_NAME_LENGTH = 64;
const DEFAULT_REVIEW_QUEUE_LIMIT = 50;
const MAX_REVIEW_QUEUE_LIMIT = 200;
const MAX_EMBED_URL_LENGTH = 2048;
const MAX_EMBED_TITLE_LENGTH = 500;
const MAX_DEVICE_ID_LENGTH = 255;

const OWN_REPORT_COLUMNS = [
  "id",
  "target_kind",
  "reason",
  "status",
  "review_queue",
  "created_at",
].join(", ");

const REVIEW_REPORT_COLUMNS = [
  "id",
  "reporter_user_id",
  "target_kind",
  "room_id",
  "event_id",
  "reported_matrix_user_id",
  "reported_server_name",
  "reason",
  "details",
  "franked_payload",
  "review_queue",
  "status",
  "reviewer_user_id",
  "resolution_note",
  "created_at",
  "reviewed_at",
].join(", ");

const TARGET_KIND_SET = new Set<string>(SAFETY_REPORT_TARGET_KINDS);
const REASON_SET = new Set<string>(SAFETY_REPORT_REASONS);
const STATUS_SET = new Set<string>(SAFETY_REPORT_STATUSES);
const RESOLVE_STATUS_SET = new Set<string>(SAFETY_REPORT_RESOLVE_STATUSES);
const FRANKED_KEY_SET = new Set<string>(SAFETY_FRANKED_PAYLOAD_KEYS);
const EMBED_KIND_SET = new Set<string>(SAFETY_EMBED_KINDS);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const textEncoder = new TextEncoder();

export function safetyReviewQueueName(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.SAFETY_REVIEW_QUEUE?.trim();
  if (
    configured &&
    configured.length <= MAX_REVIEW_QUEUE_NAME_LENGTH &&
    !hasControlOrLoneSurrogate(configured, false)
  ) {
    return configured;
  }
  return DEFAULT_SAFETY_REVIEW_QUEUE;
}

function csvSet(raw: string | undefined, lowercase = false): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((entry) => {
        const trimmed = entry.trim();
        return lowercase ? trimmed.toLowerCase() : trimmed;
      })
      .filter(Boolean),
  );
}

/**
 * Authorize access to the human safety review queue.
 *
 * Fails closed unless the caller matches an explicit operator reviewer
 * allowlist (`SAFETY_REVIEWER_USER_IDS` or confirmed `SAFETY_REVIEWER_EMAILS`)
 * or holds `admin` in the designated `SAFETY_OPERATOR_ORG_ID` organization.
 * Arbitrary org admins cannot view platform-wide safety reports.
 */
export async function isSafetyReviewer(
  db: Db,
  input: CheckSafetyReviewerInput,
  deps?: SafetyServiceDeps,
): Promise<ServiceResult<boolean>> {
  const env = deps?.env ?? process.env;
  const reviewerIds = csvSet(env.SAFETY_REVIEWER_USER_IDS, false);
  if (reviewerIds.has(input.userId)) return ok(true);

  const reviewerEmails = csvSet(env.SAFETY_REVIEWER_EMAILS, true);
  if (input.userEmail && reviewerEmails.has(input.userEmail.trim().toLowerCase())) {
    return ok(true);
  }

  const operatorOrgId = env.SAFETY_OPERATOR_ORG_ID?.trim();
  if (!operatorOrgId || !isValidUuid(operatorOrgId)) {
    return ok(false);
  }

  const { data, error } = await db
    .from(ORG_MEMBERS_TABLE)
    .select("role")
    .eq("org_id", operatorOrgId)
    .eq("user_id", input.userId)
    .maybeSingle();

  if (error) return internalFailure(error);
  const membership = data as { role?: string } | null;
  return ok(membership?.role === "admin");
}

function validateFrankedPayload(
  raw: unknown,
): ServiceResult<SafetyReportFrankedPayload | null> {
  if (raw === undefined || raw === null) return ok(null);
  if (!isPlainObject(raw)) {
    return failure(
      "validation",
      "frankedPayload must be a plain JSON object.",
      "invalid_franked_payload",
    );
  }

  // Reject explicit prototype-polluting keys even before checking allowlisted keys.
  for (const forbidden of FORBIDDEN_PROTO_KEYS) {
    if (hasOwn(raw, forbidden)) {
      return failure(
        "validation",
        "frankedPayload contains a forbidden property key.",
        "invalid_franked_payload",
      );
    }
  }

  const keys = Object.getOwnPropertyNames(raw);
  for (const key of keys) {
    if (!FRANKED_KEY_SET.has(key)) {
      return failure(
        "validation",
        `frankedPayload contains an unsupported key: ${key}.`,
        "invalid_franked_payload",
      );
    }
  }

  let rawSerialized: string;
  try {
    rawSerialized = JSON.stringify(raw);
  } catch {
    return failure(
      "validation",
      "frankedPayload must be JSON-serializable.",
      "invalid_franked_payload",
    );
  }
  if (
    textEncoder.encode(rawSerialized).byteLength >
    SAFETY_FRANKED_PAYLOAD_MAX_BYTES
  ) {
    return failure(
      "validation",
      `frankedPayload must not exceed ${SAFETY_FRANKED_PAYLOAD_MAX_BYTES} bytes.`,
      "franked_payload_too_large",
    );
  }

  const sanitized: SafetyReportFrankedPayload = {};

  if (raw.body !== undefined) {
    if (typeof raw.body !== "string" || hasControlOrLoneSurrogate(raw.body, true)) {
      return failure(
        "validation",
        "frankedPayload.body must be a valid string.",
        "invalid_franked_payload",
      );
    }
    sanitized.body = raw.body;
  }

  if (raw.embedUrl !== undefined) {
    if (
      typeof raw.embedUrl !== "string" ||
      raw.embedUrl.length === 0 ||
      raw.embedUrl.length > MAX_EMBED_URL_LENGTH ||
      hasControlOrLoneSurrogate(raw.embedUrl, false)
    ) {
      return failure(
        "validation",
        "frankedPayload.embedUrl must be a valid URL string.",
        "invalid_franked_payload",
      );
    }
    sanitized.embedUrl = raw.embedUrl;
  }

  if (raw.embedTitle !== undefined) {
    if (
      typeof raw.embedTitle !== "string" ||
      raw.embedTitle.length === 0 ||
      raw.embedTitle.length > MAX_EMBED_TITLE_LENGTH ||
      hasControlOrLoneSurrogate(raw.embedTitle, true)
    ) {
      return failure(
        "validation",
        "frankedPayload.embedTitle must be a valid string.",
        "invalid_franked_payload",
      );
    }
    sanitized.embedTitle = raw.embedTitle;
  }

  if (raw.embedKind !== undefined) {
    if (typeof raw.embedKind !== "string" || !EMBED_KIND_SET.has(raw.embedKind)) {
      return failure(
        "validation",
        "frankedPayload.embedKind must be a supported embed kind.",
        "invalid_franked_payload",
      );
    }
    sanitized.embedKind = raw.embedKind as SafetyReportFrankedPayload["embedKind"];
  }

  if (raw.senderDeviceId !== undefined) {
    if (
      typeof raw.senderDeviceId !== "string" ||
      raw.senderDeviceId.length === 0 ||
      raw.senderDeviceId.length > MAX_DEVICE_ID_LENGTH ||
      hasControlOrLoneSurrogate(raw.senderDeviceId, false)
    ) {
      return failure(
        "validation",
        "frankedPayload.senderDeviceId must be a valid device id.",
        "invalid_franked_payload",
      );
    }
    sanitized.senderDeviceId = raw.senderDeviceId;
  }

  if (Object.keys(sanitized).length === 0) {
    return failure(
      "validation",
      "frankedPayload must contain at least one allowed field.",
      "invalid_franked_payload",
    );
  }

  const sanitizedSerialized = JSON.stringify(sanitized);
  if (
    textEncoder.encode(sanitizedSerialized).byteLength >
    SAFETY_FRANKED_PAYLOAD_MAX_BYTES
  ) {
    return failure(
      "validation",
      `frankedPayload must not exceed ${SAFETY_FRANKED_PAYLOAD_MAX_BYTES} bytes.`,
      "franked_payload_too_large",
    );
  }

  return ok(sanitized);
}

function toOwnReportResponse(row: SafetyReportRow): SafetyReportResponse {
  return {
    id: row.id,
    targetKind: row.target_kind,
    reason: row.reason,
    status: row.status,
    reviewQueue: row.review_queue,
    createdAt: row.created_at,
  };
}

function toReviewQueueReport(row: SafetyReportRow): SafetyReviewQueueReport {
  return {
    id: row.id,
    reporterUserId: row.reporter_user_id,
    targetKind: row.target_kind,
    roomId: row.room_id,
    eventId: row.event_id,
    reportedMatrixUserId: row.reported_matrix_user_id,
    reportedServerName: row.reported_server_name,
    reason: row.reason,
    details: row.details,
    frankedPayload: row.franked_payload,
    reviewQueue: row.review_queue,
    status: row.status,
    reviewerUserId: row.reviewer_user_id,
    resolutionNote: row.resolution_note,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
  };
}

/** Submit an in-app report (human message, user, or embed) to the named human review queue. */
export async function createSafetyReport(
  db: Db,
  input: CreateSafetyReportInput,
  deps?: SafetyServiceDeps,
): Promise<ServiceResult<SafetyReportResponse>> {
  if (typeof input.targetKind !== "string" || !TARGET_KIND_SET.has(input.targetKind)) {
    return failure("validation", "Invalid safety report targetKind.", "invalid_target_kind");
  }
  const targetKind = input.targetKind as SafetyReportTargetKind;

  if (typeof input.reason !== "string" || !REASON_SET.has(input.reason)) {
    return failure("validation", "Invalid safety report reason.", "invalid_reason");
  }
  const reason = input.reason as SafetyReportReason;

  const requiresEventTarget = targetKind === "message" || targetKind === "embed";

  let roomId: string | null = null;
  let roomServerName: string | null = null;
  if (input.roomId !== undefined && input.roomId !== null) {
    const parsedRoom = parseMatrixRoomId(input.roomId);
    if (!parsedRoom) {
      return failure("validation", "roomId must be a valid Matrix room ID.", "invalid_room_id");
    }
    roomId = parsedRoom.roomId;
    roomServerName = parsedRoom.serverName;
  } else if (requiresEventTarget) {
    return failure("validation", "roomId is required for message and embed reports.", "invalid_room_id");
  }

  let eventId: string | null = null;
  if (input.eventId !== undefined && input.eventId !== null) {
    if (!isValidMatrixEventId(input.eventId)) {
      return failure("validation", "eventId must be a valid Matrix event ID.", "invalid_event_id");
    }
    eventId = input.eventId;
  } else if (requiresEventTarget) {
    return failure("validation", "eventId is required for message and embed reports.", "invalid_event_id");
  }

  let reportedMatrixUserId: string | null = null;
  let userServerName: string | null = null;
  if (input.reportedMatrixUserId !== undefined && input.reportedMatrixUserId !== null) {
    const parsedUser = parseMatrixUserId(input.reportedMatrixUserId);
    if (!parsedUser) {
      return failure(
        "validation",
        "reportedMatrixUserId must be a valid Matrix user ID.",
        "invalid_reported_user_id",
      );
    }
    reportedMatrixUserId = parsedUser.userId;
    userServerName = parsedUser.serverName;
  } else if (targetKind === "user") {
    return failure(
      "validation",
      "reportedMatrixUserId is required for user reports.",
      "invalid_reported_user_id",
    );
  }

  let explicitServerName: string | null = null;
  if (input.reportedServerName !== undefined && input.reportedServerName !== null) {
    if (!isValidServerName(input.reportedServerName)) {
      return failure(
        "validation",
        "reportedServerName must be a valid Matrix server name.",
        "invalid_server_name",
      );
    }
    explicitServerName = normalizeServerName(input.reportedServerName);
    if (userServerName && explicitServerName !== userServerName) {
      return failure(
        "validation",
        "reportedServerName does not match reportedMatrixUserId.",
        "invalid_server_name",
      );
    }
  }

  const reportedServerName = explicitServerName ?? userServerName ?? roomServerName ?? null;

  const detailsResult = validateOptionalBoundedText(
    input.details,
    "details",
    "invalid_details",
  );
  if (!detailsResult.ok) return detailsResult;

  const frankedResult = validateFrankedPayload(input.frankedPayload);
  if (!frankedResult.ok) return frankedResult;

  const reviewQueue = safetyReviewQueueName(deps?.env);

  const { data, error } = await db
    .from(SAFETY_REPORTS_TABLE)
    .insert({
      reporter_user_id: input.reporterUserId,
      target_kind: targetKind,
      room_id: roomId,
      event_id: eventId,
      reported_matrix_user_id: reportedMatrixUserId,
      reported_server_name: reportedServerName,
      reason,
      details: detailsResult.data,
      franked_payload: frankedResult.data,
      review_queue: reviewQueue,
      status: "open",
    })
    .select(OWN_REPORT_COLUMNS)
    .single();

  if (error) return internalFailure(error);

  const row = data as SafetyReportRow;
  // Privacy invariant: NEVER log `details` or `frankedPayload` in audit metadata.
  await auditWriter(db, deps)({
    userId: input.reporterUserId,
    action: "safety.report.created",
    surface: "safety",
    detail: {
      reportId: row.id,
      targetKind,
      reason,
      reviewQueue,
      hasFrankedPayload: frankedResult.data !== null,
      ...(reportedServerName ? { reportedServerName } : {}),
    },
  });

  return ok(toOwnReportResponse(row));
}

/** List only the authenticated reporter's own submitted reports. */
export async function listOwnSafetyReports(
  db: Db,
  input: ListOwnSafetyReportsInput,
): Promise<ServiceResult<SafetyReportResponse[]>> {
  const { data, error } = await db
    .from(SAFETY_REPORTS_TABLE)
    .select(OWN_REPORT_COLUMNS)
    .eq("reporter_user_id", input.reporterUserId)
    .order("created_at", { ascending: false });

  if (error) return internalFailure(error);
  const rows = (data ?? []) as SafetyReportRow[];
  return ok(rows.map(toOwnReportResponse));
}

/** List safety reports for human review queue operators. */
export async function listReviewQueueReports(
  db: Db,
  input: ListReviewQueueReportsInput = {},
): Promise<ServiceResult<SafetyReviewQueueReport[]>> {
  let statusFilter: SafetyReportStatus | undefined;
  if (input.status !== undefined && input.status !== "") {
    if (typeof input.status !== "string" || !STATUS_SET.has(input.status)) {
      return failure("validation", "Invalid report status filter.", "invalid_status");
    }
    statusFilter = input.status as SafetyReportStatus;
  }

  let limit = DEFAULT_REVIEW_QUEUE_LIMIT;
  if (input.limit !== undefined && input.limit !== "") {
    const parsedLimit =
      typeof input.limit === "number"
        ? input.limit
        : typeof input.limit === "string" && /^\d+$/.test(input.limit)
          ? Number.parseInt(input.limit, 10)
          : Number.NaN;
    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > MAX_REVIEW_QUEUE_LIMIT
    ) {
      return failure(
        "validation",
        `limit must be an integer between 1 and ${MAX_REVIEW_QUEUE_LIMIT}.`,
        "invalid_limit",
      );
    }
    limit = parsedLimit;
  }

  let query = db
    .from(SAFETY_REPORTS_TABLE)
    .select(REVIEW_REPORT_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (statusFilter) {
    query = query.eq("status", statusFilter);
  }

  const { data, error } = await query;
  if (error) return internalFailure(error);
  const rows = (data ?? []) as SafetyReportRow[];
  return ok(rows.map(toReviewQueueReport));
}

/** Triage or resolve a safety report from the human review queue. */
export async function resolveSafetyReport(
  db: Db,
  input: ResolveSafetyReportInput,
  deps?: SafetyServiceDeps,
): Promise<ServiceResult<SafetyReviewQueueReport>> {
  if (!isValidUuid(input.reportId)) {
    return failure("validation", "reportId must be a valid UUID.", "invalid_report_id");
  }
  if (typeof input.status !== "string" || !RESOLVE_STATUS_SET.has(input.status)) {
    return failure(
      "validation",
      "status must be one of: reviewing, actioned, dismissed.",
      "invalid_status",
    );
  }
  const status = input.status as Exclude<SafetyReportStatus, "open">;

  const noteResult = validateOptionalBoundedText(
    input.resolutionNote,
    "resolutionNote",
    "invalid_resolution_note",
  );
  if (!noteResult.ok) return noteResult;

  const nowIso = (deps?.now?.() ?? new Date()).toISOString();

  const { data, error } = await db
    .from(SAFETY_REPORTS_TABLE)
    .update({
      status,
      reviewer_user_id: input.reviewerUserId,
      resolution_note: noteResult.data,
      reviewed_at: nowIso,
    })
    .eq("id", input.reportId)
    .select(REVIEW_REPORT_COLUMNS)
    .maybeSingle();

  if (error) return internalFailure(error);
  if (!data) {
    return failure("not_found", "Safety report not found.", "report_not_found");
  }

  const row = data as SafetyReportRow;
  // Privacy invariant: NEVER log `resolutionNote`, `details`, or `frankedPayload`.
  await auditWriter(db, deps)({
    userId: input.reviewerUserId,
    action: "safety.report.resolved",
    surface: "safety",
    detail: {
      reportId: row.id,
      status: row.status,
      reviewQueue: row.review_queue,
    },
  });

  return ok(toReviewQueueReport(row));
}

// Facade for the safety module: public named re-exports only.
//
//   safety.types.ts   — row, input, result, and contract types
//   safety.reports.ts — in-app abuse reporting & human review queue operations
//   safety.blocks.ts  — user & federated server block records
//   safety.terms.ts   — in-app Terms of Use acceptance gating
//   safety.routes.ts  — HTTP layer mounted at /safety

export {
  DEFAULT_SAFETY_REVIEW_QUEUE,
  createSafetyReport,
  isSafetyReviewer,
  listOwnSafetyReports,
  listReviewQueueReports,
  resolveSafetyReport,
  safetyReviewQueueName,
} from "./safety.reports";
export {
  addUserBlock,
  listUserBlocks,
  removeUserBlock,
} from "./safety.blocks";
export {
  CURRENT_CHAT_TERMS_VERSION,
  currentTermsVersion,
  getTermsAcceptanceStatus,
  recordTermsAcceptance,
} from "./safety.terms";
export {
  SAFETY_BLOCK_KINDS,
  SAFETY_EMBED_KINDS,
  SAFETY_FRANKED_PAYLOAD_KEYS,
  SAFETY_FRANKED_PAYLOAD_MAX_BYTES,
  SAFETY_REPORT_REASONS,
  SAFETY_REPORT_RESOLVE_STATUSES,
  SAFETY_REPORT_STATUSES,
  SAFETY_REPORT_TARGET_KINDS,
  SAFETY_TEXT_MAX_CHARS,
} from "./safety.types";
export type {
  AddUserBlockInput,
  CheckSafetyReviewerInput,
  CreateSafetyReportInput,
  GetTermsAcceptanceStatusInput,
  ListOwnSafetyReportsInput,
  ListReviewQueueReportsInput,
  ListUserBlocksInput,
  RecordTermsAcceptanceInput,
  RemoveUserBlockInput,
  ResolveSafetyReportInput,
  SafetyBlockEntry,
  SafetyBlockKind,
  SafetyBlockRow,
  SafetyReportFrankedPayload,
  SafetyReportReason,
  SafetyReportResponse,
  SafetyReportRow,
  SafetyReportStatus,
  SafetyReportTargetKind,
  SafetyReviewQueueReport,
  SafetyServiceDeps,
  TermsAcceptanceStatusResponse,
  UserTermsAcceptanceRow,
} from "./safety.types";

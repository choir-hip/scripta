// Composition root: domain handlers are reached through their public facades.
import { handleChatTurnAudit } from "../modules/audit/audit.service";
import { handleAccountDelete, handleAccountDeleteFailed, handleExportBuild, handleMcpRefreshToken } from "../modules/user/user.service";
import { handleDocumentCleanup, handleDocumentPrecomputeText, handleConversionConvert, markConversionFailed } from "../modules/documents/documents.service";
import { handleExtractionExtract, markExtractionJobFailed } from "../modules/tabular/tabular.service";
import { handleMemoryConsolidation, markMemoryConsolidationFailed } from "../modules/memory/memory.service";
import { handleRlmDeepRun } from "../modules/diligence/diligence.service";
import { handleAutoCitationCheckJob, handleCitationCheckJob } from "../modules/citations/citations.service";
import { handleStorageCleanup } from "../lib/dbq/storageCleanup";
import { closeDueIdentityReset, IDENTITY_RESET_CLOSE_JOB } from "../modules/matrix-identity/matrixIdentity.service";
import {
  AGENT_EMBED_DELIVERY_JOB,
  handleAgentEmbedDelivery,
  markAgentEmbedDeliveryFailed,
} from "../modules/agent-threads/agentThreads.service";
import { type DbJobHandlers } from "../lib/dbq/types";
import { type DbJobFailureHook } from "../lib/dbq/runner";

export const DB_JOB_HANDLERS: DbJobHandlers = {
  "audit.chat_turn": handleChatTurnAudit,
  "account.delete": handleAccountDelete,
  "storage.cleanup": handleStorageCleanup,
  "document.cleanup": handleDocumentCleanup,
  "export.build": handleExportBuild,
  "conversion.convert": handleConversionConvert,
  "extraction.extract": handleExtractionExtract,
  "mcp.refresh_token": handleMcpRefreshToken,
  "document.precompute_text": handleDocumentPrecomputeText,
  "memory.consolidate": handleMemoryConsolidation,
  "rlm.deep_run": handleRlmDeepRun,
  "citations.verify": handleCitationCheckJob,
  "citations.auto_check": handleAutoCitationCheckJob,
  [IDENTITY_RESET_CLOSE_JOB]: (db, job) => closeDueIdentityReset(db, job),
  [AGENT_EMBED_DELIVERY_JOB]: (db, job) => handleAgentEmbedDelivery(db, job),
};
/**
 * Kinds that run only in the API process. A memory review forks the chat's
 * durable conversation, and that store has one owner: the process serving
 * chat turns. The background worker claims every other kind.
 */
export const API_PROCESS_JOB_KIND = "memory.consolidate";

export const DB_JOB_FAILURE_HOOKS: Record<string, DbJobFailureHook> = {
  "account.delete": handleAccountDeleteFailed,
  "conversion.convert": markConversionFailed,
  "extraction.extract": markExtractionJobFailed,
  "memory.consolidate": markMemoryConsolidationFailed,
  [AGENT_EMBED_DELIVERY_JOB]: (db, job) => markAgentEmbedDeliveryFailed(db, job),
};
export {
  handleChatTurnAudit,
  handleAccountDelete,
  handleExportBuild,
  handleMcpRefreshToken,
  handleDocumentPrecomputeText,
  handleConversionConvert,
  handleExtractionExtract,
  handleStorageCleanup,
};
export { EXPORT_TYPES, MAX_ZIP_EXPORT_DOCUMENTS, MCP_TOKEN_REFRESH_WINDOW_MS, type ExportType } from "../modules/user/user.service";

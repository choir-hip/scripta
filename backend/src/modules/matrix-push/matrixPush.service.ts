// Facade for the matrix-push module: public named re-exports only.
//
//   matrixPush.types.ts     — push payload, adapter, config, and row types
//   matrixPush.config.ts    — MATRIX_PUSH_* env configuration & timing-safe auth
//   matrixPush.store.ts     — public.matrix_push_registrations CRUD & cleanup
//   matrixPush.providers.ts — content-free APNs/FCM builders & fail-closed adapters
//   matrixPush.gateway.ts   — Sygnal notify validation, content stripping & O16 suppression
//   matrixPush.routes.ts    — HTTP routers for /matrix/push and /_matrix/push

export {
  MIN_SHARED_SECRET_BYTES,
  matrixPushEnabled,
  readApnsConfig,
  readFcmConfig,
  readMatrixPushConfig,
  readMatrixPushSharedSecret,
  resolveMatrixPushGatewayUrl,
  verifyMatrixPushSecret,
} from "./matrixPush.config";
export {
  MATRIX_PUSH_REGISTRATIONS_TABLE,
  deletePushRegistration,
  deletePushRegistrationsForUser,
  findRegistrationsByAppAndPushkeys,
  listPushRegistrationsForUser,
  upsertPushRegistration,
} from "./matrixPush.store";
export type { PushStoreDeps } from "./matrixPush.store";
export {
  buildApnsPayload,
  buildFcmPayload,
  createDefaultPushProviderRegistry,
} from "./matrixPush.providers";
export type { PushProviderTransportDeps } from "./matrixPush.providers";
export {
  AGENT_EMBED_EVENT_TYPE,
  AGENT_SENDER_PATTERN,
  isSuppressedAgentNotification,
  parseAndStripSygnalNotification,
  processSygnalNotify,
} from "./matrixPush.gateway";
export type { SygnalNotifyDeps } from "./matrixPush.gateway";
export { MATRIX_PUSH_PLATFORMS } from "./matrixPush.types";
export type {
  ApnsAdapterConfig,
  ApnsPayload,
  FcmAdapterConfig,
  FcmPayload,
  MatrixPushConfig,
  MatrixPushPlatform,
  MatrixPushRegistrationRow,
  ParsedSygnalDevice,
  ParsedSygnalNotification,
  PushDeliveryOutcome,
  PushDeliveryTarget,
  PushDispatchPayload,
  PushProviderAdapter,
  PushProviderRegistry,
  SygnalNotifyResponse,
} from "./matrixPush.types";

// Facade for the agent-threads module: public named re-exports only.
//
//   embedValidator.ts           — x.artifact.embed closed schema validator (S6 V1)
//   agentThreads.types.ts       — row, input, result, and dependency types
//   agentThreads.grants.ts      — grant minting, listing, revocation, and offboarding hooks
//   agentThreads.sealedStore.ts — AES-256-GCM sealed store helper (S6 G1)
//   agentThreads.lease.ts       — Postgres advisory lease per principal (S6 G1)
//   agentThreads.matrixClient.ts— strict allowlist agent Matrix client (S6 G1)
//   agentThreads.sync.ts        — restricted sync, invite/join/revocation lifecycle (S6 G1)
//   agentThreads.gateway.ts     — agent gateway runtime & encrypted embed delivery (S6 G1)
//   agentThreads.routes.ts      — HTTP layer mounted at /agent-threads

export {
  ARTIFACT_EMBED_EVENT_TYPE,
  EMBED_LIMITS,
  validateEmbed,
} from "./embedValidator";
export type {
  EmbedValidationResult,
  ValidateEmbedOptions,
} from "./embedValidator";
export {
  agentThreadsEnabled,
  createAgentThreadGrant,
  listAgentThreadGrants,
  revokeAgentThreadGrant,
  revokeGrantsForOwner,
  revokeGrantsForRoom,
} from "./agentThreads.grants";
export {
  AGENT_DELIVERY_STATES,
  AGENT_GRANT_REVOKE_REASONS,
  AGENT_GRANT_STATES,
  AGENT_PRINCIPAL_STATES,
  AGENT_RUNTIMES,
  EMBED_KINDS,
} from "./agentThreads.types";
export type {
  AgentDeliveryCredentialRow,
  AgentDeliveryRow,
  AgentDeliveryState,
  AgentGrantRevokeReason,
  AgentGrantState,
  AgentPrincipalRow,
  AgentPrincipalState,
  AgentRuntime,
  AgentThreadGrantDeps,
  AgentThreadGrantRow,
  CreateAgentThreadGrantInput,
  EmbedKind,
  ListAgentThreadGrantsInput,
  OwnerAccountLookup,
  RevokeAgentThreadGrantInput,
  RevokeGrantsForOwnerInput,
  RevokeGrantsForOwnerResult,
  RevokeGrantsForRoomInput,
  RevokeGrantsForRoomResult,
  RoomMembershipChecker,
  RoomMembershipStatus,
} from "./agentThreads.types";
export {
  MIN_AGENT_SEAL_SECRET_BYTES,
  agentGatewayEnabled,
  readAgentSealSecret,
  sealAgentState,
  unsealAgentState,
} from "./agentThreads.sealedStore";
export type {
  SealAgentStateResult,
  SealedAgentState,
  UnsealAgentStateResult,
} from "./agentThreads.sealedStore";
export {
  principalLeaseLockKey,
  withPrincipalLease,
} from "./agentThreads.lease";
export type {
  LeaseConnection,
  LeasePool,
  PrincipalLeaseDeps,
  PrincipalLeaseResult,
} from "./agentThreads.lease";
export {
  AGENT_ALLOWED_SYNC_STATE_TYPES,
  AGENT_ENDPOINTS,
  AGENT_RESTRICTED_SYNC_FILTER,
  buildAgentEndpointUrl,
  createAgentMatrixClient,
  isAgentMatrixUserId,
  isDeviceId,
  isEventId,
  isMatrixUserId,
  isRoomId,
  isSyncToken,
  isTxnId,
  snapshotAgentEndpoint,
  validateHomeserverBaseUrl,
} from "./agentThreads.matrixClient";
export type {
  AgentCryptoTransport,
  AgentCryptoTransportRequest,
  AgentCryptoTransportResponse,
  AgentEndpoint,
  AgentEndpointName,
  AgentMatrixClient,
  AgentToDeviceEventType,
  CreateAgentMatrixClientOptions,
  FetchLike,
  MatrixCallResult,
  MatrixFailure,
  MatrixFailureCode,
  MatrixStateEvent,
  RestrictedSyncResponse,
} from "./agentThreads.matrixClient";
export {
  HYBRID_ROOM_ALGORITHM,
  createAgentRoomStateStore,
  runAgentSyncPass,
  syncAgentAndSettle,
} from "./agentThreads.sync";
export type {
  AgentRoomEncryptionState,
  AgentRoomStateStore,
  AgentSyncDeps,
  AgentSyncInput,
  AgentSyncPassSummary,
  AgentSyncResult,
  AgentTrackedRoomState,
  MatrixMembership,
} from "./agentThreads.sync";
export {
  SESSION_IDLE_DISCARD_MS,
  acknowledgeHumanIdentityForAgent,
  createAgentGateway,
  createAgentSessionTracker,
  deliverEncryptedEmbed,
} from "./agentThreads.gateway";
export type {
  AcknowledgeHumanIdentityDeps,
  AcknowledgeHumanIdentityInput,
  AcknowledgeHumanIdentityResult,
  AgentCryptoCrossSigningState,
  AgentCryptoError,
  AgentCryptoIdentityState,
  AgentCryptoOpenInfo,
  AgentCryptoOpenParams,
  AgentCryptoPort,
  AgentCryptoResult,
  AgentCryptoRoomEncryptionOutcome,
  AgentCryptoRoomSupport,
  AgentCryptoSyncInput,
  AgentCryptoSyncOutput,
  AgentGateway,
  AgentSessionTracker,
  BootstrapAgentGatewayResult,
  CreateAgentGatewayOptions,
  DeliverEncryptedEmbedDeps,
  DeliverEncryptedEmbedInput,
  DeliverEncryptedEmbedResult,
} from "./agentThreads.gateway";

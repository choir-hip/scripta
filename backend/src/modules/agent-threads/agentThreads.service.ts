// Facade for the agent-threads module: public named re-exports only.
//
//   embedValidator.ts      — x.artifact.embed closed schema validator (S6 V1)
//   agentThreads.types.ts  — row, input, result, and dependency types
//   agentThreads.grants.ts — grant minting, listing, revocation, and offboarding hooks
//   agentThreads.routes.ts — HTTP layer mounted at /agent-threads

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

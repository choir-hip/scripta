// Facade for the chat identity bridge: one Matrix account on this install's
// homeserver per person, short-lived login tokens for it, the person's own
// devices, identity reset, finding colleagues, and closing the account when
// the person's account here is deleted.
//
//   matrixIdentity.session.ts    — the account view and the session (provision + mint)
//   matrixIdentity.provision.ts  — the provisioning state machine
//   matrixIdentity.devices.ts    — list and remove the caller's own devices
//   matrixIdentity.reset.ts      — authorise an identity reset (completes the homeserver's password stage)
//   matrixIdentity.notice.ts     — the email notice a reset must send first
//   matrixIdentity.sink.ts       — the owner-less account that closes reset sessions
//   matrixIdentity.handles.ts    — server-local chat handles and directory lookup
//   matrixIdentity.deactivate.ts — closing a person's chat account and agent principals
//   matrixIdentity.agents.ts     — agent principal provisioning and login token minting
//   matrixIdentity.rooms.ts      — admin room membership lookups
//   matrixIdentity.context.ts    — configuration, clients and the caller's active account
//   matrixIdentity.homeserver.ts — the homeserver calls made with the bridge's credentials
//   matrixIdentity.tokens.ts     — EdDSA (Ed25519) login tokens
//   matrixIdentity.secrets.ts    — the encrypted re-authentication password
//   matrixIdentity.store.ts      — public.matrix_accounts & agent principal lifecycle
//
// See docs/matrix-identity.md for what the bridge holds and what that allows.

export {
  createMatrixSession,
  getMatrixAccount,
  readyMatrixIdentityConfig,
} from "./matrixIdentity.session";
export { coarseNetwork } from "./matrixIdentity.context";
export { listMatrixDevices, removeAllMatrixDevices, removeMatrixDevice } from "./matrixIdentity.devices";
export {
  authorizeIdentityReset,
  closeDueIdentityReset,
  finishIdentityReset,
  IDENTITY_RESET_CLOSE_JOB,
  RATE_LIMITED_CODE as IDENTITY_RESET_RATE_LIMITED,
} from "./matrixIdentity.reset";
export { getChatHandle, setChatHandle, searchChatContacts } from "./matrixIdentity.handles";
export type { HandleOverrides } from "./matrixIdentity.handles";
export {
  chatAccountsAwaitingBridge,
  closeMatrixAccountsForUser,
  countOpenChatAccounts,
  deactivateAgentPrincipal,
  deactivateAgentPrincipalsForOwner,
  describeCloseFailure,
} from "./matrixIdentity.deactivate";
export type {
  CloseSummary,
  DeactivateAgentPrincipalResult,
  DeactivateAgentPrincipalsForOwnerResult,
} from "./matrixIdentity.deactivate";
export {
  getOrCreateAgentPrincipal,
  mintAgentLoginToken,
  provisionAgentPrincipal,
} from "./matrixIdentity.agents";
export type {
  AgentLoginTokenResult,
  AgentPrincipalOverrides,
  AgentPrincipalProvisioned,
} from "./matrixIdentity.agents";
export {
  AGENT_DISPLAY_NAME,
  AGENT_LOCALPART,
  PERSON_LOCALPART,
  isAgentLocalpart,
  isPersonLocalpart,
} from "./matrixIdentity.shared";
export {
  checkHomeserverRoomMembership,
  listHomeserverRoomMembers,
} from "./matrixIdentity.rooms";
export type { HomeserverRoomOverrides } from "./matrixIdentity.rooms";
export type {
  AgentPrincipalRow,
  AgentPrincipalState,
  AgentRuntime,
  MatrixAccountKind,
  MatrixAccountRow,
  MatrixAccountState,
} from "./matrixIdentity.shared";

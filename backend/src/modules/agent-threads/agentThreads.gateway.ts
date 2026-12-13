// Agent Gateway Runtime (Mission 21 S6 Package G1).
//
// Coordinates an agent principal's Matrix device lifecycle without touching
// `packages/chat-crypto/` or `packages/matrix-crypto/`:
// - Defines a narrow structural `AgentCryptoPort` matching `CryptoPort` (plus
//   optional `discardRoomKey`) so both the future native SQLite host (N1) and
//   in-memory `WasmCrypto` / test doubles plug in cleanly.
// - Enforces `agentGatewayEnabled()` (`agentThreadsEnabled()` + valid
//   `AGENT_DEVICE_SEAL_SECRET`), Postgres advisory lease per principal, fresh
//   DB grant reads on every delivery, strict hybrid room verification,
//   human-only recipient exclusion, session lifetime discard (idle > 5 min or
//   after human identity acknowledgement), and zero auto-acknowledgement on
//   `identity-needs-acknowledgement`.

import type { ArtifactEmbedRefusalReason } from "@mike/contracts";
import { recordAudit, type AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import { getMatrixAccount } from "../matrix-identity/matrixIdentity.service";
import { revokeAgentThreadGrant } from "./agentThreads.grants";
import { withPrincipalLease, type LeasePool } from "./agentThreads.lease";
import {
  isAgentMatrixUserId,
  isMatrixUserId,
  isTxnId,
  type AgentMatrixClient,
  type MatrixFailure,
} from "./agentThreads.matrixClient";
import { agentGatewayEnabled } from "./agentThreads.sealedStore";
import {
  createAgentRoomStateStore,
  HYBRID_ROOM_ALGORITHM,
  isGrantExpired,
  syncAgentAndSettle,
  type AgentRoomStateStore,
  type AgentSyncResult,
} from "./agentThreads.sync";
import type { AgentPrincipalRow, AgentRuntime, AgentThreadGrantRow } from "./agentThreads.types";
import { ARTIFACT_EMBED_EVENT_TYPE, validateEmbed } from "./embedValidator";

export const SESSION_IDLE_DISCARD_MS = 5 * 60 * 1_000;

const AGENT_PRINCIPALS_TABLE = "agent_principals";
const AGENT_THREAD_GRANTS_TABLE = "agent_thread_grants";

const AGENT_PRINCIPAL_COLUMNS = [
  "id",
  "matrix_account_id",
  "owner_user_id",
  "runtime",
  "device_id",
  "state",
  "created_at",
  "revoked_at",
  "revoked_reason",
].join(", ");

const AGENT_THREAD_GRANT_COLUMNS = [
  "id",
  "principal_id",
  "owner_user_id",
  "room_id",
  "label",
  "kinds",
  "max_per_hour",
  "max_per_day",
  "standing",
  "expires_at",
  "state",
  "revoke_reason",
  "created_at",
  "activated_at",
  "revoked_at",
].join(", ");

// ---------------------------------------------------------------------------
// Narrow local AgentCryptoPort interface matching CryptoPort + optional discardRoomKey
// ---------------------------------------------------------------------------

export interface AgentCryptoError {
  readonly code: string;
  readonly message: string;
  readonly users?: readonly string[];
  readonly algorithm?: string | null;
  readonly [key: string]: unknown;
}

export type AgentCryptoResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: AgentCryptoError };

export interface AgentCryptoOpenParams {
  readonly userId: string;
  readonly deviceId: string;
  readonly storeName: string | null;
  readonly passphrase: string | null;
  readonly mode?: "full" | "decrypt-only" | null;
}

export interface AgentCryptoOpenInfo {
  readonly userId: string;
  readonly deviceId: string;
  readonly identityKeys: { readonly ed25519: string; readonly curve25519: string };
  readonly mode: "full" | "decrypt-only";
}

export interface AgentCryptoSyncInput {
  readonly since: string | null;
  readonly nextBatch: string;
  readonly toDevice: readonly {
    readonly sender: string;
    readonly type: string;
    readonly content: Readonly<Record<string, unknown>>;
    readonly [key: string]: unknown;
  }[];
  readonly deviceLists: { readonly changed: readonly string[]; readonly left: readonly string[] };
  readonly oneTimeKeyCounts: Readonly<Record<string, number>> | null;
  readonly unusedFallbackKeyTypes: readonly string[] | null;
}

export interface AgentCryptoSyncOutput {
  readonly nextBatch: string;
  readonly toDevice: readonly unknown[];
  readonly roomKeys: readonly { readonly roomId: string; readonly sessionId: string; readonly sender: string }[];
  readonly undecryptableToDevice: number;
}

export type AgentCryptoIdentityState =
  | { readonly kind: "unknown"; readonly userId: string }
  | { readonly kind: "pinned"; readonly userId: string; readonly masterKey: string }
  | { readonly kind: "verified"; readonly userId: string; readonly masterKey: string }
  | {
      readonly kind: "changed";
      readonly userId: string;
      readonly masterKey: string;
      readonly previousMasterKey: string | null;
      readonly was: "pinned" | "verified";
    }
  | { readonly kind: "own"; readonly userId: string; readonly masterKey: string; readonly verified: boolean };

export interface AgentCryptoCrossSigningState {
  readonly status: "needs-bootstrap" | "verify-this-device" | "waiting-for-secrets" | "ready";
  readonly heldIdentity: "none" | "unaccepted" | "accepted";
  readonly hasMaster: boolean;
  readonly hasSelfSigning: boolean;
  readonly hasUserSigning: boolean;
  readonly ownIdentityVerified: boolean;
  readonly thisDeviceSigned: boolean;
  readonly thisDeviceTrusted: boolean;
}

export type AgentCryptoRoomSupport =
  | { readonly status: "hybrid"; readonly settings: unknown }
  | { readonly status: "not-encrypted" }
  | { readonly status: "unsupported"; readonly algorithm: string | null };

export type AgentCryptoRoomEncryptionOutcome =
  | { readonly status: "stored" }
  | { readonly status: "unchanged" }
  | { readonly status: "kept-stored"; readonly stored: unknown }
  | { readonly status: "unsupported"; readonly algorithm: string };

/**
 * Narrow crypto port interface for the agent gateway. Matches `CryptoPort`
 * in `packages/chat-crypto` (plus optional `discardRoomKey` from S6 D1) with
 * zero runtime dependency on `packages/chat-crypto`.
 */
export interface AgentCryptoPort {
  open(params: AgentCryptoOpenParams): Promise<AgentCryptoResult<AgentCryptoOpenInfo>>;
  close(): Promise<AgentCryptoResult<null>>;
  receiveSync(sync: AgentCryptoSyncInput): Promise<AgentCryptoResult<AgentCryptoSyncOutput>>;
  flushRequests(): Promise<AgentCryptoResult<{ readonly sent: number; readonly failed: number }>>;
  setRoomEncryption(
    roomId: string,
    content: {
      readonly algorithm: string;
      readonly rotation_period_ms?: number;
      readonly rotation_period_msgs?: number;
      readonly [key: string]: unknown;
    },
  ): Promise<AgentCryptoResult<AgentCryptoRoomEncryptionOutcome>>;
  roomSupport(roomId: string): Promise<AgentCryptoResult<AgentCryptoRoomSupport>>;
  prepareRoom(
    roomId: string,
    members: readonly string[],
  ): Promise<AgentCryptoResult<{ readonly claimRounds: number; readonly sharedWith: number }>>;
  encryptRoomEvent(input: {
    readonly roomId: string;
    readonly members: readonly string[];
    readonly type: string;
    readonly content: Readonly<Record<string, unknown>>;
  }): Promise<
    AgentCryptoResult<{
      readonly type: "m.room.encrypted";
      readonly content: Readonly<Record<string, unknown>>;
    }>
  >;
  identityState(userId: string): Promise<AgentCryptoResult<AgentCryptoIdentityState>>;
  acknowledgeIdentityChange(
    userId: string,
  ): Promise<AgentCryptoResult<{ readonly action: "pinned" | "withdrawn" | "nothing"; readonly syncWithinMs: number }>>;
  crossSigningStatus(): Promise<AgentCryptoResult<AgentCryptoCrossSigningState>>;
  bootstrapCrossSigning(): Promise<AgentCryptoResult<AgentCryptoCrossSigningState>>;
  /** Optional S6 D1 method to discard a room's outbound Megolm session before the next delivery. */
  discardRoomKey?(roomId: string): Promise<AgentCryptoResult<boolean>>;
}

// ---------------------------------------------------------------------------
// Session lifetime tracker (idle discard + post-ack discard)
// ---------------------------------------------------------------------------

export interface AgentSessionTracker {
  shouldDiscardBeforeDelivery(roomId: string, nowMs: number): boolean;
  recordDelivery(roomId: string, nowMs: number): void;
  markDiscarded(roomId: string): void;
  markIdentityAcknowledged(roomId?: string): void;
  clearRoom(roomId: string): void;
}

export function createAgentSessionTracker(
  idleDiscardMs: number = SESSION_IDLE_DISCARD_MS,
): AgentSessionTracker {
  const lastDeliveryAt = new Map<string, number>();
  const pendingDiscardRooms = new Set<string>();
  let discardAllTrackedRooms = false;

  return {
    shouldDiscardBeforeDelivery(roomId, nowMs) {
      if (discardAllTrackedRooms || pendingDiscardRooms.has(roomId)) {
        return true;
      }
      const lastAt = lastDeliveryAt.get(roomId);
      return lastAt !== undefined && nowMs - lastAt > idleDiscardMs;
    },

    recordDelivery(roomId, nowMs) {
      lastDeliveryAt.set(roomId, nowMs);
      pendingDiscardRooms.delete(roomId);
    },

    markDiscarded(roomId) {
      pendingDiscardRooms.delete(roomId);
      if (discardAllTrackedRooms) {
        // Convert global ack flag into per-room flags for remaining tracked rooms
        // so other rooms still rotate before their next delivery.
        for (const trackedRoomId of lastDeliveryAt.keys()) {
          if (trackedRoomId !== roomId) {
            pendingDiscardRooms.add(trackedRoomId);
          }
        }
        discardAllTrackedRooms = false;
      }
    },

    markIdentityAcknowledged(roomId) {
      if (roomId) {
        pendingDiscardRooms.add(roomId);
      } else {
        discardAllTrackedRooms = true;
      }
    },

    clearRoom(roomId) {
      lastDeliveryAt.delete(roomId);
      pendingDiscardRooms.delete(roomId);
    },
  };
}

// ---------------------------------------------------------------------------
// Delivery & explicit audited human identity acknowledgement
// ---------------------------------------------------------------------------

export interface DeliverEncryptedEmbedInput {
  readonly principalId: string;
  readonly grantId: string;
  readonly roomId?: string;
  readonly txnId: string;
  readonly embed: unknown;
}

export interface DeliverEncryptedEmbedDeps {
  readonly client: AgentMatrixClient;
  readonly port: AgentCryptoPort;
  readonly roomStates: AgentRoomStateStore;
  readonly ownerMatrixUserId: string;
  readonly sessionTracker?: AgentSessionTracker;
  readonly pool?: LeasePool;
  readonly env?: NodeJS.ProcessEnv;
  readonly ownOrigin?: string | null;
  readonly audit?: (event: AuditEventInput) => Promise<void>;
  readonly now?: () => Date;
  readonly resolveOwnerMatrixUserId?: (ownerUserId: string) => Promise<string | null>;
}

export type DeliverEncryptedEmbedResult =
  | {
      readonly ok: true;
      readonly eventId: string;
      readonly txnId: string;
      readonly recipients: readonly string[];
    }
  | { readonly ok: false; readonly reason: "gateway-disabled" }
  | { readonly ok: false; readonly reason: "lease-busy" | "invalid-principal" | "lease-error" }
  | { readonly ok: false; readonly reason: "principal-inactive" }
  | { readonly ok: false; readonly reason: "grant-not-found" }
  | { readonly ok: false; readonly reason: "grant-revoked"; readonly revokeReason: string | null }
  | { readonly ok: false; readonly reason: "grant-not-active" }
  | { readonly ok: false; readonly reason: "grant-expired" }
  | { readonly ok: false; readonly reason: "kind-not-allowed" }
  | { readonly ok: false; readonly reason: "invalid-embed"; readonly refusalCode: ArtifactEmbedRefusalReason }
  | { readonly ok: false; readonly reason: "invalid-txn-id" }
  | { readonly ok: false; readonly reason: "room-unsupported" }
  | { readonly ok: false; readonly reason: "owner-left" }
  | { readonly ok: false; readonly reason: "agent-not-joined" }
  | { readonly ok: false; readonly reason: "no-human-recipients" }
  | { readonly ok: false; readonly reason: "identity-needs-acknowledgement"; readonly users: readonly string[] }
  | { readonly ok: false; readonly reason: "crypto-error"; readonly code: string }
  | { readonly ok: false; readonly reason: "homeserver-send-failed"; readonly failure: MatrixFailure };

async function loadPrincipalRow(db: Db, principalId: string): Promise<AgentPrincipalRow | null> {
  const { data, error } = await db
    .from(AGENT_PRINCIPALS_TABLE)
    .select(AGENT_PRINCIPAL_COLUMNS)
    .eq("id", principalId)
    .maybeSingle();
  if (error || !data) return null;
  return data as AgentPrincipalRow;
}

async function loadGrantRowFresh(db: Db, grantId: string): Promise<AgentThreadGrantRow | null> {
  const { data, error } = await db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .select(AGENT_THREAD_GRANT_COLUMNS)
    .eq("id", grantId)
    .maybeSingle();
  if (error || !data) return null;
  return data as AgentThreadGrantRow;
}

async function resolveOwnerMatrixId(
  db: Db,
  ownerUserId: string,
  fallbackOwnerUserId: string,
  fallbackOwnerMatrixUserId: string,
  custom?: (ownerUserId: string) => Promise<string | null>,
): Promise<string | null> {
  if (ownerUserId === fallbackOwnerUserId) return fallbackOwnerMatrixUserId;
  if (custom) return custom(ownerUserId);
  const account = await getMatrixAccount(db, { userId: ownerUserId });
  if (!account.ok || !account.data.enabled || account.data.state !== "active") return null;
  return account.data.user_id;
}

/**
 * Deliver a validated `x.artifact.embed` encrypted into an authorized room.
 * Reads the grant row fresh from DB on every call, excludes all agents from
 * recipients, refuses non-hybrid rooms, rotates outbound sessions after idle
 * or identity ack, and NEVER auto-acknowledges human identity changes.
 */
export async function deliverEncryptedEmbed(
  db: Db,
  input: DeliverEncryptedEmbedInput,
  deps: DeliverEncryptedEmbedDeps,
): Promise<DeliverEncryptedEmbedResult> {
  if (!agentGatewayEnabled(deps.env)) {
    return { ok: false, reason: "gateway-disabled" };
  }
  if (!isTxnId(input.txnId)) {
    return { ok: false, reason: "invalid-txn-id" };
  }

  const nowFn = deps.now ?? (() => new Date());
  const auditFn = deps.audit ?? ((event: AuditEventInput) => recordAudit(db, event));

  const leaseRes = await withPrincipalLease(
    db,
    input.principalId,
    async (): Promise<DeliverEncryptedEmbedResult> => {
      const principal = await loadPrincipalRow(db, input.principalId);
      if (!principal || principal.state !== "active") {
        return { ok: false, reason: "principal-inactive" };
      }

      // Fresh DB read on every delivery — never cache grant state.
      const grant = await loadGrantRowFresh(db, input.grantId);
      if (
        !grant ||
        grant.principal_id !== input.principalId ||
        (input.roomId !== undefined && grant.room_id !== input.roomId)
      ) {
        return { ok: false, reason: "grant-not-found" };
      }
      if (grant.state === "revoked") {
        return { ok: false, reason: "grant-revoked", revokeReason: grant.revoke_reason };
      }
      if (grant.state !== "active") {
        return { ok: false, reason: "grant-not-active" };
      }

      const now = nowFn();
      const nowMs = now.getTime();
      if (isGrantExpired(grant.expires_at, nowMs)) {
        await revokeAgentThreadGrant(
          db,
          { grantId: grant.id, reason: "expired" },
          { audit: auditFn, now: nowFn },
        );
        return { ok: false, reason: "grant-expired" };
      }

      const ownerMatrixUserId = await resolveOwnerMatrixId(
        db,
        grant.owner_user_id,
        principal.owner_user_id,
        deps.ownerMatrixUserId,
        deps.resolveOwnerMatrixUserId,
      );
      if (!ownerMatrixUserId) {
        return { ok: false, reason: "owner-left" };
      }

      const validation = validateEmbed(input.embed, {
        sender: deps.client.userId,
        ownOrigin: deps.ownOrigin,
      });
      if (!validation.ok) {
        return { ok: false, reason: "invalid-embed", refusalCode: validation.reason };
      }
      if (
        validation.value.agent_attribution.on_behalf_of !== ownerMatrixUserId ||
        validation.value.agent_attribution.runtime !== principal.runtime
      ) {
        return { ok: false, reason: "invalid-embed", refusalCode: "invalid-attribution" };
      }
      if (!grant.kinds.includes(validation.value.kind)) {
        return { ok: false, reason: "kind-not-allowed" };
      }

      const roomId = grant.room_id;
      const roomState = deps.roomStates.get(roomId);
      if (!roomState || roomState.encryption?.algorithm !== HYBRID_ROOM_ALGORITHM) {
        return { ok: false, reason: "room-unsupported" };
      }

      const support = await deps.port.roomSupport(roomId);
      if (!support.ok) {
        return { ok: false, reason: "crypto-error", code: support.error.code };
      }
      if (support.value.status === "not-encrypted") {
        const setRes = await deps.port.setRoomEncryption(roomId, roomState.encryption);
        if (!setRes.ok) {
          return { ok: false, reason: "crypto-error", code: setRes.error.code };
        }
        if (setRes.value.status === "unsupported") {
          return { ok: false, reason: "room-unsupported" };
        }
      } else if (support.value.status !== "hybrid") {
        return { ok: false, reason: "room-unsupported" };
      }

      if (roomState.members.get(ownerMatrixUserId) !== "join") {
        await revokeAgentThreadGrant(
          db,
          { grantId: grant.id, reason: "owner-left" },
          { audit: auditFn, now: nowFn },
        );
        await deps.client.leaveRoom(roomId);
        await deps.port.discardRoomKey?.(roomId);
        deps.roomStates.clearRoom(roomId);
        return { ok: false, reason: "owner-left" };
      }

      if (roomState.members.get(deps.client.userId) !== "join") {
        return { ok: false, reason: "agent-not-joined" };
      }

      // Compute joined human recipients only — strictly exclude every agent.
      const humanRecipients = deps.roomStates.listJoinedHumanMembers(roomId, deps.client.userId);
      if (humanRecipients.length === 0) {
        return { ok: false, reason: "no-human-recipients" };
      }

      // Session lifetime (§C.6): discard outbound Megolm session after idle
      // timeout or after an observed human identity acknowledgement.
      if (deps.sessionTracker?.shouldDiscardBeforeDelivery(roomId, nowMs)) {
        await deps.port.discardRoomKey?.(roomId);
        deps.sessionTracker.markDiscarded(roomId);
      }

      const prepRes = await deps.port.prepareRoom(roomId, humanRecipients);
      if (!prepRes.ok) {
        if (prepRes.error.code === "identity-needs-acknowledgement") {
          return {
            ok: false,
            reason: "identity-needs-acknowledgement",
            users: [...(prepRes.error.users ?? [])],
          };
        }
        if (prepRes.error.code === "room-unsupported" || prepRes.error.code === "room-not-encrypted") {
          return { ok: false, reason: "room-unsupported" };
        }
        return { ok: false, reason: "crypto-error", code: prepRes.error.code };
      }

      const encryptRes = await deps.port.encryptRoomEvent({
        roomId,
        members: humanRecipients,
        type: ARTIFACT_EMBED_EVENT_TYPE,
        content: validation.value as unknown as Record<string, unknown>,
      });
      if (!encryptRes.ok) {
        if (encryptRes.error.code === "identity-needs-acknowledgement") {
          return {
            ok: false,
            reason: "identity-needs-acknowledgement",
            users: [...(encryptRes.error.users ?? [])],
          };
        }
        if (encryptRes.error.code === "room-unsupported" || encryptRes.error.code === "room-not-encrypted") {
          return { ok: false, reason: "room-unsupported" };
        }
        return { ok: false, reason: "crypto-error", code: encryptRes.error.code };
      }

      const sendRes = await deps.client.sendEncryptedEmbed({
        roomId,
        txnId: input.txnId,
        content: encryptRes.value.content,
      });
      if (!sendRes.ok) {
        return { ok: false, reason: "homeserver-send-failed", failure: sendRes };
      }

      deps.sessionTracker?.recordDelivery(roomId, nowMs);
      return {
        ok: true,
        eventId: sendRes.value.eventId,
        txnId: input.txnId,
        recipients: humanRecipients,
      };
    },
    { pool: deps.pool },
  );

  if (!leaseRes.ok) {
    return { ok: false, reason: leaseRes.reason };
  }
  return leaseRes.value;
}

export interface AcknowledgeHumanIdentityInput {
  readonly principalId: string;
  readonly ownerUserId: string;
  readonly targetUserId: string;
  readonly roomId?: string;
}

export interface AcknowledgeHumanIdentityDeps {
  readonly port: AgentCryptoPort;
  readonly sessionTracker?: AgentSessionTracker;
  readonly pool?: LeasePool;
  readonly env?: NodeJS.ProcessEnv;
  readonly audit?: (event: AuditEventInput) => Promise<void>;
}

export type AcknowledgeHumanIdentityResult =
  | { readonly ok: true; readonly action: "pinned" | "withdrawn" | "nothing"; readonly syncWithinMs: number }
  | { readonly ok: false; readonly reason: "gateway-disabled" }
  | { readonly ok: false; readonly reason: "lease-busy" | "invalid-principal" | "lease-error" }
  | { readonly ok: false; readonly reason: "principal-not-found" | "principal-inactive" }
  | { readonly ok: false; readonly reason: "invalid-target-user" | "target-is-agent" | "no-pending-identity-change" }
  | { readonly ok: false; readonly reason: "crypto-error"; readonly code: string };

/**
 * Explicit, owner-initiated, audited acknowledgement of a human member's changed
 * cross-signing identity on behalf of an agent principal (§C.7 / O6).
 * Also discards (or schedules discard of) the room's outbound Megolm session so
 * the next delivery shares a fresh key (§C.6).
 */
export async function acknowledgeHumanIdentityForAgent(
  db: Db,
  input: AcknowledgeHumanIdentityInput,
  deps: AcknowledgeHumanIdentityDeps,
): Promise<AcknowledgeHumanIdentityResult> {
  if (!agentGatewayEnabled(deps.env)) {
    return { ok: false, reason: "gateway-disabled" };
  }
  if (!isMatrixUserId(input.targetUserId)) {
    return { ok: false, reason: "invalid-target-user" };
  }
  if (isAgentMatrixUserId(input.targetUserId)) {
    return { ok: false, reason: "target-is-agent" };
  }

  const auditFn = deps.audit ?? ((event: AuditEventInput) => recordAudit(db, event));

  const leaseRes = await withPrincipalLease(
    db,
    input.principalId,
    async (): Promise<AcknowledgeHumanIdentityResult> => {
      const principal = await loadPrincipalRow(db, input.principalId);
      if (!principal || principal.owner_user_id !== input.ownerUserId) {
        return { ok: false, reason: "principal-not-found" };
      }
      if (principal.state !== "active") {
        return { ok: false, reason: "principal-inactive" };
      }

      const idState = await deps.port.identityState(input.targetUserId);
      if (!idState.ok) {
        return { ok: false, reason: "crypto-error", code: idState.error.code };
      }
      if (idState.value.kind !== "changed") {
        return { ok: false, reason: "no-pending-identity-change" };
      }

      const ackRes = await deps.port.acknowledgeIdentityChange(input.targetUserId);
      if (!ackRes.ok) {
        return { ok: false, reason: "crypto-error", code: ackRes.error.code };
      }

      if (input.roomId) {
        await deps.port.discardRoomKey?.(input.roomId);
      }
      deps.sessionTracker?.markIdentityAcknowledged(input.roomId);

      await auditFn({
        userId: input.ownerUserId,
        action: "agent.identity.acknowledged",
        surface: "agent-threads",
        detail: {
          principalId: principal.id,
          targetUserId: input.targetUserId,
          roomId: input.roomId ?? null,
          action: ackRes.value.action,
          previousMasterKey: idState.value.previousMasterKey,
          masterKey: idState.value.masterKey,
        },
      });

      return {
        ok: true,
        action: ackRes.value.action,
        syncWithinMs: ackRes.value.syncWithinMs,
      };
    },
    { pool: deps.pool },
  );

  if (!leaseRes.ok) {
    return { ok: false, reason: leaseRes.reason };
  }
  return leaseRes.value;
}

// ---------------------------------------------------------------------------
// Stateful AgentGateway runtime wrapper
// ---------------------------------------------------------------------------

export interface CreateAgentGatewayOptions {
  readonly db: Db;
  readonly principalId: string;
  readonly agentUserId: string;
  readonly ownerUserId: string;
  readonly ownerMatrixUserId: string;
  readonly runtime: AgentRuntime;
  readonly client: AgentMatrixClient;
  readonly port: AgentCryptoPort;
  readonly pool?: LeasePool;
  readonly env?: NodeJS.ProcessEnv;
  readonly ownOrigin?: string | null;
  readonly sessionIdleDiscardMs?: number;
  readonly audit?: (event: AuditEventInput) => Promise<void>;
  readonly now?: () => Date;
  readonly resolveOwnerMatrixUserId?: (ownerUserId: string) => Promise<string | null>;
}

export type BootstrapAgentGatewayResult =
  | { readonly ok: true; readonly deviceId: string }
  | { readonly ok: false; readonly reason: "gateway-disabled" | "lease-busy" | "invalid-principal" | "lease-error" }
  | { readonly ok: false; readonly reason: "principal-inactive" | "identity-changed" | "db-error" }
  | { readonly ok: false; readonly reason: "login-failed"; readonly failure: MatrixFailure }
  | { readonly ok: false; readonly reason: "crypto-error"; readonly code: string };

export interface AgentGateway {
  readonly principalId: string;
  readonly agentUserId: string;
  readonly roomStates: AgentRoomStateStore;
  readonly sessionTracker: AgentSessionTracker;
  getSyncToken(): string | null;
  bootstrap(input: {
    readonly loginToken: string;
    readonly storeName: string | null;
    readonly passphrase: string | null;
  }): Promise<BootstrapAgentGatewayResult>;
  sync(options?: { readonly timeoutMs?: number }): Promise<AgentSyncResult | { readonly ok: false; readonly reason: "gateway-disabled" | "lease-busy" | "invalid-principal" | "lease-error" }>;
  deliverEncryptedEmbed(input: {
    readonly grantId: string;
    readonly roomId?: string;
    readonly txnId: string;
    readonly embed: unknown;
  }): Promise<DeliverEncryptedEmbedResult>;
  acknowledgeHumanIdentity(input: {
    readonly targetUserId: string;
    readonly roomId?: string;
  }): Promise<AcknowledgeHumanIdentityResult>;
  close(): Promise<void>;
}

/**
 * Create a stateful gateway runtime for one agent principal, combining
 * login/cross-signing bootstrap, restricted sync, live grant lifecycle,
 * and encrypted embed delivery under a per-principal Postgres advisory lease.
 */
export function createAgentGateway(options: CreateAgentGatewayOptions): AgentGateway {
  const roomStates = createAgentRoomStateStore();
  const sessionTracker = createAgentSessionTracker(options.sessionIdleDiscardMs);
  let sinceToken: string | null = null;

  return {
    principalId: options.principalId,
    agentUserId: options.agentUserId,
    roomStates,
    sessionTracker,

    getSyncToken() {
      return sinceToken;
    },

    async bootstrap({ loginToken, storeName, passphrase }) {
      if (!agentGatewayEnabled(options.env)) {
        return { ok: false, reason: "gateway-disabled" };
      }

      const leaseRes = await withPrincipalLease(
        options.db,
        options.principalId,
        async (): Promise<BootstrapAgentGatewayResult> => {
          const principal = await loadPrincipalRow(options.db, options.principalId);
          if (!principal || principal.state !== "active") {
            return { ok: false, reason: "principal-inactive" };
          }

          const loginRes = await options.client.login({
            loginToken,
            deviceId: principal.device_id,
          });
          if (!loginRes.ok) {
            return { ok: false, reason: "login-failed", failure: loginRes };
          }
          const deviceId = loginRes.value.deviceId;

          if (principal.device_id === null) {
            const { error: deviceUpdateError } = await options.db
              .from(AGENT_PRINCIPALS_TABLE)
              .update({ device_id: deviceId })
              .eq("id", principal.id)
              .is("device_id", null)
              .select(AGENT_PRINCIPAL_COLUMNS)
              .maybeSingle();
            if (deviceUpdateError) {
              return { ok: false, reason: "db-error" };
            }
          }

          const openRes = await options.port.open({
            userId: options.agentUserId,
            deviceId,
            storeName,
            passphrase,
            mode: "full",
          });
          if (!openRes.ok) {
            return { ok: false, reason: "crypto-error", code: openRes.error.code };
          }

          const statusRes = await options.port.crossSigningStatus();
          if (!statusRes.ok) {
            return { ok: false, reason: "crypto-error", code: statusRes.error.code };
          }

          if (statusRes.value.status !== "ready") {
            const bootRes = await options.port.bootstrapCrossSigning();
            if (!bootRes.ok) {
              if (bootRes.error.code === "identity-exists") {
                // Store was lost while an identity already exists on the homeserver (§C.7):
                // never attempt headless replacement; revoke all live grants with identity-changed.
                const { data: liveGrants } = await options.db
                  .from(AGENT_THREAD_GRANTS_TABLE)
                  .select(AGENT_THREAD_GRANT_COLUMNS)
                  .eq("principal_id", principal.id)
                  .in("state", ["pending", "active"]);
                for (const g of (liveGrants as AgentThreadGrantRow[] | null) ?? []) {
                  await revokeAgentThreadGrant(
                    options.db,
                    { grantId: g.id, reason: "identity-changed" },
                    { audit: options.audit, now: options.now },
                  );
                }
                return { ok: false, reason: "identity-changed" };
              }
              return { ok: false, reason: "crypto-error", code: bootRes.error.code };
            }
          }

          return { ok: true, deviceId };
        },
        { pool: options.pool },
      );

      return leaseRes.ok ? leaseRes.value : leaseRes;
    },

    async sync(syncOptions = {}) {
      if (!agentGatewayEnabled(options.env)) {
        return { ok: false, reason: "gateway-disabled" };
      }

      const leaseRes = await withPrincipalLease(
        options.db,
        options.principalId,
        async () => {
          const result = await syncAgentAndSettle(
            options.db,
            {
              principalId: options.principalId,
              agentUserId: options.agentUserId,
              ownerUserId: options.ownerUserId,
              ownerMatrixUserId: options.ownerMatrixUserId,
              runtime: options.runtime,
              since: sinceToken,
              timeoutMs: syncOptions.timeoutMs,
              roomStates,
            },
            {
              client: options.client,
              port: options.port,
              audit: options.audit,
              now: options.now,
              resolveOwnerMatrixUserId: options.resolveOwnerMatrixUserId,
            },
          );
          if (result.ok) {
            sinceToken = result.summary.nextBatch;
          }
          return result;
        },
        { pool: options.pool },
      );

      return leaseRes.ok ? leaseRes.value : leaseRes;
    },

    deliverEncryptedEmbed(input) {
      return deliverEncryptedEmbed(
        options.db,
        {
          principalId: options.principalId,
          grantId: input.grantId,
          roomId: input.roomId,
          txnId: input.txnId,
          embed: input.embed,
        },
        {
          client: options.client,
          port: options.port,
          roomStates,
          ownerMatrixUserId: options.ownerMatrixUserId,
          sessionTracker,
          pool: options.pool,
          env: options.env,
          ownOrigin: options.ownOrigin,
          audit: options.audit,
          now: options.now,
          resolveOwnerMatrixUserId: options.resolveOwnerMatrixUserId,
        },
      );
    },

    acknowledgeHumanIdentity(input) {
      return acknowledgeHumanIdentityForAgent(
        options.db,
        {
          principalId: options.principalId,
          ownerUserId: options.ownerUserId,
          targetUserId: input.targetUserId,
          roomId: input.roomId,
        },
        {
          port: options.port,
          sessionTracker,
          pool: options.pool,
          env: options.env,
          audit: options.audit,
        },
      );
    },

    async close() {
      await options.port.close();
    },
  };
}

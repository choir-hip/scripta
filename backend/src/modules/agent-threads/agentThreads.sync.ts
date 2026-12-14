// Restricted sync, room state tracking, and invite/join/revocation lifecycle
// for agent principals (Mission 21 S6 §C.6 & §C.7).
//
// Invariants:
// - Every sync pass replaces `to_device` with `[]` before calling
//   `AgentCryptoPort.receiveSync(...)`. Even if a faulty human client sends the
//   agent a to-device room key, it is dropped before crypto ever sees it.
// - Room invites are accepted ONLY when a `pending` grant exists for
//   `(principal_id, room_id)` whose owner's Matrix user ID matches the
//   inviter (`sender`). All other invites are declined via `leaveRoom`.
// - Joined rooms are verified for `x.megolm.v1.aes-sha2.olm-mlkem768`, owner
//   membership, and `x.agent.grant[owner]` listing the agent before publishing
//   `x.agent.principal` and activating the grant.
// - Owner leaving/kicked/banned revokes with `"owner-left"` and leaves; agent
//   kicked/banned revokes with `"removed"`.

import { recordAudit, type AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import { getMatrixAccount } from "../matrix-identity/matrixIdentity.service";
import type { AgentCryptoPort, AgentCryptoError } from "./agentThreads.gateway";
import { revokeAgentThreadGrant } from "./agentThreads.grants";
import {
  isAgentMatrixUserId,
  isMatrixUserId,
  type AgentMatrixClient,
  type MatrixFailure,
  type MatrixStateEvent,
} from "./agentThreads.matrixClient";
import type { AgentRuntime, AgentThreadGrantRow } from "./agentThreads.types";

export const HYBRID_ROOM_ALGORITHM = "x.megolm.v1.aes-sha2.olm-mlkem768" as const;

const AGENT_THREAD_GRANTS_TABLE = "agent_thread_grants";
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

export type MatrixMembership = "join" | "invite" | "leave" | "ban" | "knock";
const VALID_MEMBERSHIPS: ReadonlySet<string> = new Set<MatrixMembership>([
  "join",
  "invite",
  "leave",
  "ban",
  "knock",
]);

export interface AgentRoomEncryptionState {
  readonly algorithm: string;
  readonly rotation_period_ms?: number;
  readonly rotation_period_msgs?: number;
  readonly [key: string]: unknown;
}

export interface AgentTrackedRoomState {
  encryption: AgentRoomEncryptionState | null;
  readonly members: Map<string, MatrixMembership>;
  readonly grantsByOwner: Map<string, { readonly v: number; readonly agents: readonly string[] }>;
  readonly principalsByAgent: Map<
    string,
    { readonly v: number; readonly owner: string; readonly runtime: string }
  >;
}

export interface AgentRoomStateStore {
  get(roomId: string): AgentTrackedRoomState | undefined;
  applyStateEvents(roomId: string, events: readonly MatrixStateEvent[]): void;
  clearRoom(roomId: string): void;
  listJoinedHumanMembers(roomId: string, ownAgentUserId: string): string[];
  recordApprovedInvite(roomId: string): void;
  clearApprovedInvite(roomId: string): void;
  listApprovedInvites(): readonly string[];
}

export function createAgentRoomStateStore(): AgentRoomStateStore {
  const rooms = new Map<string, AgentTrackedRoomState>();
  const approvedInvites = new Set<string>();

  function getOrCreate(roomId: string): AgentTrackedRoomState {
    let state = rooms.get(roomId);
    if (!state) {
      state = {
        encryption: null,
        members: new Map(),
        grantsByOwner: new Map(),
        principalsByAgent: new Map(),
      };
      rooms.set(roomId, state);
    }
    return state;
  }

  return {
    get(roomId) {
      return rooms.get(roomId);
    },

    clearRoom(roomId) {
      rooms.delete(roomId);
      approvedInvites.delete(roomId);
    },

    recordApprovedInvite(roomId) {
      approvedInvites.add(roomId);
    },

    clearApprovedInvite(roomId) {
      approvedInvites.delete(roomId);
    },

    listApprovedInvites() {
      return [...approvedInvites];
    },

    applyStateEvents(roomId, events) {
      if (events.length === 0) return;
      const state = getOrCreate(roomId);
      for (const ev of events) {
        if (ev.type === "m.room.encryption" && ev.state_key === "") {
          const alg = ev.content.algorithm;
          if (typeof alg === "string") {
            const periodMs = ev.content.rotation_period_ms;
            const periodMsgs = ev.content.rotation_period_msgs;
            state.encryption = {
              algorithm: alg,
              ...(typeof periodMs === "number" && Number.isFinite(periodMs)
                ? { rotation_period_ms: periodMs }
                : {}),
              ...(typeof periodMsgs === "number" && Number.isFinite(periodMsgs)
                ? { rotation_period_msgs: periodMsgs }
                : {}),
            };
          }
          continue;
        }
        if (ev.type === "m.room.member" && isMatrixUserId(ev.state_key)) {
          const membership = ev.content.membership;
          if (typeof membership === "string" && VALID_MEMBERSHIPS.has(membership)) {
            state.members.set(ev.state_key, membership as MatrixMembership);
          }
          continue;
        }
        if (ev.type === "x.agent.grant") {
          if (!isMatrixUserId(ev.state_key) || ev.state_key !== ev.sender) {
            continue;
          }
          const v = ev.content.v;
          const rawAgents = ev.content.agents;
          if (v === 1 && Array.isArray(rawAgents)) {
            const agents = rawAgents.filter((item): item is string => isMatrixUserId(item));
            state.grantsByOwner.set(ev.state_key, { v: 1, agents });
          } else {
            // Valid owner clearing x.agent.grant (e.g. `{}`) explicitly revokes
            // previously granted agents so active grants revoke with `reason: "owner"`.
            state.grantsByOwner.set(ev.state_key, { v: 1, agents: [] });
          }
          continue;
        }
        if (ev.type === "x.agent.principal") {
          if (!isMatrixUserId(ev.state_key) || ev.state_key !== ev.sender) {
            continue;
          }
          const v = ev.content.v;
          const owner = ev.content.owner;
          const runtime = ev.content.runtime;
          if (
            v === 1 &&
            isMatrixUserId(owner) &&
            (runtime === "private-agent" || runtime === "computer")
          ) {
            state.principalsByAgent.set(ev.state_key, { v: 1, owner, runtime });
          } else {
            state.principalsByAgent.delete(ev.state_key);
          }
        }
      }
    },

    listJoinedHumanMembers(roomId, ownAgentUserId) {
      const state = rooms.get(roomId);
      if (!state) return [];
      const agentSet = new Set<string>([ownAgentUserId]);
      for (const agentId of state.principalsByAgent.keys()) {
        agentSet.add(agentId);
      }
      for (const grant of state.grantsByOwner.values()) {
        for (const agentId of grant.agents) {
          agentSet.add(agentId);
        }
      }

      const humans: string[] = [];
      for (const [userId, membership] of state.members.entries()) {
        if (membership !== "join") continue;
        if (agentSet.has(userId)) continue;
        if (isAgentMatrixUserId(userId)) continue;
        humans.push(userId);
      }
      return humans;
    },
  };
}

export interface AgentSyncInput {
  readonly principalId: string;
  readonly agentUserId: string;
  readonly ownerUserId: string;
  readonly ownerMatrixUserId: string;
  readonly runtime: AgentRuntime;
  readonly since: string | null;
  readonly timeoutMs?: number;
  readonly roomStates: AgentRoomStateStore;
}

export interface AgentSyncDeps {
  readonly client: AgentMatrixClient;
  readonly port: AgentCryptoPort;
  readonly audit?: (event: AuditEventInput) => Promise<void>;
  readonly now?: () => Date;
  readonly resolveOwnerMatrixUserId?: (ownerUserId: string) => Promise<string | null>;
}

export interface AgentSyncPassSummary {
  readonly nextBatch: string;
  readonly toDeviceDroppedCount: number;
  readonly declinedInvites: readonly { readonly roomId: string; readonly reason: string }[];
  readonly joinedRoomIds: readonly string[];
  readonly activatedRoomIds: readonly string[];
  readonly revokedRooms: readonly { readonly roomId: string; readonly reason: string }[];
  readonly rejectedRooms: readonly { readonly roomId: string; readonly reason: string }[];
}

export type AgentSyncResult =
  | { readonly ok: true; readonly summary: AgentSyncPassSummary }
  | { readonly ok: false; readonly reason: "sync-failed"; readonly failure: MatrixFailure }
  | { readonly ok: false; readonly reason: "crypto-sync-error"; readonly error: AgentCryptoError };

/** Returns true when `expiresAt` is unparseable or at/before `nowMs` (fail closed). */
export function isGrantExpired(expiresAt: string, nowMs: number): boolean {
  const expiresAtMs = new Date(expiresAt).getTime();
  return !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs;
}

async function findLiveGrant(
  db: Db,
  principalId: string,
  roomId: string,
): Promise<AgentThreadGrantRow | null> {
  const { data, error } = await db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .select(AGENT_THREAD_GRANT_COLUMNS)
    .eq("principal_id", principalId)
    .eq("room_id", roomId)
    .in("state", ["pending", "active"])
    .maybeSingle();
  if (error || !data) return null;
  return data as AgentThreadGrantRow;
}

async function listPendingGrants(db: Db, principalId: string): Promise<AgentThreadGrantRow[]> {
  const { data, error } = await db
    .from(AGENT_THREAD_GRANTS_TABLE)
    .select(AGENT_THREAD_GRANT_COLUMNS)
    .eq("principal_id", principalId)
    .eq("state", "pending");
  if (error || !Array.isArray(data)) return [];
  return data as AgentThreadGrantRow[];
}

async function resolveOwnerMatrixId(
  db: Db,
  ownerUserId: string,
  expectedOwnerUserId: string,
  expectedOwnerMatrixUserId: string,
  customResolver?: (ownerUserId: string) => Promise<string | null>,
): Promise<string | null> {
  if (ownerUserId === expectedOwnerUserId) {
    return expectedOwnerMatrixUserId;
  }
  if (customResolver) {
    return customResolver(ownerUserId);
  }
  const account = await getMatrixAccount(db, { userId: ownerUserId });
  if (!account.ok || !account.data.enabled || account.data.state !== "active") {
    return null;
  }
  return account.data.user_id;
}

/**
 * Run one restricted sync pass for an agent principal:
 * 1. Fetch restricted state-only sync from the homeserver.
 * 2. Strip all `to_device` events (`toDevice: []`) before feeding `port.receiveSync`.
 * 3. Verify invites against pending DB grants from the inviter; decline unsolicited ones.
 * 4. Inspect joined rooms (hybrid encryption, owner membership, `x.agent.grant`),
 *    publish `x.agent.principal`, activate pending grants, and revoke on owner-left
 *    or agent removal.
 */
export async function runAgentSyncPass(
  db: Db,
  input: AgentSyncInput,
  deps: AgentSyncDeps,
): Promise<AgentSyncResult> {
  const nowFn = deps.now ?? (() => new Date());
  const auditFn = deps.audit ?? ((event: AuditEventInput) => recordAudit(db, event));

  const syncRes = await deps.client.restrictedSync({
    since: input.since,
    timeoutMs: input.timeoutMs ?? 0,
  });
  if (!syncRes.ok) {
    return { ok: false, reason: "sync-failed", failure: syncRes };
  }
  const sync = syncRes.value;

  // CRITICAL (§C.6 / §G): Always pass empty `toDevice: []` to crypto,
  // regardless of anything returned by the homeserver.
  const cryptoSync = await deps.port.receiveSync({
    since: input.since,
    nextBatch: sync.nextBatch,
    toDevice: [],
    deviceLists: {
      changed: [...sync.deviceLists.changed],
      left: [...sync.deviceLists.left],
    },
    oneTimeKeyCounts: sync.oneTimeKeyCounts ? { ...sync.oneTimeKeyCounts } : null,
    unusedFallbackKeyTypes: sync.unusedFallbackKeyTypes ? [...sync.unusedFallbackKeyTypes] : null,
  });
  if (!cryptoSync.ok) {
    return { ok: false, reason: "crypto-sync-error", error: cryptoSync.error };
  }

  const nextBatch = cryptoSync.value.nextBatch;
  const now = nowFn();
  const nowIso = now.toISOString();

  const declinedInvites: Array<{ roomId: string; reason: string }> = [];
  const joinedRoomIds: string[] = [];
  const activatedRoomIds: string[] = [];
  const revokedRooms: Array<{ roomId: string; reason: string }> = [];
  const rejectedRooms: Array<{ roomId: string; reason: string }> = [];

  // 1. Handle rooms where the agent left or was kicked/banned.
  for (const [roomId, leaveData] of Object.entries(sync.rooms.leave)) {
    input.roomStates.applyStateEvents(roomId, leaveData.stateEvents);
    const grant = await findLiveGrant(db, input.principalId, roomId);
    if (grant) {
      await revokeAgentThreadGrant(
        db,
        { grantId: grant.id, reason: "removed" },
        { audit: auditFn, now: nowFn },
      );
      revokedRooms.push({ roomId, reason: "removed" });
    }
    await deps.port.discardRoomKey?.(roomId);
    input.roomStates.clearRoom(roomId);
  }

  // 2. Handle incoming room invites: accept ONLY if a matching pending grant from inviter exists.
  for (const [roomId, inviteData] of Object.entries(sync.rooms.invite)) {
    const inviteMemberEvent = inviteData.inviteStateEvents.find(
      (ev) =>
        ev.type === "m.room.member" &&
        ev.state_key === input.agentUserId &&
        ev.content.membership === "invite",
    );
    const inviter = inviteMemberEvent?.sender ?? null;
    const grant = await findLiveGrant(db, input.principalId, roomId);

    if (!grant) {
      await deps.client.leaveRoom(roomId);
      declinedInvites.push({ roomId, reason: "no-pending-grant" });
      continue;
    }

    if (isGrantExpired(grant.expires_at, now.getTime())) {
      await revokeAgentThreadGrant(
        db,
        { grantId: grant.id, reason: "expired" },
        { audit: auditFn, now: nowFn },
      );
      await deps.client.leaveRoom(roomId);
      declinedInvites.push({ roomId, reason: "grant-expired" });
      revokedRooms.push({ roomId, reason: "expired" });
      continue;
    }

    if (grant.state !== "pending") {
      await deps.client.leaveRoom(roomId);
      declinedInvites.push({ roomId, reason: "grant-not-pending" });
      continue;
    }

    const grantOwnerMatrixId = await resolveOwnerMatrixId(
      db,
      grant.owner_user_id,
      input.ownerUserId,
      input.ownerMatrixUserId,
      deps.resolveOwnerMatrixUserId,
    );
    if (!grantOwnerMatrixId || grant.owner_user_id !== input.ownerUserId || inviter !== grantOwnerMatrixId) {
      await deps.client.leaveRoom(roomId);
      declinedInvites.push({ roomId, reason: "inviter-not-owner" });
      continue;
    }

    input.roomStates.recordApprovedInvite(roomId);
    const joinRes = await deps.client.joinRoom(roomId);
    if (joinRes.ok) {
      input.roomStates.clearApprovedInvite(roomId);
      joinedRoomIds.push(roomId);
    } else if (!joinRes.retryable) {
      input.roomStates.clearApprovedInvite(roomId);
    }
  }

  // 2b. Retry previously approved invites whose join failed with a retryable error (e.g. 429).
  for (const roomId of input.roomStates.listApprovedInvites()) {
    if (
      Object.hasOwn(sync.rooms.invite, roomId) ||
      Object.hasOwn(sync.rooms.leave, roomId) ||
      Object.hasOwn(sync.rooms.join, roomId)
    ) {
      continue;
    }
    const grant = await findLiveGrant(db, input.principalId, roomId);
    if (!grant || grant.state !== "pending") {
      input.roomStates.clearApprovedInvite(roomId);
      continue;
    }
    if (isGrantExpired(grant.expires_at, now.getTime())) {
      await revokeAgentThreadGrant(
        db,
        { grantId: grant.id, reason: "expired" },
        { audit: auditFn, now: nowFn },
      );
      input.roomStates.clearApprovedInvite(roomId);
      revokedRooms.push({ roomId, reason: "expired" });
      continue;
    }
    const joinRes = await deps.client.joinRoom(roomId);
    if (joinRes.ok) {
      input.roomStates.clearApprovedInvite(roomId);
      joinedRoomIds.push(roomId);
    } else if (!joinRes.retryable) {
      input.roomStates.clearApprovedInvite(roomId);
    }
  }

  // 3. Handle joined rooms: verify encryption, owner presence, x.agent.grant, and live revocations.
  // Also re-check any still-pending grant whose joined state was cached in an earlier sync pass
  // (e.g., when publishing x.agent.principal hit a transient 429 rate limit).
  const joinedEntries: Array<[string, { readonly stateEvents: readonly MatrixStateEvent[] }]> = [
    ...Object.entries(sync.rooms.join),
  ];
  const seenJoinedRooms = new Set(joinedEntries.map(([id]) => id));
  const pendingGrants = await listPendingGrants(db, input.principalId);
  for (const pendingGrant of pendingGrants) {
    const pendingRoomId = pendingGrant.room_id;
    if (seenJoinedRooms.has(pendingRoomId) || Object.hasOwn(sync.rooms.leave, pendingRoomId)) {
      continue;
    }
    if (input.roomStates.get(pendingRoomId)) {
      seenJoinedRooms.add(pendingRoomId);
      joinedEntries.push([pendingRoomId, { stateEvents: [] }]);
    }
  }

  for (const [roomId, joinData] of joinedEntries) {
    input.roomStates.applyStateEvents(roomId, joinData.stateEvents);
    const roomState = input.roomStates.get(roomId);
    const grant = await findLiveGrant(db, input.principalId, roomId);

    if (!grant) {
      await deps.client.leaveRoom(roomId);
      await deps.port.discardRoomKey?.(roomId);
      input.roomStates.clearRoom(roomId);
      continue;
    }

    if (isGrantExpired(grant.expires_at, now.getTime())) {
      await revokeAgentThreadGrant(
        db,
        { grantId: grant.id, reason: "expired" },
        { audit: auditFn, now: nowFn },
      );
      await deps.client.leaveRoom(roomId);
      await deps.port.discardRoomKey?.(roomId);
      input.roomStates.clearRoom(roomId);
      revokedRooms.push({ roomId, reason: "expired" });
      continue;
    }

    const agentMembership = roomState?.members.get(input.agentUserId);
    if (agentMembership === "leave" || agentMembership === "ban") {
      await revokeAgentThreadGrant(
        db,
        { grantId: grant.id, reason: "removed" },
        { audit: auditFn, now: nowFn },
      );
      await deps.port.discardRoomKey?.(roomId);
      input.roomStates.clearRoom(roomId);
      revokedRooms.push({ roomId, reason: "removed" });
      continue;
    }

    const grantOwnerMatrixId = await resolveOwnerMatrixId(
      db,
      grant.owner_user_id,
      input.ownerUserId,
      input.ownerMatrixUserId,
      deps.resolveOwnerMatrixUserId,
    );
    const ownerMembership = grantOwnerMatrixId ? roomState?.members.get(grantOwnerMatrixId) : undefined;
    if (!grantOwnerMatrixId || ownerMembership === "leave" || ownerMembership === "ban" || ownerMembership !== "join") {
      await revokeAgentThreadGrant(
        db,
        { grantId: grant.id, reason: "owner-left" },
        { audit: auditFn, now: nowFn },
      );
      await deps.client.leaveRoom(roomId);
      await deps.port.discardRoomKey?.(roomId);
      input.roomStates.clearRoom(roomId);
      revokedRooms.push({ roomId, reason: "owner-left" });
      continue;
    }

    // Room must use hybrid encryption algorithm; never allow plaintext or non-hybrid rooms.
    const encryption = roomState?.encryption ?? null;
    if (!encryption || encryption.algorithm !== HYBRID_ROOM_ALGORITHM) {
      await revokeAgentThreadGrant(
        db,
        { grantId: grant.id, reason: "removed" },
        { audit: auditFn, now: nowFn },
      );
      await deps.client.leaveRoom(roomId);
      await deps.port.discardRoomKey?.(roomId);
      input.roomStates.clearRoom(roomId);
      rejectedRooms.push({ roomId, reason: "room-unsupported" });
      continue;
    }

    const encOutcome = await deps.port.setRoomEncryption(roomId, encryption);
    if (!encOutcome.ok || encOutcome.value.status === "unsupported") {
      await revokeAgentThreadGrant(
        db,
        { grantId: grant.id, reason: "removed" },
        { audit: auditFn, now: nowFn },
      );
      await deps.client.leaveRoom(roomId);
      await deps.port.discardRoomKey?.(roomId);
      input.roomStates.clearRoom(roomId);
      rejectedRooms.push({ roomId, reason: "room-unsupported" });
      continue;
    }

    const ownerGrantEvent = roomState?.grantsByOwner.get(grantOwnerMatrixId);

    if (grant.state === "pending") {
      if (!ownerGrantEvent || ownerGrantEvent.v !== 1 || !ownerGrantEvent.agents.includes(input.agentUserId)) {
        await revokeAgentThreadGrant(
          db,
          { grantId: grant.id, reason: "removed" },
          { audit: auditFn, now: nowFn },
        );
        await deps.client.leaveRoom(roomId);
        await deps.port.discardRoomKey?.(roomId);
        input.roomStates.clearRoom(roomId);
        rejectedRooms.push({ roomId, reason: "missing-room-grant-state" });
        continue;
      }

      const publishRes = await deps.client.sendAgentPrincipalState({
        roomId,
        content: {
          v: 1,
          owner: grantOwnerMatrixId,
          runtime: input.runtime,
        },
      });
      if (!publishRes.ok) {
        if (!publishRes.retryable) {
          await revokeAgentThreadGrant(
            db,
            { grantId: grant.id, reason: "removed" },
            { audit: auditFn, now: nowFn },
          );
          await deps.client.leaveRoom(roomId);
          input.roomStates.clearRoom(roomId);
          rejectedRooms.push({ roomId, reason: "principal-state-refused" });
        }
        continue;
      }

      // Record our own x.agent.principal event in local state store too.
      input.roomStates.applyStateEvents(roomId, [
        {
          type: "x.agent.principal",
          state_key: input.agentUserId,
          sender: input.agentUserId,
          content: { v: 1, owner: grantOwnerMatrixId, runtime: input.runtime },
        },
      ]);

      const { data: activated } = await db
        .from(AGENT_THREAD_GRANTS_TABLE)
        .update({
          state: "active",
          activated_at: nowIso,
        })
        .eq("id", grant.id)
        .eq("state", "pending")
        .select(AGENT_THREAD_GRANT_COLUMNS)
        .maybeSingle();

      if (activated) {
        activatedRoomIds.push(roomId);
        await auditFn({
          userId: grant.owner_user_id,
          action: "agent.grant.activated",
          surface: "agent-threads",
          detail: {
            grantId: grant.id,
            principalId: grant.principal_id,
            roomId,
          },
        });
      }
      continue;
    }

    // Active grant: if the owner updated x.agent.grant and removed this agent, revoke & leave.
    if (
      grant.state === "active" &&
      ownerGrantEvent &&
      !ownerGrantEvent.agents.includes(input.agentUserId)
    ) {
      const revokeRes = await revokeAgentThreadGrant(
        db,
        { grantId: grant.id, reason: "owner", actorUserId: grant.owner_user_id },
        { audit: auditFn, now: nowFn },
      );
      if (revokeRes.ok) {
        await deps.client.leaveRoom(roomId);
        await deps.port.discardRoomKey?.(roomId);
        input.roomStates.clearRoom(roomId);
        revokedRooms.push({ roomId, reason: "owner" });
      }
    }
  }

  return {
    ok: true,
    summary: {
      nextBatch,
      toDeviceDroppedCount: sync.toDeviceDroppedCount,
      declinedInvites,
      joinedRoomIds,
      activatedRoomIds,
      revokedRooms,
      rejectedRooms,
    },
  };
}

/**
 * Run a sync pass and, if any invited room was newly joined, immediately run
 * one follow-up sync pass (with `timeoutMs: 0`) so joined-room state is
 * verified, `x.agent.principal` is published, and pending grants activate.
 */
export async function syncAgentAndSettle(
  db: Db,
  input: AgentSyncInput,
  deps: AgentSyncDeps,
): Promise<AgentSyncResult> {
  const first = await runAgentSyncPass(db, input, deps);
  if (!first.ok || first.summary.joinedRoomIds.length === 0) {
    return first;
  }

  const second = await runAgentSyncPass(
    db,
    { ...input, since: first.summary.nextBatch, timeoutMs: 0 },
    deps,
  );
  if (!second.ok) {
    return second;
  }

  return {
    ok: true,
    summary: {
      nextBatch: second.summary.nextBatch,
      toDeviceDroppedCount: first.summary.toDeviceDroppedCount + second.summary.toDeviceDroppedCount,
      declinedInvites: [...first.summary.declinedInvites, ...second.summary.declinedInvites],
      joinedRoomIds: [...first.summary.joinedRoomIds, ...second.summary.joinedRoomIds],
      activatedRoomIds: [...first.summary.activatedRoomIds, ...second.summary.activatedRoomIds],
      revokedRooms: [...first.summary.revokedRooms, ...second.summary.revokedRooms],
      rejectedRooms: [...first.summary.rejectedRooms, ...second.summary.rejectedRooms],
    },
  };
}

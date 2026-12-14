// Single-act organization member offboarding (Mission 21 S9).
//
// Removing a member from an organization performs four coordinated actions in
// one server call:
//   1. Remove org membership via `lib/orgs.ts#removeMember` (preserving all
//      admin, self-leave, last-admin, and resource-ownership checks).
//   2. Revoke all active/pending agent thread grants owned by the member
//      (`revokeGrantsForOwner`, S6 O15 conservative all-grants scope).
//   3. Deactivate agent principals owned by the member and close their paired
//      homeserver accounts when the identity bridge is configured.
//   4. Revoke membership in the organization's configured default human Matrix
//      room when both a default room and a homeserver removal hook are active.
//
// Kept in `modules/orgs/` rather than `lib/orgs.ts` because `lib/` must never
// import from `modules/`.

import type {
  OrgAgentDeactivationStatus,
  OrgGrantsRevocationStatus,
  OrgMemberOffboardingSummary,
  OrgRoomRemovalStatus,
} from "@mike/contracts";
import { recordAudit, type AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import type { MatrixIdentityConfig } from "../../lib/matrixIdentityConfig";
import { removeMember, type OrgResult } from "../../lib/orgs";
import { revokeGrantsForOwner } from "../agent-threads/agentThreads.service";
import {
  deactivateAgentPrincipalsForOwner,
  getMatrixAccount,
  readyMatrixIdentityConfig,
} from "../matrix-identity/matrixIdentity.service";

const ORG_CHAT_SETTINGS_TABLE = "org_chat_settings";
const MATRIX_ACCOUNTS_TABLE = "matrix_accounts";

export interface RoomRemovalInput {
  roomId: string;
  matrixUserId: string;
  reason: string;
}

export type RoomRemovalResult = { ok: true } | { ok: false };

export interface OrgOffboardingDeps {
  revokeGrantsForOwner?: typeof revokeGrantsForOwner;
  deactivateAgentPrincipalsForOwner?: typeof deactivateAgentPrincipalsForOwner;
  getMatrixAccount?: typeof getMatrixAccount;
  resolveMatrixUserId?: (userId: string) => Promise<string | null>;
  removeUserFromRoom?: (input: RoomRemovalInput) => Promise<RoomRemovalResult>;
  readyMatrixConfig?: () => MatrixIdentityConfig | null;
  matrixConfig?: MatrixIdentityConfig | null;
  fetchImpl?: typeof fetch;
  audit?: (event: AuditEventInput) => Promise<void>;
}

async function kickUserFromHomeserverRoom(args: {
  config: MatrixIdentityConfig;
  roomId: string;
  matrixUserId: string;
  reason: string;
  fetchImpl?: typeof fetch;
}): Promise<RoomRemovalResult> {
  const doFetch = args.fetchImpl ?? fetch;
  try {
    const response = await doFetch(
      `${args.config.homeserverUrl}/_matrix/client/v3/rooms/${encodeURIComponent(args.roomId)}/kick`,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${args.config.adminAccessToken}`,
        },
        body: JSON.stringify({
          user_id: args.matrixUserId,
          reason: args.reason,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(args.config.requestTimeoutMs),
      },
    );
    return response.status >= 200 && response.status < 300 ? { ok: true } : { ok: false };
  } catch {
    return { ok: false };
  }
}

async function lookupPersonMatrixUserId(
  db: Db,
  userId: string,
  matrixConfig: MatrixIdentityConfig | null,
  deps: OrgOffboardingDeps,
): Promise<string | null> {
  if (deps.resolveMatrixUserId) {
    return deps.resolveMatrixUserId(userId);
  }
  if (deps.getMatrixAccount) {
    const account = await deps.getMatrixAccount(db, { userId });
    if (!account.ok) throw new Error("failed to read matrix account");
    if (!account.data.enabled) return null;
    return account.data.state === "active" ? account.data.user_id : null;
  }
  if (matrixConfig) {
    const account = await getMatrixAccount(db, { userId }, { config: matrixConfig });
    if (!account.ok) throw new Error("failed to read matrix account");
    if (!account.data.enabled) return null;
    return account.data.state === "active" ? account.data.user_id : null;
  }

  const { data, error } = await db
    .from(MATRIX_ACCOUNTS_TABLE)
    .select("localpart, server_name, state")
    .eq("owner_user_id", userId)
    .eq("kind", "person")
    .eq("state", "active")
    .maybeSingle();
  if (error) throw new Error(error.message);
  const row = data as { localpart?: unknown; server_name?: unknown } | null;
  if (typeof row?.localpart === "string" && typeof row?.server_name === "string") {
    return `@${row.localpart}:${row.server_name}`;
  }
  return null;
}

/**
 * Remove a member from an organization and execute single-act offboarding
 * cleanup (agent thread grants, agent principals, and default org room
 * membership). Authorization failures from `removeMember` are returned
 * untouched before any revocation runs.
 */
export async function offboardOrgMember(
  db: Db,
  params: {
    actorUserId: string;
    actorEmail?: string | null;
    orgId: string;
    targetUserId: string;
  },
  deps: OrgOffboardingDeps = {},
): Promise<OrgResult<{ summary: OrgMemberOffboardingSummary }>> {
  const removal = await removeMember(db, {
    actorId: params.actorUserId,
    actorEmail: params.actorEmail,
    orgId: params.orgId,
    targetUserId: params.targetUserId,
  });
  if (!removal.ok) return removal;

  // 1. Revoke all active/pending agent thread grants owned by targetUserId.
  let revokedGrants = 0;
  let grantsDeactivatedPrincipals = 0;
  let grantsRevocationStatus: OrgGrantsRevocationStatus = "failed";
  try {
    const revokeGrantsFn = deps.revokeGrantsForOwner ?? revokeGrantsForOwner;
    const grantsRes = await revokeGrantsFn(db, {
      ownerUserId: params.targetUserId,
      orgId: params.orgId,
      reason: "offboarding",
      actorUserId: params.actorUserId,
    });
    if (grantsRes.ok) {
      revokedGrants = grantsRes.data.revokedGrants;
      grantsDeactivatedPrincipals = grantsRes.data.deactivatedPrincipals;
      grantsRevocationStatus = "revoked";
    }
  } catch {
    grantsRevocationStatus = "failed";
  }

  // 2. Deactivate agent principals owned by targetUserId.
  const matrixConfig =
    deps.matrixConfig !== undefined
      ? deps.matrixConfig
      : (deps.readyMatrixConfig ?? readyMatrixIdentityConfig)();
  let deactivatedPrincipals = grantsDeactivatedPrincipals;
  let closedAgentAccounts = 0;
  let agentDeactivationStatus: OrgAgentDeactivationStatus = "failed";
  try {
    const deactivateFn =
      deps.deactivateAgentPrincipalsForOwner ?? deactivateAgentPrincipalsForOwner;
    const deactivateRes = await deactivateFn(db, {
      ownerUserId: params.targetUserId,
      reason: "offboarding",
    });
    if (deactivateRes.ok) {
      revokedGrants += deactivateRes.data.revokedGrants;
      deactivatedPrincipals += deactivateRes.data.deactivatedPrincipals;
      closedAgentAccounts = deactivateRes.data.closedAccounts;
      agentDeactivationStatus =
        matrixConfig === null && deactivatedPrincipals === 0 && closedAgentAccounts === 0
          ? "skipped_unconfigured"
          : "deactivated";
    }
  } catch {
    agentDeactivationStatus = "failed";
  }

  // 3. Revoke membership in the organization's default Matrix room when configured.
  let defaultRoomId: string | null = null;
  let roomRemovalStatus: OrgRoomRemovalStatus = "skipped_unconfigured";
  try {
    const { data: settingsRow, error: settingsError } = await db
      .from(ORG_CHAT_SETTINGS_TABLE)
      .select("default_room_id")
      .eq("org_id", params.orgId)
      .maybeSingle();
    if (settingsError) {
      roomRemovalStatus = "failed";
    } else {
      const configuredRoomId = (settingsRow as { default_room_id?: unknown } | null)?.default_room_id;
      defaultRoomId = typeof configuredRoomId === "string" ? configuredRoomId : null;
      if (!defaultRoomId) {
        roomRemovalStatus = "skipped_unconfigured";
      } else if (!matrixConfig && !deps.removeUserFromRoom) {
        roomRemovalStatus = "skipped_unconfigured";
      } else {
        const matrixUserId = await lookupPersonMatrixUserId(
          db,
          params.targetUserId,
          matrixConfig,
          deps,
        );
        if (!matrixUserId) {
          roomRemovalStatus = "skipped_no_account";
        } else {
          const removeRoomFn =
            deps.removeUserFromRoom ??
            ((input: RoomRemovalInput) =>
              matrixConfig
                ? kickUserFromHomeserverRoom({
                    config: matrixConfig,
                    roomId: input.roomId,
                    matrixUserId: input.matrixUserId,
                    reason: input.reason,
                    fetchImpl: deps.fetchImpl,
                  })
                : Promise.resolve({ ok: false as const }));
          const roomResult = await removeRoomFn({
            roomId: defaultRoomId,
            matrixUserId,
            reason: "offboarding",
          });
          roomRemovalStatus = roomResult.ok ? "removed" : "failed";
        }
      }
    }
  } catch {
    roomRemovalStatus = "failed";
  }

  const summary: OrgMemberOffboardingSummary = {
    orgId: params.orgId,
    targetUserId: params.targetUserId,
    membershipRemoved: true,
    revokedGrants,
    grantsRevocationStatus,
    deactivatedPrincipals,
    closedAgentAccounts,
    agentDeactivationStatus,
    defaultRoomId,
    roomRemovalStatus,
  };

  const audit = deps.audit ?? ((event: AuditEventInput) => recordAudit(db, event));
  try {
    await audit({
      userId: params.actorUserId,
      userEmail: params.actorEmail ?? null,
      action: "org.member.offboarded",
      surface: "orgs",
      title: params.targetUserId,
      detail: {
        org_id: params.orgId,
        target_user_id: params.targetUserId,
        revoked_grants: revokedGrants,
        grants_revocation_status: grantsRevocationStatus,
        deactivated_principals: deactivatedPrincipals,
        closed_agent_accounts: closedAgentAccounts,
        agent_deactivation_status: agentDeactivationStatus,
        default_room_id: defaultRoomId,
        room_removal_status: roomRemovalStatus,
      },
    });
  } catch {
    // Audit is fire-and-forget; never fail or leak exceptions after offboarding.
  }

  return { ok: true, summary };
}

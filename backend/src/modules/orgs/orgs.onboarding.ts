// Organization chat onboarding: default human Matrix room registry and
// explicit invite-acceptance links.
//
// Invariant: organizations NEVER have a shared org agent. Each organization may
// optionally configure one default human room (`org_chat_settings.default_room_id`),
// while every member retains their own private agent thread and joins rooms only
// by explicit acceptance.

import type { OrgChatOnboardingResponse } from "@mike/contracts";
import { recordAudit, type AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import { getOrg } from "../../lib/orgs";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";

const ORG_CHAT_SETTINGS_TABLE = "org_chat_settings";

const MATRIX_ROOM_ID_PATTERN =
  /^![A-Za-z0-9._~+-]+:(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/;
const INVITATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface OrgOnboardingDeps {
  now?: () => Date;
  audit?: (event: AuditEventInput) => Promise<void>;
}

function isValidMatrixRoomId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 255 && MATRIX_ROOM_ID_PATTERN.test(value);
}

function onboardingPayload(orgId: string, defaultRoomId: string | null): OrgChatOnboardingResponse {
  return {
    orgId,
    defaultRoomId,
    hasOrgAgent: false,
    inviteAcceptRequired: true,
    privateAgentThreadReady: true,
  };
}

/**
 * Read organization chat onboarding state for an active organization member.
 * Enforces org membership via `getOrg`.
 */
export async function getOrgChatOnboarding(
  db: Db,
  params: { userId: string; orgId: string },
): Promise<ServiceResult<OrgChatOnboardingResponse>> {
  const orgRes = await getOrg(db, { userId: params.userId, orgId: params.orgId });
  if (!orgRes.ok) {
    if (orgRes.kind === "db_error") {
      return internalFailure(new Error(orgRes.detail));
    }
    return failure("not_found", "Organization not found");
  }

  const { data, error } = await db
    .from(ORG_CHAT_SETTINGS_TABLE)
    .select("default_room_id")
    .eq("org_id", params.orgId)
    .maybeSingle();
  if (error) return internalFailure(error);

  const row = data as { default_room_id?: unknown } | null;
  const defaultRoomId = typeof row?.default_room_id === "string" ? row.default_room_id : null;
  return ok(onboardingPayload(params.orgId, defaultRoomId));
}

/**
 * Admin-only: set or clear (`null`) the organization's default human Matrix room.
 */
export async function setOrgDefaultChatRoom(
  db: Db,
  params: { userId: string; userEmail?: string | null; orgId: string; roomId: unknown },
  deps: OrgOnboardingDeps = {},
): Promise<ServiceResult<OrgChatOnboardingResponse>> {
  const orgRes = await getOrg(db, { userId: params.userId, orgId: params.orgId });
  if (!orgRes.ok) {
    if (orgRes.kind === "db_error") {
      return internalFailure(new Error(orgRes.detail));
    }
    return failure("not_found", "Organization not found");
  }
  if (orgRes.org.role !== "admin") {
    return failure("forbidden", "Only an organization admin can do that.", "org_admin_required");
  }

  if (params.roomId !== null && !isValidMatrixRoomId(params.roomId)) {
    return failure(
      "validation",
      "defaultRoomId must be a valid Matrix room ID or null.",
      "invalid_room_id",
    );
  }
  const normalizedRoomId: string | null = params.roomId;
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();

  const { error } = await db.from(ORG_CHAT_SETTINGS_TABLE).upsert(
    {
      org_id: params.orgId,
      default_room_id: normalizedRoomId,
      updated_by: params.userId,
      updated_at: nowIso,
    },
    { onConflict: "org_id" },
  );
  if (error) return internalFailure(error);

  const audit = deps.audit ?? ((event: AuditEventInput) => recordAudit(db, event));
  await audit({
    userId: params.userId,
    userEmail: params.userEmail ?? null,
    action: normalizedRoomId ? "org.chat_room.updated" : "org.chat_room.cleared",
    surface: "orgs",
    detail: {
      org_id: params.orgId,
      default_room_id: normalizedRoomId,
      has_org_agent: false,
    },
  });

  return ok(onboardingPayload(params.orgId, normalizedRoomId));
}

/**
 * Build an explicit invite-acceptance URL on the app origin.
 * Never auto-joins: acceptance still requires `POST /user/invitations/:id/accept`
 * and explicit Matrix room invite consent.
 */
export function buildOrgInviteOnboardingLink(baseUrl: string, invitationId: string): string {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    throw new TypeError("baseUrl must be a non-empty HTTP(S) URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new TypeError("baseUrl must be a valid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError("baseUrl must use http or https.");
  }
  if (parsed.username || parsed.password) {
    throw new TypeError("baseUrl must not contain credentials.");
  }
  if (typeof invitationId !== "string" || !INVITATION_ID_PATTERN.test(invitationId)) {
    throw new TypeError("invitationId must be a valid invitation identifier.");
  }
  return `${parsed.origin}/invitations/${encodeURIComponent(invitationId)}`;
}

/**
 * Best-effort onboarding summary returned right after `acceptInvitation` commits
 * membership, allowing clients to prompt explicit room-join consent without
 * auto-joining or provisioning any org agent.
 */
export async function getOrgInviteAcceptOnboarding(
  db: Db,
  params: { userId: string; orgId: string },
): Promise<{
  defaultRoomId: string | null;
  hasOrgAgent: false;
  privateAgentThreadReady: true;
}> {
  try {
    const onboarding = await getOrgChatOnboarding(db, params);
    if (onboarding.ok) {
      return {
        defaultRoomId: onboarding.data.defaultRoomId,
        hasOrgAgent: false,
        privateAgentThreadReady: true,
      };
    }
  } catch {
    // Fall back safely after membership commit; never fail invite acceptance.
  }
  return {
    defaultRoomId: null,
    hasOrgAgent: false,
    privateAgentThreadReady: true,
  };
}

// Finding colleagues on this install (design §8.2, decision D-ORG-POLICY: no
// public directory). A signed-in person names ONE organisation they belong
// to and gets the chat ids of that organisation's members who already have
// an active chat account here, so a direct message or a group can start
// without anyone typing a random localpart.
//
// The rule:
// - Authorisation is exactly the roster's: lib/access getOrgRole, the check
//   GET /orgs/:orgId/members (lib/orgs listMembers) makes. A caller who may
//   not read the roster gets the same 404 the roster gives, whether the
//   organisation exists or not.
// - The answer is a subset of what that roster already shows the caller
//   (member ids, names and emails): display name and chat id, for members
//   with an `active` account. Whether a colleague has opened chat is the one
//   new fact, and it is limited to people the caller already sees by name.
//   A member without an account is simply absent; nothing is created for
//   them (this never provisions).
// - Search (`query`) matches display names and email addresses only within
//   that roster, so it is no oracle for arbitrary addresses.
// - People on other homes are found by exact chat id in the client; there is
//   no lookup for them here.
import type { MatrixContactsResolveResponse } from "@mike/contracts";
import type { Db } from "../../lib/db";
import { getOrgRole } from "../../lib/access";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import { bridge, UNAVAILABLE, type BridgeOverrides } from "./matrixIdentity.context";
import { isPersonLocalpart, matrixUserId } from "./matrixIdentity.shared";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CONTACTS_DEFAULT_LIMIT = 50;
export const CONTACTS_MAX_LIMIT = 100;
const MAX_QUERY = 100;

interface ResolveInput {
  orgId: string;
  memberUserId: string | null;
  query: string | null;
  cursor: string | null;
  limit: number;
}

function parse(body: unknown): ResolveInput | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  const optionalId = (value: unknown) =>
    value === undefined || value === null ? null : typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
  if (typeof input.org_id !== "string" || !UUID.test(input.org_id)) return null;
  const memberUserId = optionalId(input.member_user_id);
  const cursor = optionalId(input.cursor);
  if (memberUserId === undefined || cursor === undefined) return null;
  let query: string | null = null;
  if (input.query !== undefined && input.query !== null) {
    if (typeof input.query !== "string") return null;
    query = input.query.trim().toLowerCase();
    if (query.length === 0 || query.length > MAX_QUERY) return null;
  }
  let limit = CONTACTS_DEFAULT_LIMIT;
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > CONTACTS_MAX_LIMIT) {
      return null;
    }
    limit = input.limit;
  }
  return { orgId: input.org_id.toLowerCase(), memberUserId, query, cursor, limit };
}

function matches(query: string, profile: { email: string | null; display_name: string | null }): boolean {
  const name = (profile.display_name ?? "").toLowerCase();
  const email = (profile.email ?? "").toLowerCase();
  if (email.startsWith(query) || name.startsWith(query)) return true;
  return name.split(/\s+/).some((word) => word.startsWith(query));
}

export async function resolveColleagues(
  db: Db,
  args: { userId: string; emailConfirmed: boolean; body: unknown },
  overrides: BridgeOverrides = {},
): Promise<ServiceResult<MatrixContactsResolveResponse>> {
  const b = bridge(db, overrides);
  if (!b) return UNAVAILABLE();
  if (!args.emailConfirmed) {
    return failure("forbidden", "Confirm your email address before using chat.", "email_unconfirmed");
  }
  const input = parse(args.body);
  if (!input) return failure("validation", "Name one organization, and optionally a member or a search.", "invalid_request");

  // The roster's own check, and the roster's own answer when it fails.
  const role = await getOrgRole(args.userId, input.orgId, db);
  if (!role) return failure("not_found", "Organization not found");

  let members = db.from("org_members").select("user_id").eq("org_id", input.orgId);
  if (input.memberUserId) members = members.eq("user_id", input.memberUserId);
  const { data: memberRows, error: membersError } = await members;
  if (membersError) return internalFailure(membersError);
  const memberIds = [
    ...new Set(
      ((memberRows ?? []) as { user_id: string }[])
        .map((m) => m.user_id)
        .filter((id) => id && id !== args.userId && (!input.cursor || id > input.cursor)),
    ),
  ].sort();
  if (memberIds.length === 0) return ok({ contacts: [], next_cursor: null });

  const accounts = await b.store.findActiveForOwners(memberIds, b.config.serverName);
  if (!accounts.ok) return internalFailure(accounts.error);
  const accountByOwner = new Map(
    accounts.data
      .filter((row) => row.owner_user_id !== null && row.kind === "person" && isPersonLocalpart(row.localpart))
      .map((row) => [row.owner_user_id as string, row]),
  );
  const withChat = memberIds.filter((id) => accountByOwner.has(id));
  if (withChat.length === 0) return ok({ contacts: [], next_cursor: null });

  const profiles = new Map<string, { email: string | null; display_name: string | null }>();
  for (let i = 0; i < withChat.length; i += 500) {
    const { data, error } = await db
      .from("user_profiles")
      .select("user_id, email, display_name")
      .in("user_id", withChat.slice(i, i + 500));
    if (error) return internalFailure(error);
    for (const p of (data ?? []) as { user_id: string; email: string | null; display_name: string | null }[]) {
      profiles.set(p.user_id, { email: p.email ?? null, display_name: p.display_name ?? null });
    }
  }

  const eligible = withChat.filter((id) => !input.query || matches(input.query, profiles.get(id) ?? { email: null, display_name: null }));
  const page = eligible.slice(0, input.limit);
  return ok({
    contacts: page.map((id) => {
      const row = accountByOwner.get(id)!;
      return { display_name: profiles.get(id)?.display_name ?? null, user_id: matrixUserId(row.localpart, row.server_name) };
    }),
    next_cursor: eligible.length > input.limit ? page[page.length - 1] : null,
  });
}

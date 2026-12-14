import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AuditEventInput } from "../../../lib/audit";
import type { Db } from "../../../lib/db";
import type { MatrixIdentityConfig } from "../../../lib/matrixIdentityConfig";
import { failure, internalFailure, ok } from "../../../lib/serviceResult";
import { offboardOrgMember } from "../orgs.service";

type Row = Record<string, unknown>;

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const ADMIN_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_MEMBER_ID = "44444444-4444-4444-8444-444444444444";
const PRINCIPAL_ID = "55555555-5555-4555-8555-555555555555";
const AGENT_ACCOUNT_ID = "66666666-6666-4666-8666-666666666666";
const PERSON_ACCOUNT_ID = "77777777-7777-4777-8777-777777777777";
const DEFAULT_ROOM_ID = "!orgdefault:home-a.test";
const OTHER_ROOM_ID = "!privateother:home-a.test";
const MEMBER_MATRIX_USER_ID = "@pmemberabcdefghijk234:home-a.test";

const TEST_MATRIX_CONFIG = {
  serverName: "home-a.test",
  homeserverUrl: "http://127.0.0.1:8008",
  homeserverPublicUrl: "https://matrix.home-a.test",
  registrationSharedSecret: "s".repeat(32),
  adminAccessToken: "admin-secret-token",
  loginSigningKey: {} as MatrixIdentityConfig["loginSigningKey"],
  loginIssuer: "test-issuer",
  identityReset: "off",
  reauthEncryptionSecret: null,
  requestTimeoutMs: 5000,
  credentialChangeCooldownHours: 24,
} satisfies MatrixIdentityConfig;

function makeFakeDb(initial: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = {
    organizations: [{ id: ORG_ID, name: "Acme LLP", created_by: ADMIN_ID }],
    org_members: [
      { id: "m-admin", org_id: ORG_ID, user_id: ADMIN_ID, role: "admin" },
      { id: "m-member", org_id: ORG_ID, user_id: MEMBER_ID, role: "member" },
      { id: "m-other", org_id: ORG_ID, user_id: OTHER_MEMBER_ID, role: "member" },
    ],
    user_profiles: [
      { user_id: ADMIN_ID, email: "admin@firm.example", display_name: "Ada" },
      { user_id: MEMBER_ID, email: "member@firm.example", display_name: "Mel" },
      { user_id: OTHER_MEMBER_ID, email: "other@firm.example", display_name: "Ott" },
    ],
    org_chat_settings: [{ org_id: ORG_ID, default_room_id: DEFAULT_ROOM_ID }],
    agent_principals: [
      {
        id: PRINCIPAL_ID,
        matrix_account_id: AGENT_ACCOUNT_ID,
        owner_user_id: MEMBER_ID,
        runtime: "private-agent",
        device_id: "DEV1",
        state: "active",
        created_at: "2026-12-13T00:00:00.000Z",
        revoked_at: null,
        revoked_reason: null,
      },
    ],
    agent_thread_grants: [
      {
        id: "88888888-8888-4888-8888-888888888881",
        principal_id: PRINCIPAL_ID,
        owner_user_id: MEMBER_ID,
        room_id: DEFAULT_ROOM_ID,
        label: "Org Room",
        kinds: ["document"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "active",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: "2026-12-13T00:01:00.000Z",
        revoked_at: null,
      },
      {
        id: "88888888-8888-4888-8888-888888888882",
        principal_id: PRINCIPAL_ID,
        owner_user_id: MEMBER_ID,
        room_id: OTHER_ROOM_ID,
        label: "Other Room",
        kinds: ["external"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "pending",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: null,
        revoked_at: null,
      },
      {
        // Belongs to another member in the same default room — must NEVER be revoked!
        id: "88888888-8888-4888-8888-888888888883",
        principal_id: "99999999-9999-4999-8999-999999999999",
        owner_user_id: OTHER_MEMBER_ID,
        room_id: DEFAULT_ROOM_ID,
        label: "Colleague Room Grant",
        kinds: ["document"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-01-01T00:00:00.000Z",
        state: "active",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: "2026-12-13T00:01:00.000Z",
        revoked_at: null,
      },
    ],
    agent_delivery_credentials: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        principal_id: PRINCIPAL_ID,
        secret_sha256: "hash",
        label: "cred",
        created_at: "2026-12-13T00:00:00.000Z",
        last_used_at: null,
        revoked_at: null,
      },
    ],
    matrix_accounts: [
      {
        id: PERSON_ACCOUNT_ID,
        kind: "person",
        owner_user_id: MEMBER_ID,
        server_name: "home-a.test",
        localpart: "pmemberabcdefghijk234",
        state: "active",
      },
      {
        id: AGENT_ACCOUNT_ID,
        kind: "agent",
        owner_user_id: MEMBER_ID,
        server_name: "home-a.test",
        localpart: "aagentabcdefghijk2345",
        state: "active",
      },
    ],
    audit_events: [],
    ...Object.fromEntries(
      Object.entries(initial).map(([k, v]) => [k, v.map((r) => ({ ...r }))]),
    ),
  };

  function query(table: string) {
    const filters: Array<
      | { type: "eq"; col: string; val: unknown }
      | { type: "neq"; col: string; val: unknown }
      | { type: "in"; col: string; vals: unknown[] }
      | { type: "is"; col: string; val: unknown }
    > = [];
    let op: "select" | "insert" | "update" | "delete" = "select";
    let payload: Row | Row[] | null = null;

    const ensure = () => (tables[table] ??= []);
    const matches = (rows: Row[]) =>
      rows.filter((row) =>
        filters.every((f) => {
          if (f.type === "eq") return row[f.col] === f.val;
          if (f.type === "neq") return row[f.col] !== f.val;
          if (f.type === "is") return row[f.col] === f.val;
          return f.vals.includes(row[f.col]);
        }),
      );

    function resolveMany(): Promise<{ data: Row[]; error: null }> {
      const arr = ensure();
      if (op === "insert") {
        const rows = Array.isArray(payload) ? payload : [payload as Row];
        const inserted = rows.map((r) => ({ id: "audit-1", ...r }));
        arr.push(...inserted);
        return Promise.resolve({ data: inserted, error: null });
      }
      const matched = matches(arr);
      if (op === "update") {
        for (const r of matched) Object.assign(r, payload as Row);
        return Promise.resolve({ data: matched, error: null });
      }
      if (op === "delete") {
        tables[table] = arr.filter((r) => !matched.includes(r));
        return Promise.resolve({ data: matched, error: null });
      }
      return Promise.resolve({ data: matched, error: null });
    }

    const builder: Record<string, unknown> = {
      select: () => builder,
      order: () => builder,
      limit: () => builder,
      eq: (col: string, val: unknown) => {
        filters.push({ type: "eq", col, val });
        return builder;
      },
      neq: (col: string, val: unknown) => {
        filters.push({ type: "neq", col, val });
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push({ type: "in", col, vals });
        return builder;
      },
      is: (col: string, val: unknown) => {
        filters.push({ type: "is", col, val });
        return builder;
      },
      insert: (p: Row | Row[]) => {
        op = "insert";
        payload = p;
        return builder;
      },
      update: (p: Row) => {
        op = "update";
        payload = p;
        return builder;
      },
      delete: () => {
        op = "delete";
        return builder;
      },
      single: async () => {
        const res = await resolveMany();
        return { data: res.data[0] ?? null, error: null };
      },
      maybeSingle: async () => {
        const res = await resolveMany();
        return { data: res.data[0] ?? null, error: null };
      },
      then: (
        resolve: (v: { data: Row[]; error: null }) => unknown,
        reject?: (e: unknown) => unknown,
      ) => resolveMany().then(resolve, reject),
    };
    return builder;
  }

  return {
    from: (table: string) => query(table),
    _tables: tables,
  } as unknown as Db & { _tables: Record<string, Row[]> };
}

describe("orgs.offboarding", () => {
  it("revokes org membership, all target agent grants, agent principals, and default room membership when moderator kick hook succeeds", async () => {
    const db = makeFakeDb();
    const audits: AuditEventInput[] = [];
    const listRoomMembers = vi.fn(async () => ok([MEMBER_MATRIX_USER_ID]));
    const removeUserFromRoom = vi.fn(async () => ({ ok: true as const }));
    const deactivateAgentPrincipalsForOwner = vi.fn(async () => ({
      ok: true as const,
      data: {
        deactivatedPrincipals: 0,
        revokedGrants: 0,
        revokedCredentials: 0,
        closedAccounts: 1,
      },
    }));

    const res = await offboardOrgMember(
      db,
      {
        actorUserId: ADMIN_ID,
        actorEmail: "admin@firm.example",
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        matrixConfig: TEST_MATRIX_CONFIG,
        deactivateAgentPrincipalsForOwner,
        listRoomMembers,
        removeUserFromRoom,
        audit: async (e) => {
          audits.push(e);
        },
      },
    );

    expect(res).toEqual({
      ok: true,
      summary: {
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
        membershipRemoved: true,
        revokedGrants: 2,
        grantsRevocationStatus: "revoked",
        deactivatedPrincipals: 1,
        closedAgentAccounts: 1,
        agentDeactivationStatus: "deactivated",
        defaultRoomId: DEFAULT_ROOM_ID,
        roomRemovalStatus: "removed",
      },
    });

    // Org membership is removed for MEMBER_ID only.
    expect(db._tables.org_members.map((m) => m.user_id)).toEqual([ADMIN_ID, OTHER_MEMBER_ID]);

    // Target's grants are revoked with reason 'offboarding'; colleague's grant in the same default room stays active.
    expect(db._tables.agent_thread_grants[0]).toMatchObject({
      state: "revoked",
      revoke_reason: "offboarding",
    });
    expect(db._tables.agent_thread_grants[1]).toMatchObject({
      state: "revoked",
      revoke_reason: "offboarding",
    });
    expect(db._tables.agent_thread_grants[2]).toMatchObject({
      owner_user_id: OTHER_MEMBER_ID,
      state: "active",
      revoke_reason: null,
    });

    // Target's agent principal and credentials are revoked.
    expect(db._tables.agent_principals[0]).toMatchObject({
      state: "revoked",
      revoked_reason: "offboarding",
    });
    expect(db._tables.agent_delivery_credentials[0]?.revoked_at).toBeTruthy();

    // Principal deactivation and default room membership/kick hooks received exact parameters.
    expect(deactivateAgentPrincipalsForOwner).toHaveBeenCalledWith(db, {
      ownerUserId: MEMBER_ID,
      reason: "offboarding",
    });
    expect(listRoomMembers).toHaveBeenCalledWith(DEFAULT_ROOM_ID);
    expect(removeUserFromRoom).toHaveBeenCalledWith({
      roomId: DEFAULT_ROOM_ID,
      matrixUserId: MEMBER_MATRIX_USER_ID,
      reason: "offboarding",
    });

    // Single-act offboarding audit recorded cleanly without sensitive/error leaks.
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      userId: ADMIN_ID,
      action: "org.member.offboarded",
      surface: "orgs",
      detail: {
        org_id: ORG_ID,
        target_user_id: MEMBER_ID,
        revoked_grants: 2,
        grants_revocation_status: "revoked",
        deactivated_principals: 1,
        closed_agent_accounts: 1,
        agent_deactivation_status: "deactivated",
        default_room_id: DEFAULT_ROOM_ID,
        room_removal_status: "removed",
      },
    });
  });

  it("checks Synapse admin room members via matrix-identity and reports requires_room_moderator_kick when target is joined and no moderator hook is supplied", async () => {
    const db = makeFakeDb();
    const audits: AuditEventInput[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({ members: [MEMBER_MATRIX_USER_ID, "@other:home-a.test"], total: 2 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const deactivateAgentPrincipalsForOwner = vi.fn(async () => ({
      ok: true as const,
      data: {
        deactivatedPrincipals: 0,
        revokedGrants: 0,
        revokedCredentials: 0,
        closedAccounts: 1,
      },
    }));

    try {
      const res = await offboardOrgMember(
        db,
        {
          actorUserId: ADMIN_ID,
          orgId: ORG_ID,
          targetUserId: MEMBER_ID,
        },
        {
          matrixConfig: TEST_MATRIX_CONFIG,
          deactivateAgentPrincipalsForOwner,
          audit: async (e) => {
            audits.push(e);
          },
        },
      );

      expect(res).toMatchObject({
        ok: true,
        summary: {
          defaultRoomId: DEFAULT_ROOM_ID,
          roomRemovalStatus: "requires_room_moderator_kick",
        },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0]?.detail).toMatchObject({
        default_room_id: DEFAULT_ROOM_ID,
        room_removal_status: "requires_room_moderator_kick",
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0]!;
      expect(url).toBe(
        `http://127.0.0.1:8008/_synapse/admin/v1/rooms/${encodeURIComponent(DEFAULT_ROOM_ID)}/members`,
      );
      expect(init?.method).toBe("GET");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("reports skipped_not_member when target is not in default_room_id and skips removeUserFromRoom", async () => {
    const db = makeFakeDb();
    const removeUserFromRoom = vi.fn();

    const res = await offboardOrgMember(
      db,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        matrixConfig: TEST_MATRIX_CONFIG,
        deactivateAgentPrincipalsForOwner: async () =>
          ok({
            deactivatedPrincipals: 0,
            revokedGrants: 0,
            revokedCredentials: 0,
            closedAccounts: 1,
          }),
        listRoomMembers: async () => ok(["@someoneelseabcdefgh:home-a.test"]),
        removeUserFromRoom,
      },
    );

    expect(res).toMatchObject({
      ok: true,
      summary: {
        defaultRoomId: DEFAULT_ROOM_ID,
        roomRemovalStatus: "skipped_not_member",
      },
    });
    expect(removeUserFromRoom).not.toHaveBeenCalled();
  });

  it("reports failed when target is in default_room_id and removeUserFromRoom fails, or when room membership lookup fails", async () => {
    const dbKickFail = makeFakeDb();
    const kickFailRes = await offboardOrgMember(
      dbKickFail,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        matrixConfig: TEST_MATRIX_CONFIG,
        deactivateAgentPrincipalsForOwner: async () =>
          ok({
            deactivatedPrincipals: 0,
            revokedGrants: 0,
            revokedCredentials: 0,
            closedAccounts: 1,
          }),
        listRoomMembers: async () => ok([MEMBER_MATRIX_USER_ID]),
        removeUserFromRoom: async () => ({ ok: false }),
      },
    );
    expect(kickFailRes).toMatchObject({
      ok: true,
      summary: {
        defaultRoomId: DEFAULT_ROOM_ID,
        roomRemovalStatus: "failed",
      },
    });

    const dbLookup404 = makeFakeDb();
    const lookup404Res = await offboardOrgMember(
      dbLookup404,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        matrixConfig: TEST_MATRIX_CONFIG,
        deactivateAgentPrincipalsForOwner: async () =>
          ok({
            deactivatedPrincipals: 0,
            revokedGrants: 0,
            revokedCredentials: 0,
            closedAccounts: 0,
          }),
        listRoomMembers: async () => failure("not_found", "Chat room not found.", "chat_room_not_found"),
      },
    );
    expect(lookup404Res).toMatchObject({
      ok: true,
      summary: {
        defaultRoomId: DEFAULT_ROOM_ID,
        roomRemovalStatus: "failed",
      },
    });

    const dbLookup5xx = makeFakeDb();
    const lookup5xxRes = await offboardOrgMember(
      dbLookup5xx,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        matrixConfig: TEST_MATRIX_CONFIG,
        deactivateAgentPrincipalsForOwner: async () =>
          ok({
            deactivatedPrincipals: 0,
            revokedGrants: 0,
            revokedCredentials: 0,
            closedAccounts: 0,
          }),
        listRoomMembers: async () => internalFailure(new Error("homeserver 503")),
      },
    );
    expect(lookup5xxRes).toMatchObject({
      ok: true,
      summary: {
        defaultRoomId: DEFAULT_ROOM_ID,
        roomRemovalStatus: "failed",
      },
    });
  });

  it("returns none_to_deactivate when bridge is enabled and 0 principals/accounts were deactivated, vs deactivated when >= 1 was deactivated", async () => {
    const dbEmpty = makeFakeDb({
      agent_principals: [],
      agent_thread_grants: [],
      agent_delivery_credentials: [],
      org_chat_settings: [],
    });

    const noneRes = await offboardOrgMember(
      dbEmpty,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        matrixConfig: TEST_MATRIX_CONFIG,
        deactivateAgentPrincipalsForOwner: async () =>
          ok({
            deactivatedPrincipals: 0,
            revokedGrants: 0,
            revokedCredentials: 0,
            closedAccounts: 0,
          }),
      },
    );
    expect(noneRes).toMatchObject({
      ok: true,
      summary: {
        deactivatedPrincipals: 0,
        closedAgentAccounts: 0,
        agentDeactivationStatus: "none_to_deactivate",
      },
    });

    const dbOne = makeFakeDb({
      agent_principals: [],
      agent_thread_grants: [],
      agent_delivery_credentials: [],
      org_chat_settings: [],
    });
    const deactivatedRes = await offboardOrgMember(
      dbOne,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        matrixConfig: TEST_MATRIX_CONFIG,
        deactivateAgentPrincipalsForOwner: async () =>
          ok({
            deactivatedPrincipals: 1,
            revokedGrants: 0,
            revokedCredentials: 0,
            closedAccounts: 0,
          }),
      },
    );
    expect(deactivatedRes).toMatchObject({
      ok: true,
      summary: {
        deactivatedPrincipals: 1,
        closedAgentAccounts: 0,
        agentDeactivationStatus: "deactivated",
      },
    });
  });

  it("refuses non-admin and last-admin removals from removeMember and runs ZERO revocation hooks", async () => {
    const db = makeFakeDb();
    const revokeGrantsForOwner = vi.fn();
    const deactivateAgentPrincipalsForOwner = vi.fn();
    const listRoomMembers = vi.fn();
    const removeUserFromRoom = vi.fn();

    const nonAdmin = await offboardOrgMember(
      db,
      {
        actorUserId: MEMBER_ID,
        orgId: ORG_ID,
        targetUserId: OTHER_MEMBER_ID,
      },
      {
        revokeGrantsForOwner,
        deactivateAgentPrincipalsForOwner,
        listRoomMembers,
        removeUserFromRoom,
      },
    );
    expect(nonAdmin).toEqual({ ok: false, kind: "forbidden" });

    const lastAdmin = await offboardOrgMember(
      db,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: ADMIN_ID,
      },
      {
        revokeGrantsForOwner,
        deactivateAgentPrincipalsForOwner,
        listRoomMembers,
        removeUserFromRoom,
      },
    );
    expect(lastAdmin).toEqual({ ok: false, kind: "last_admin" });

    expect(revokeGrantsForOwner).not.toHaveBeenCalled();
    expect(deactivateAgentPrincipalsForOwner).not.toHaveBeenCalled();
    expect(listRoomMembers).not.toHaveBeenCalled();
    expect(removeUserFromRoom).not.toHaveBeenCalled();
    expect(db._tables.org_members).toHaveLength(3);
    expect(db._tables.agent_thread_grants.every((g) => g.state !== "revoked")).toBe(true);
  });

  it("handles bridge/chat flags off cleanly (DB grants & principals revoked, room skipped_unconfigured)", async () => {
    const db = makeFakeDb();

    const res = await offboardOrgMember(
      db,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        readyMatrixConfig: () => null,
      },
    );

    expect(res).toEqual({
      ok: true,
      summary: {
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
        membershipRemoved: true,
        revokedGrants: 2,
        grantsRevocationStatus: "revoked",
        deactivatedPrincipals: 1,
        closedAgentAccounts: 0,
        agentDeactivationStatus: "deactivated",
        defaultRoomId: DEFAULT_ROOM_ID,
        roomRemovalStatus: "skipped_unconfigured",
      },
    });
  });

  it("reports skipped_unconfigured for agent deactivation when bridge is off and member had no principals", async () => {
    const db = makeFakeDb({
      agent_principals: [],
      agent_thread_grants: [],
      agent_delivery_credentials: [],
      org_chat_settings: [],
    });

    const res = await offboardOrgMember(
      db,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        readyMatrixConfig: () => null,
      },
    );

    expect(res).toEqual({
      ok: true,
      summary: {
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
        membershipRemoved: true,
        revokedGrants: 0,
        grantsRevocationStatus: "revoked",
        deactivatedPrincipals: 0,
        closedAgentAccounts: 0,
        agentDeactivationStatus: "skipped_unconfigured",
        defaultRoomId: null,
        roomRemovalStatus: "skipped_unconfigured",
      },
    });
  });

  it("reports skipped_no_account when default room & bridge are active but target has no Matrix account", async () => {
    const db = makeFakeDb({
      matrix_accounts: [],
    });
    const listRoomMembers = vi.fn();
    const removeUserFromRoom = vi.fn();

    const res = await offboardOrgMember(
      db,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        matrixConfig: TEST_MATRIX_CONFIG,
        listRoomMembers,
        removeUserFromRoom,
      },
    );

    expect(res).toMatchObject({
      ok: true,
      summary: {
        defaultRoomId: DEFAULT_ROOM_ID,
        roomRemovalStatus: "skipped_no_account",
      },
    });
    expect(listRoomMembers).not.toHaveBeenCalled();
    expect(removeUserFromRoom).not.toHaveBeenCalled();
  });

  it("isolates hook exceptions without leaking internal messages and completes remaining steps", async () => {
    const db = makeFakeDb();
    const audits: AuditEventInput[] = [];

    const res = await offboardOrgMember(
      db,
      {
        actorUserId: ADMIN_ID,
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
      },
      {
        matrixConfig: TEST_MATRIX_CONFIG,
        revokeGrantsForOwner: async () => {
          throw new Error("SECRET_DB_INTERNAL_STACK");
        },
        deactivateAgentPrincipalsForOwner: async () => {
          throw new Error("SECRET_HOMESERVER_TOKEN");
        },
        listRoomMembers: async () => ok([MEMBER_MATRIX_USER_ID]),
        removeUserFromRoom: async () => {
          throw new Error("SECRET_ROOM_FAILURE");
        },
        audit: async (e) => {
          audits.push(e);
        },
      },
    );

    expect(res).toEqual({
      ok: true,
      summary: {
        orgId: ORG_ID,
        targetUserId: MEMBER_ID,
        membershipRemoved: true,
        revokedGrants: 0,
        grantsRevocationStatus: "failed",
        deactivatedPrincipals: 0,
        closedAgentAccounts: 0,
        agentDeactivationStatus: "failed",
        defaultRoomId: DEFAULT_ROOM_ID,
        roomRemovalStatus: "failed",
      },
    });
    const serialized = JSON.stringify({ res, audits });
    expect(serialized).not.toContain("SECRET_DB_INTERNAL_STACK");
    expect(serialized).not.toContain("SECRET_HOMESERVER_TOKEN");
    expect(serialized).not.toContain("SECRET_ROOM_FAILURE");
  });

  it("has zero direct homeserver fetch() calls anywhere in backend/src/modules/orgs/", () => {
    const orgsDir = resolve(__dirname, "..");
    const prodFiles = readdirSync(orgsDir).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
    );
    for (const file of prodFiles) {
      const content = readFileSync(join(orgsDir, file), "utf8");
      expect(content, `${file} must not call fetch()`).not.toMatch(/\bfetch\s*\(/);
      expect(content, `${file} must not reference /_matrix/`).not.toContain("/_matrix/");
      expect(content, `${file} must not reference /_synapse/`).not.toContain("/_synapse/");
    }
  });
});

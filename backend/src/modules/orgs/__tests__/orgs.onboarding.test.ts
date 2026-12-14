import { describe, expect, it } from "vitest";
import type { AuditEventInput } from "../../../lib/audit";
import type { Db } from "../../../lib/db";
import {
  buildOrgInviteOnboardingLink,
  getOrgChatOnboarding,
  getOrgInviteAcceptOnboarding,
  setOrgDefaultChatRoom,
} from "../orgs.service";

type Row = Record<string, unknown>;

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const ADMIN_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_ID = "33333333-3333-4333-8333-333333333333";
const STRANGER_ID = "44444444-4444-4444-8444-444444444444";

function makeFakeDb(
  initial: Record<string, Row[]> = {},
  options: { failTable?: string } = {},
) {
  const tables: Record<string, Row[]> = {
    organizations: [{ id: ORG_ID, name: "Acme LLP", created_by: ADMIN_ID }],
    org_members: [
      { id: "m1", org_id: ORG_ID, user_id: ADMIN_ID, role: "admin" },
      { id: "m2", org_id: ORG_ID, user_id: MEMBER_ID, role: "member" },
    ],
    org_chat_settings: [],
    audit_events: [],
    ...Object.fromEntries(
      Object.entries(initial).map(([k, v]) => [k, v.map((r) => ({ ...r }))]),
    ),
  };

  function query(table: string) {
    const filters: Array<
      | { type: "eq"; col: string; val: unknown }
      | { type: "in"; col: string; vals: unknown[] }
    > = [];
    let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let payload: Row | Row[] | null = null;
    let conflictCols: string[] = [];

    const ensure = () => (tables[table] ??= []);
    const matches = (rows: Row[]) =>
      rows.filter((row) =>
        filters.every((f) =>
          f.type === "eq" ? row[f.col] === f.val : f.vals.includes(row[f.col]),
        ),
      );

    function resolveMany(): Promise<{ data: Row[] | null; error: { message: string } | null }> {
      if (options.failTable === table) {
        return Promise.resolve({ data: null, error: { message: "simulated db error" } });
      }
      const arr = ensure();
      if (op === "insert" || op === "upsert") {
        const rows = Array.isArray(payload) ? payload : [payload as Row];
        const out: Row[] = [];
        for (const r of rows) {
          const existing =
            op === "upsert" && conflictCols.length > 0
              ? arr.find((e) => conflictCols.every((c) => e[c] === r[c]))
              : undefined;
          if (existing) {
            Object.assign(existing, r);
            out.push(existing);
          } else {
            const created = { created_at: "2026-12-13T00:00:00.000Z", ...r };
            arr.push(created);
            out.push(created);
          }
        }
        return Promise.resolve({ data: out, error: null });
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
      eq: (col: string, val: unknown) => {
        filters.push({ type: "eq", col, val });
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push({ type: "in", col, vals });
        return builder;
      },
      insert: (p: Row | Row[]) => {
        op = "insert";
        payload = p;
        return builder;
      },
      upsert: (p: Row | Row[], opts?: { onConflict?: string }) => {
        op = "upsert";
        payload = p;
        conflictCols = (opts?.onConflict ?? "")
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean);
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
        return { data: res.data?.[0] ?? null, error: res.error };
      },
      maybeSingle: async () => {
        const res = await resolveMany();
        return { data: res.data?.[0] ?? null, error: res.error };
      },
      then: (
        resolve: (v: { data: Row[] | null; error: { message: string } | null }) => unknown,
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

describe("orgs.onboarding", () => {
  it("allows any active org member to read onboarding state with strict no-org-agent posture", async () => {
    const db = makeFakeDb({
      org_chat_settings: [
        {
          org_id: ORG_ID,
          default_room_id: "!orgroom:home.test",
          updated_by: ADMIN_ID,
        },
      ],
    });

    const memberRes = await getOrgChatOnboarding(db, {
      userId: MEMBER_ID,
      orgId: ORG_ID,
    });
    expect(memberRes).toEqual({
      ok: true,
      data: {
        orgId: ORG_ID,
        defaultRoomId: "!orgroom:home.test",
        hasOrgAgent: false,
        inviteAcceptRequired: true,
        privateAgentThreadReady: true,
      },
    });
  });

  it("returns defaultRoomId: null when no org_chat_settings row exists yet", async () => {
    const db = makeFakeDb();
    const res = await getOrgChatOnboarding(db, {
      userId: ADMIN_ID,
      orgId: ORG_ID,
    });
    expect(res).toEqual({
      ok: true,
      data: {
        orgId: ORG_ID,
        defaultRoomId: null,
        hasOrgAgent: false,
        inviteAcceptRequired: true,
        privateAgentThreadReady: true,
      },
    });
  });

  it("hides onboarding state from non-members (404 not_found)", async () => {
    const db = makeFakeDb({
      org_chat_settings: [{ org_id: ORG_ID, default_room_id: "!orgroom:home.test" }],
    });
    const res = await getOrgChatOnboarding(db, {
      userId: STRANGER_ID,
      orgId: ORG_ID,
    });
    expect(res).toMatchObject({ ok: false, kind: "not_found" });
  });

  it("allows an org admin to set, update, and clear (null) the default room with audit logging", async () => {
    const db = makeFakeDb();
    const audits: AuditEventInput[] = [];
    const now = new Date("2026-12-13T18:00:00.000Z");

    const setRes = await setOrgDefaultChatRoom(
      db,
      {
        userId: ADMIN_ID,
        userEmail: "admin@firm.example",
        orgId: ORG_ID,
        roomId: "!team1:home-a.test",
      },
      {
        now: () => now,
        audit: async (e) => {
          audits.push(e);
        },
      },
    );
    expect(setRes).toEqual({
      ok: true,
      data: {
        orgId: ORG_ID,
        defaultRoomId: "!team1:home-a.test",
        hasOrgAgent: false,
        inviteAcceptRequired: true,
        privateAgentThreadReady: true,
      },
    });
    expect(db._tables.org_chat_settings).toHaveLength(1);
    expect(db._tables.org_chat_settings[0]).toMatchObject({
      org_id: ORG_ID,
      default_room_id: "!team1:home-a.test",
      updated_by: ADMIN_ID,
      updated_at: now.toISOString(),
    });
    expect("org_agent_id" in db._tables.org_chat_settings[0]!).toBe(false);

    const clearRes = await setOrgDefaultChatRoom(
      db,
      {
        userId: ADMIN_ID,
        userEmail: "admin@firm.example",
        orgId: ORG_ID,
        roomId: null,
      },
      {
        now: () => now,
        audit: async (e) => {
          audits.push(e);
        },
      },
    );
    expect(clearRes).toEqual({
      ok: true,
      data: {
        orgId: ORG_ID,
        defaultRoomId: null,
        hasOrgAgent: false,
        inviteAcceptRequired: true,
        privateAgentThreadReady: true,
      },
    });
    expect(db._tables.org_chat_settings).toHaveLength(1);
    expect(db._tables.org_chat_settings[0]?.default_room_id).toBeNull();

    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      action: "org.chat_room.updated",
      surface: "orgs",
      detail: {
        org_id: ORG_ID,
        default_room_id: "!team1:home-a.test",
        has_org_agent: false,
      },
    });
    expect(audits[1]).toMatchObject({
      action: "org.chat_room.cleared",
      surface: "orgs",
      detail: {
        org_id: ORG_ID,
        default_room_id: null,
        has_org_agent: false,
      },
    });
  });

  it("refuses non-admin members (403 forbidden) and strangers (404 not_found)", async () => {
    const db = makeFakeDb();

    const memberAttempt = await setOrgDefaultChatRoom(db, {
      userId: MEMBER_ID,
      orgId: ORG_ID,
      roomId: "!team1:home-a.test",
    });
    expect(memberAttempt).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "org_admin_required",
    });

    const strangerAttempt = await setOrgDefaultChatRoom(db, {
      userId: STRANGER_ID,
      orgId: ORG_ID,
      roomId: "!team1:home-a.test",
    });
    expect(strangerAttempt).toMatchObject({ ok: false, kind: "not_found" });
    expect(db._tables.org_chat_settings).toEqual([]);
  });

  it("refuses invalid Matrix room IDs without writing", async () => {
    const db = makeFakeDb();
    const invalidIds: unknown[] = [
      "",
      "   ",
      "#alias:home-a.test",
      "room1:home-a.test",
      "!room-without-domain",
      "!:home-a.test",
      "!bad space:home-a.test",
      "@person:home-a.test",
      123,
      undefined,
      `!${"a".repeat(250)}:home-a.test`,
    ];

    for (const bad of invalidIds) {
      const res = await setOrgDefaultChatRoom(db, {
        userId: ADMIN_ID,
        orgId: ORG_ID,
        roomId: bad,
      });
      expect(res, `roomId=${String(bad)}`).toMatchObject({
        ok: false,
        kind: "validation",
        code: "invalid_room_id",
      });
    }
    expect(db._tables.org_chat_settings).toEqual([]);
  });

  it("builds explicit invite-acceptance links on the app origin and rejects malformed inputs", () => {
    expect(
      buildOrgInviteOnboardingLink("https://chat.firm.example/some/path?x=1#frag", "inv-123_abc"),
    ).toBe("https://chat.firm.example/invitations/inv-123_abc");

    expect(
      buildOrgInviteOnboardingLink("http://localhost:3000/", "55555555-5555-4555-8555-555555555555"),
    ).toBe("http://localhost:3000/invitations/55555555-5555-4555-8555-555555555555");

    expect(() => buildOrgInviteOnboardingLink("javascript:alert(1)", "inv-1")).toThrow();
    expect(() => buildOrgInviteOnboardingLink("https://user:pass@firm.example", "inv-1")).toThrow();
    expect(() => buildOrgInviteOnboardingLink("https://firm.example", "../other")).toThrow();
    expect(() => buildOrgInviteOnboardingLink("https://firm.example", "")).toThrow();
  });

  it("getOrgInviteAcceptOnboarding returns defaultRoomId when set and falls back cleanly on db errors", async () => {
    const dbWithRoom = makeFakeDb({
      org_chat_settings: [{ org_id: ORG_ID, default_room_id: "!welcome:home.test" }],
    });
    await expect(
      getOrgInviteAcceptOnboarding(dbWithRoom, { userId: MEMBER_ID, orgId: ORG_ID }),
    ).resolves.toEqual({
      defaultRoomId: "!welcome:home.test",
      hasOrgAgent: false,
      privateAgentThreadReady: true,
    });

    const failingDb = makeFakeDb({}, { failTable: "org_chat_settings" });
    await expect(
      getOrgInviteAcceptOnboarding(failingDb, { userId: MEMBER_ID, orgId: ORG_ID }),
    ).resolves.toEqual({
      defaultRoomId: null,
      hasOrgAgent: false,
      privateAgentThreadReady: true,
    });
  });
});

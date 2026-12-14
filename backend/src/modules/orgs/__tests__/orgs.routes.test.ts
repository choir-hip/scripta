import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

type Row = Record<string, unknown>;

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const ADMIN_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_ID = "33333333-3333-4333-8333-333333333333";
const INVITEE_ID = "44444444-4444-4444-8444-444444444444";
const STRANGER_ID = "55555555-5555-4555-8555-555555555555";
const PRINCIPAL_ID = "66666666-6666-4666-8666-666666666666";
const GRANT_ID = "77777777-7777-4777-8777-777777777777";
const INVITE_ID = "88888888-8888-4888-8888-888888888888";

let tables: Record<string, Row[]>;
let currentUser = { id: ADMIN_ID, email: "admin@firm.example" };
let writeErrors: Record<string, { message: string; code?: string }>;

function resetState() {
  writeErrors = {};
  currentUser = { id: ADMIN_ID, email: "admin@firm.example" };
  tables = {
    organizations: [{ id: ORG_ID, name: "Acme LLP", created_by: ADMIN_ID }],
    org_members: [
      { id: "m1", org_id: ORG_ID, user_id: ADMIN_ID, role: "admin" },
      { id: "m2", org_id: ORG_ID, user_id: MEMBER_ID, role: "member" },
    ],
    org_invitations: [
      {
        id: INVITE_ID,
        org_id: ORG_ID,
        email: "invitee@firm.example",
        role: "member",
        invited_by: ADMIN_ID,
        status: "pending",
        expires_at: "2027-01-01T00:00:00.000Z",
        created_at: "2026-12-13T00:00:00.000Z",
        accepted_at: null,
        declined_at: null,
        cancelled_at: null,
      },
    ],
    org_chat_settings: [],
    user_profiles: [
      { user_id: ADMIN_ID, email: "admin@firm.example", display_name: "Ada" },
      { user_id: MEMBER_ID, email: "member@firm.example", display_name: "Mel" },
      { user_id: INVITEE_ID, email: "invitee@firm.example", display_name: "Ira" },
    ],
    agent_principals: [
      {
        id: PRINCIPAL_ID,
        matrix_account_id: "99999999-9999-4999-8999-999999999999",
        owner_user_id: MEMBER_ID,
        runtime: "private-agent",
        device_id: null,
        state: "active",
        created_at: "2026-12-13T00:00:00.000Z",
        revoked_at: null,
        revoked_reason: null,
      },
    ],
    agent_thread_grants: [
      {
        id: GRANT_ID,
        principal_id: PRINCIPAL_ID,
        owner_user_id: MEMBER_ID,
        room_id: "!default:home.test",
        label: "Default Room",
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
    agent_delivery_credentials: [],
    matrix_accounts: [],
    audit_events: [],
  };
}
resetState();

function query(table: string) {
  const filters: Array<
    | { type: "eq"; col: string; val: unknown }
    | { type: "neq"; col: string; val: unknown }
    | { type: "in"; col: string; vals: unknown[] }
    | { type: "is"; col: string; val: unknown }
  > = [];
  let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  let payload: Row | Row[] | null = null;
  let conflictCols: string[] = [];

  const ensure = () => (tables[table] ??= []);
  const matches = (rows: Row[]) =>
    rows.filter((r) =>
      filters.every((f) => {
        if (f.type === "eq") return r[f.col] === f.val;
        if (f.type === "neq") return r[f.col] !== f.val;
        if (f.type === "is") return r[f.col] === f.val;
        return f.vals.includes(r[f.col]);
      }),
    );

  function resolveMany(): Promise<{
    data: Row[] | null;
    error: { message: string; code?: string } | null;
  }> {
    const arr = ensure();
    if (op !== "select" && writeErrors[table]) {
      return Promise.resolve({ data: null, error: writeErrors[table] });
    }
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
      const { data, error } = await resolveMany();
      return { data: data?.[0] ?? null, error };
    },
    maybeSingle: async () => {
      const { data, error } = await resolveMany();
      return { data: data?.[0] ?? null, error };
    },
    then: (
      resolve: (v: {
        data: Row[] | null;
        error: { message: string; code?: string } | null;
      }) => unknown,
      reject?: (e: unknown) => unknown,
    ) => resolveMany().then(resolve, reject),
  };
  return builder;
}

vi.mock("../../../lib/db", () => ({
  createDb: vi.fn(() => ({
    from: (t: string) => query(t),
  })),
}));

vi.mock("../../../middleware/auth", () => ({
  requireAuth: (
    _req: unknown,
    res: { locals: Record<string, unknown> },
    next: () => void,
  ) => {
    res.locals.userId = currentUser.id;
    res.locals.userEmail = currentUser.email;
    next();
  },
  requireMfaIfEnrolled: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { orgsRouter } from "../orgs.routes";
import { userRouter } from "../../user/user.routes";

const testApp = express();
testApp.use(express.json());
testApp.use("/orgs", orgsRouter);
testApp.use("/user", userRouter);

const as = (id: string, email: string) => {
  currentUser = { id, email };
};

beforeEach(() => {
  vi.clearAllMocks();
  resetState();
});

describe("orgs chat-onboarding and offboarding routes", () => {
  it("GET and PUT /orgs/:orgId/chat-onboarding enforce org membership, admin role, and room ID validation", async () => {
    // Non-member cannot read
    as(STRANGER_ID, "stranger@elsewhere.example");
    const strangerGet = await request(testApp).get(`/orgs/${ORG_ID}/chat-onboarding`);
    expect(strangerGet.status).toBe(404);

    // Member can read empty state
    as(MEMBER_ID, "member@firm.example");
    const memberGet = await request(testApp).get(`/orgs/${ORG_ID}/chat-onboarding`);
    expect(memberGet.status).toBe(200);
    expect(memberGet.body).toEqual({
      orgId: ORG_ID,
      defaultRoomId: null,
      hasOrgAgent: false,
      inviteAcceptRequired: true,
      privateAgentThreadReady: true,
    });

    // Member cannot set default room
    const memberPut = await request(testApp)
      .put(`/orgs/${ORG_ID}/chat-onboarding`)
      .send({ defaultRoomId: "!team:home.test" });
    expect(memberPut.status).toBe(403);

    // Admin validates invalid room ID and non-object body
    as(ADMIN_ID, "admin@firm.example");
    const badRoom = await request(testApp)
      .put(`/orgs/${ORG_ID}/chat-onboarding`)
      .send({ defaultRoomId: "#alias:home.test" });
    expect(badRoom.status).toBe(400);
    expect(badRoom.body.code).toBe("invalid_room_id");

    const conflicting = await request(testApp)
      .put(`/orgs/${ORG_ID}/chat-onboarding`)
      .send({ defaultRoomId: "!a:home.test", default_room_id: "!b:home.test" });
    expect(conflicting.status).toBe(400);

    // Admin sets default room
    const adminPut = await request(testApp)
      .put(`/orgs/${ORG_ID}/chat-onboarding`)
      .send({ defaultRoomId: "!team:home.test" });
    expect(adminPut.status).toBe(200);
    expect(adminPut.body).toEqual({
      orgId: ORG_ID,
      defaultRoomId: "!team:home.test",
      hasOrgAgent: false,
      inviteAcceptRequired: true,
      privateAgentThreadReady: true,
    });

    // Member now reads configured room
    as(MEMBER_ID, "member@firm.example");
    const memberGet2 = await request(testApp).get(`/orgs/${ORG_ID}/chat-onboarding`);
    expect(memberGet2.status).toBe(200);
    expect(memberGet2.body.defaultRoomId).toBe("!team:home.test");

    // Admin clears default room with null
    as(ADMIN_ID, "admin@firm.example");
    const adminClear = await request(testApp)
      .put(`/orgs/${ORG_ID}/chat-onboarding`)
      .send({ defaultRoomId: null });
    expect(adminClear.status).toBe(200);
    expect(adminClear.body.defaultRoomId).toBeNull();
  });

  it("POST /user/invitations/:id/accept returns configured defaultRoomId with privateAgentThreadReady and hasOrgAgent=false", async () => {
    await request(testApp)
      .put(`/orgs/${ORG_ID}/chat-onboarding`)
      .send({ defaultRoomId: "!welcome:home.test" });

    as(INVITEE_ID, "invitee@firm.example");
    const accepted = await request(testApp).post(`/user/invitations/${INVITE_ID}/accept`);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({
      org_id: ORG_ID,
      role: "member",
      defaultRoomId: "!welcome:home.test",
      hasOrgAgent: false,
      privateAgentThreadReady: true,
    });
  });

  it("DELETE /orgs/:orgId/members/:userId offboards member, revokes grants, and deactivates agent principals", async () => {
    // Non-admin cannot remove another member
    as(MEMBER_ID, "member@firm.example");
    const forbidden = await request(testApp).delete(`/orgs/${ORG_ID}/members/${ADMIN_ID}`);
    expect(forbidden.status).toBe(403);
    expect(tables.agent_thread_grants[0]?.state).toBe("active");
    expect(tables.agent_principals[0]?.state).toBe("active");

    // Admin cannot remove last admin
    as(ADMIN_ID, "admin@firm.example");
    const lastAdmin = await request(testApp).delete(`/orgs/${ORG_ID}/members/${ADMIN_ID}`);
    expect(lastAdmin.status).toBe(409);

    // Admin removes member in one act
    const removed = await request(testApp).delete(`/orgs/${ORG_ID}/members/${MEMBER_ID}`);
    expect(removed.status).toBe(204);
    expect(tables.org_members.map((m) => m.user_id)).toEqual([ADMIN_ID]);
    expect(tables.agent_thread_grants[0]).toMatchObject({
      state: "revoked",
      revoke_reason: "offboarding",
    });
    expect(tables.agent_principals[0]).toMatchObject({
      state: "revoked",
      revoked_reason: "offboarding",
    });
    expect(
      tables.audit_events.some((e) => e.action === "org.member.offboarded"),
    ).toBe(true);
  });
});

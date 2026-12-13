import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Db } from "../../lib/db";
import type {
  SafetyBlockRow,
  SafetyReportRow,
  UserTermsAcceptanceRow,
} from "../../modules/safety/safety.types";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  db: undefined as Db | undefined,
}));

vi.mock("../../lib/db", () => ({
  createDb: () => state.db,
}));

vi.mock("../../middleware/auth", () => ({
  requireAuth: (
    req: { get(name: string): string | undefined },
    res: { locals: Record<string, unknown>; status(code: number): { json(body: unknown): void } },
    next: () => void,
  ) => {
    const user = req.get("x-test-user");
    if (!user) return void res.status(401).json({ detail: "Invalid or expired session" });
    res.locals.userId = user;
    res.locals.userEmail = req.get("x-test-email") ?? `${user}@test.local`;
    next();
  },
  requireMfaIfEnrolled: (
    req: { get(name: string): string | undefined },
    res: { status(code: number): { json(body: unknown): void } },
    next: () => void,
  ) => {
    if (req.get("x-test-mfa") === "required") {
      return void res.status(403).json({
        code: "mfa_verification_required",
        detail: "MFA verification required",
      });
    }
    next();
  },
}));

import { app } from "../../app";

interface Store {
  safety_reports: SafetyReportRow[];
  safety_blocks: SafetyBlockRow[];
  user_terms_acceptances: UserTermsAcceptanceRow[];
  org_members: Array<{ org_id: string; user_id: string; role: string }>;
  audit_events: Row[];
  failTable: string | null;
}

const SECRET_DB_LEAK = "internal: postgres password hunter2";

function makeInMemoryDb(store: Store): Db {
  class Query {
    private op: "select" | "insert" | "upsert" | "update" | "delete" = "select";
    private insertRows: Row[] = [];
    private ignoreDuplicates = false;
    private updatePatch: Row = {};
    private predicates: Array<(r: Row) => boolean> = [];
    private orderBy: { col: string; ascending: boolean } | null = null;
    private limitCount: number | null = null;
    private mode: "many" | "single" | "maybeSingle" = "many";

    constructor(
      private readonly table:
        | "safety_reports"
        | "safety_blocks"
        | "user_terms_acceptances"
        | "org_members"
        | "audit_events",
    ) {}

    select(_cols?: string) {
      return this;
    }

    insert(rows: Row | Row[]) {
      this.op = "insert";
      this.insertRows = Array.isArray(rows) ? rows : [rows];
      return this;
    }

    upsert(rows: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
      this.op = "upsert";
      this.insertRows = Array.isArray(rows) ? rows : [rows];
      this.ignoreDuplicates = Boolean(opts?.ignoreDuplicates);
      return this;
    }

    update(patch: Row) {
      this.op = "update";
      this.updatePatch = patch;
      return this;
    }

    delete() {
      this.op = "delete";
      return this;
    }

    eq(col: string, val: unknown) {
      this.predicates.push((r) => r[col] === val);
      return this;
    }

    order(col: string, opts?: { ascending?: boolean }) {
      this.orderBy = { col, ascending: opts?.ascending ?? true };
      return this;
    }

    limit(n: number) {
      this.limitCount = n;
      return this;
    }

    single() {
      this.mode = "single";
      return this.exec();
    }

    maybeSingle() {
      this.mode = "maybeSingle";
      return this.exec();
    }

    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) {
      return this.exec().then(onfulfilled, onrejected);
    }

    private async exec() {
      if (store.failTable === this.table) {
        return {
          data: null,
          error: { code: "XX000", message: SECRET_DB_LEAK, details: null, hint: null },
          count: null,
          status: 500,
          statusText: "Error",
        };
      }
      const list = store[this.table] as unknown as Row[];
      const matches = (r: Row) => this.predicates.every((fn) => fn(r));
      let rows: Row[] = [];

      if (this.op === "select") {
        rows = list.filter(matches).map((r) => ({ ...r }));
        if (this.orderBy) {
          const { col, ascending } = this.orderBy;
          rows.sort((a, b) => {
            const av = String(a[col] ?? "");
            const bv = String(b[col] ?? "");
            return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
        if (this.limitCount !== null) rows = rows.slice(0, this.limitCount);
      } else if (this.op === "insert") {
        for (const r of this.insertRows) {
          const created: Row = {
            id: crypto.randomUUID(),
            reviewer_user_id: null,
            resolution_note: null,
            created_at: new Date().toISOString(),
            accepted_at: new Date().toISOString(),
            reviewed_at: null,
            ...r,
          };
          list.push(created);
          rows.push({ ...created });
        }
      } else if (this.op === "upsert") {
        for (const r of this.insertRows) {
          const dup = list.find((item) => {
            if (this.table === "safety_blocks") {
              return (
                item.blocker_user_id === r.blocker_user_id &&
                item.block_kind === r.block_kind &&
                item.target === r.target
              );
            }
            if (this.table === "user_terms_acceptances") {
              return item.user_id === r.user_id && item.terms_version === r.terms_version;
            }
            return false;
          });
          if (dup) {
            if (!this.ignoreDuplicates) rows.push({ ...dup });
            continue;
          }
          const created: Row = {
            id: crypto.randomUUID(),
            created_at: new Date().toISOString(),
            accepted_at: new Date().toISOString(),
            ...r,
          };
          list.push(created);
          rows.push({ ...created });
        }
      } else if (this.op === "update") {
        for (let i = 0; i < list.length; i++) {
          if (matches(list[i])) {
            list[i] = { ...list[i], ...this.updatePatch };
            rows.push({ ...list[i] });
          }
        }
      } else if (this.op === "delete") {
        const surviving: Row[] = [];
        for (const item of list) {
          if (matches(item)) rows.push({ ...item });
          else surviving.push(item);
        }
        (store[this.table] as unknown as Row[]) = surviving;
      }

      if (this.mode === "single") {
        return { data: rows[0], error: null, count: 1, status: 200, statusText: "OK" };
      }
      if (this.mode === "maybeSingle") {
        return { data: rows[0] ?? null, error: null, count: rows.length, status: 200, statusText: "OK" };
      }
      return { data: rows, error: null, count: rows.length, status: 200, statusText: "OK" };
    }
  }

  return {
    from(table: string) {
      return new Query(
        table as
          | "safety_reports"
          | "safety_blocks"
          | "user_terms_acceptances"
          | "org_members"
          | "audit_events",
      );
    },
  } as unknown as Db;
}

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const REVIEWER = "33333333-3333-4333-8333-333333333333";
const OPERATOR_ORG = "44444444-4444-4444-8444-444444444444";
const UNRELATED_ORG = "55555555-5555-4555-8555-555555555555";

let store: Store;

beforeEach(() => {
  vi.unstubAllEnvs();
  store = {
    safety_reports: [],
    safety_blocks: [],
    user_terms_acceptances: [],
    org_members: [
      { org_id: UNRELATED_ORG, user_id: USER_A, role: "admin" },
      { org_id: OPERATOR_ORG, user_id: USER_B, role: "member" },
      { org_id: OPERATOR_ORG, user_id: REVIEWER, role: "admin" },
    ],
    audit_events: [],
    failTable: null,
  };
  state.db = makeInMemoryDb(store);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/safety routes", () => {
  it("requires authentication and MFA verification across all endpoints", async () => {
    const endpoints: Array<{ method: "get" | "post" | "patch" | "delete"; path: string }> = [
      { method: "get", path: "/safety/terms" },
      { method: "post", path: "/safety/terms/accept" },
      { method: "get", path: "/safety/reports" },
      { method: "post", path: "/safety/reports" },
      { method: "get", path: "/safety/blocks" },
      { method: "post", path: "/safety/blocks" },
      { method: "delete", path: `/safety/blocks/${USER_A}` },
      { method: "get", path: "/safety/review-queue" },
      { method: "patch", path: `/safety/review-queue/${USER_A}` },
    ];

    for (const ep of endpoints) {
      const unauth = await request(app)[ep.method](ep.path);
      expect(unauth.status).toBe(401);

      const mfaReq = await request(app)
        [ep.method](ep.path)
        .set("x-test-user", USER_A)
        .set("x-test-mfa", "required");
      expect(mfaReq.status).toBe(403);
    }
  });

  it("handles terms status and acceptance with stale version rejection", async () => {
    const status1 = await request(app).get("/safety/terms").set("x-test-user", USER_A);
    expect(status1.status).toBe(200);
    expect(status1.headers["cache-control"]).toBe("no-store");
    expect(status1.body).toEqual({
      currentVersion: "2026-12-13",
      accepted: false,
      acceptedAt: null,
    });

    const stale = await request(app)
      .post("/safety/terms/accept")
      .set("x-test-user", USER_A)
      .send({ termsVersion: "2025-01-01" });
    expect(stale.status).toBe(400);

    const accepted = await request(app)
      .post("/safety/terms/accept")
      .set("x-test-user", USER_A)
      .send({ termsVersion: "2026-12-13" });
    expect(accepted.status).toBe(200);
    expect(accepted.body.accepted).toBe(true);
    expect(accepted.body.currentVersion).toBe("2026-12-13");
  });

  it("submits reports, enforces validation including prototype keys & 8KB limit, isolates own reports, and keeps audit metadata secret-free", async () => {
    const created = await request(app)
      .post("/safety/reports")
      .set("x-test-user", USER_A)
      .send({
        targetKind: "message",
        roomId: "!room1:home-b.test",
        eventId: "$evt1",
        reportedMatrixUserId: "@offender:home-b.test",
        reason: "harassment",
        details: "Private abusive text that must never hit audit",
        frankedPayload: {
          body: "Decrypted abusive snippet",
          senderDeviceId: "DEV01",
        },
      });
    expect(created.status).toBe(201);
    expect(created.body.report).toMatchObject({
      targetKind: "message",
      reason: "harassment",
      status: "open",
      reviewQueue: "operator-safety",
    });

    // User B submits another report
    await request(app)
      .post("/safety/reports")
      .set("x-test-user", USER_B)
      .send({
        targetKind: "embed",
        roomId: "!room2:home-a.test",
        eventId: "$evt2",
        reason: "malicious_link",
      });

    // GET /reports only returns caller's own reports
    const listA = await request(app).get("/safety/reports").set("x-test-user", USER_A);
    expect(listA.status).toBe(200);
    expect(listA.body.reports).toHaveLength(1);
    expect(listA.body.reports[0]).not.toHaveProperty("details");
    expect(listA.body.reports[0]).not.toHaveProperty("frankedPayload");

    // Prototype key injection via raw JSON string is rejected 400
    const protoRes = await request(app)
      .post("/safety/reports")
      .set("x-test-user", USER_A)
      .set("Content-Type", "application/json")
      .send(
        '{"targetKind":"message","roomId":"!r:home.test","eventId":"$e","reason":"spam","frankedPayload":{"body":"hi","__proto__":{"admin":true}}}',
      );
    expect(protoRes.status).toBe(400);

    // Oversized > 8KB frankedPayload rejected 400
    const largeRes = await request(app)
      .post("/safety/reports")
      .set("x-test-user", USER_A)
      .send({
        targetKind: "message",
        roomId: "!r:home.test",
        eventId: "$e",
        reason: "spam",
        frankedPayload: { body: "z".repeat(8192) },
      });
    expect(largeRes.status).toBe(400);

    // Audit metadata never holds details or frankedPayload
    const auditJson = JSON.stringify(store.audit_events);
    expect(auditJson).not.toContain("Private abusive text");
    expect(auditJson).not.toContain("Decrypted abusive snippet");
    expect(auditJson).not.toContain("DEV01");
  });

  it("manages user & server blocks with validation and ownership isolation", async () => {
    const bad = await request(app)
      .post("/safety/blocks")
      .set("x-test-user", USER_A)
      .send({ blockKind: "user", target: "not-a-matrix-id" });
    expect(bad.status).toBe(400);

    const blk = await request(app)
      .post("/safety/blocks")
      .set("x-test-user", USER_A)
      .send({ blockKind: "server", target: "Evil.Example" });
    expect(blk.status).toBe(201);
    expect(blk.body.block.target).toBe("evil.example");

    const list = await request(app).get("/safety/blocks").set("x-test-user", USER_A);
    expect(list.status).toBe(200);
    expect(list.body.blocks).toHaveLength(1);

    // Another user cannot delete USER_A's block
    const crossDel = await request(app)
      .delete(`/safety/blocks/${blk.body.block.id}`)
      .set("x-test-user", USER_B);
    expect(crossDel.status).toBe(404);

    const ownDel = await request(app)
      .delete(`/safety/blocks/${blk.body.block.id}`)
      .set("x-test-user", USER_A);
    expect(ownDel.status).toBe(204);
  });

  it("gates review-queue endpoints strictly on platform/operator reviewer check (fail closed 403)", async () => {
    const created = await request(app)
      .post("/safety/reports")
      .set("x-test-user", USER_A)
      .send({
        targetKind: "user",
        reportedMatrixUserId: "@abuser:home-a.test",
        reason: "impersonation",
      });
    expect(created.status).toBe(201);
    const reportId = created.body.report.id as string;

    // Unconfigured: fails closed 403 even for admin of UNRELATED_ORG
    expect((await request(app).get("/safety/review-queue").set("x-test-user", USER_A)).status).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/safety/review-queue/${reportId}`)
          .set("x-test-user", USER_A)
          .send({ status: "dismissed" })
      ).status,
    ).toBe(403);

    // Operator org configured: unrelated org admin (USER_A) and operator org member (USER_B) still 403
    vi.stubEnv("SAFETY_OPERATOR_ORG_ID", OPERATOR_ORG);
    expect((await request(app).get("/safety/review-queue").set("x-test-user", USER_A)).status).toBe(403);
    expect((await request(app).get("/safety/review-queue").set("x-test-user", USER_B)).status).toBe(403);

    // Operator org admin (REVIEWER) succeeds
    const queue = await request(app).get("/safety/review-queue").set("x-test-user", REVIEWER);
    expect(queue.status).toBe(200);
    expect(queue.body.reports).toHaveLength(1);

    const resolved = await request(app)
      .patch(`/safety/review-queue/${reportId}`)
      .set("x-test-user", REVIEWER)
      .send({ status: "actioned", resolutionNote: "Account suspended" });
    expect(resolved.status).toBe(200);
    expect(resolved.body.report.status).toBe("actioned");
    expect(JSON.stringify(store.audit_events)).not.toContain("Account suspended");
  });

  it("redacts internal DB errors on 5xx responses", async () => {
    store.failTable = "safety_reports";
    const res = await request(app)
      .post("/safety/reports")
      .set("x-test-user", USER_A)
      .send({
        targetKind: "user",
        reportedMatrixUserId: "@u:home.test",
        reason: "spam",
      });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(SECRET_DB_LEAK);
  });
});

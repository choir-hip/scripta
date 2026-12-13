import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AuditEventInput } from "../../../lib/audit";
import type { Db } from "../../../lib/db";
import {
  DEFAULT_SAFETY_REVIEW_QUEUE,
  SAFETY_FRANKED_PAYLOAD_MAX_BYTES,
  createSafetyReport,
  isSafetyReviewer,
  listOwnSafetyReports,
  listReviewQueueReports,
  resolveSafetyReport,
  safetyReviewQueueName,
} from "../safety.service";
import type { SafetyReportRow } from "../safety.types";

type Row = Record<string, unknown>;

interface FakeTables {
  safety_reports: SafetyReportRow[];
  org_members: Array<{ org_id: string; user_id: string; role: string }>;
  failTable?: string | null;
}

function makeFakeDb(tables: FakeTables): Db {
  class FakeQuery {
    private op: "select" | "insert" | "update" = "select";
    private insertRows: Row[] = [];
    private updatePatch: Row = {};
    private predicates: Array<(row: Row) => boolean> = [];
    private orderBy: { col: string; ascending: boolean } | null = null;
    private limitCount: number | null = null;
    private mode: "many" | "single" | "maybeSingle" = "many";

    constructor(private readonly table: "safety_reports" | "org_members") {}

    select(_cols?: string) {
      return this;
    }

    insert(rows: Row | Row[]) {
      this.op = "insert";
      this.insertRows = Array.isArray(rows) ? rows : [rows];
      return this;
    }

    update(patch: Row) {
      this.op = "update";
      this.updatePatch = patch;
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
      if (tables.failTable === this.table) {
        return {
          data: null,
          error: { code: "XX000", message: "db secret leak", details: null, hint: null },
          count: null,
          status: 500,
          statusText: "Error",
        };
      }

      const list = tables[this.table] as unknown as Row[];
      const matches = (row: Row) => this.predicates.every((fn) => fn(row));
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
        if (this.limitCount !== null) {
          rows = rows.slice(0, this.limitCount);
        }
      } else if (this.op === "insert") {
        for (const r of this.insertRows) {
          const created: Row = {
            id: crypto.randomUUID(),
            reviewer_user_id: null,
            resolution_note: null,
            created_at: new Date(Date.now() + list.length * 1000).toISOString(),
            reviewed_at: null,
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
      return new FakeQuery(table as "safety_reports" | "org_members");
    },
  } as unknown as Db;
}

const REPORTER_A = "11111111-1111-4111-8111-111111111111";
const REPORTER_B = "22222222-2222-4222-8222-222222222222";
const REVIEWER_1 = "33333333-3333-4333-8333-333333333333";
const OPERATOR_ORG = "44444444-4444-4444-8444-444444444444";
const OTHER_ORG = "55555555-5555-4555-8555-555555555555";

describe("safetyReportQueueName", () => {
  it("defaults to operator-safety and accepts a configured override", () => {
    expect(safetyReviewQueueName({})).toBe(DEFAULT_SAFETY_REVIEW_QUEUE);
    expect(safetyReviewQueueName({ SAFETY_REVIEW_QUEUE: "trust-team" })).toBe("trust-team");
    expect(safetyReviewQueueName({ SAFETY_REVIEW_QUEUE: "bad\nqueue" })).toBe(DEFAULT_SAFETY_REVIEW_QUEUE);
  });
});

describe("createSafetyReport", () => {
  it("creates message, user, and embed reports with extracted server name and no franked payload by default", async () => {
    const tables: FakeTables = { safety_reports: [], org_members: [] };
    const audits: AuditEventInput[] = [];
    const db = makeFakeDb(tables);

    const msgRes = await createSafetyReport(
      db,
      {
        reporterUserId: REPORTER_A,
        targetKind: "message",
        roomId: "!room1:Remote.Example:8448",
        eventId: "$event123",
        reportedMatrixUserId: "@alice:Remote.Example:8448",
        reason: "harassment",
        details: "  Repeated abusive messages  ",
      },
      { audit: async (e) => void audits.push(e) },
    );

    expect(msgRes.ok).toBe(true);
    if (msgRes.ok) {
      expect(msgRes.data.targetKind).toBe("message");
      expect(msgRes.data.reason).toBe("harassment");
      expect(msgRes.data.status).toBe("open");
      expect(msgRes.data.reviewQueue).toBe("operator-safety");
    }
    expect(tables.safety_reports[0]).toMatchObject({
      reported_matrix_user_id: "@alice:remote.example:8448",
      reported_server_name: "remote.example:8448",
      details: "Repeated abusive messages",
      franked_payload: null,
    });

    const userRes = await createSafetyReport(
      db,
      {
        reporterUserId: REPORTER_A,
        targetKind: "user",
        reportedMatrixUserId: "@spammer:bad-home.test",
        reason: "spam",
      },
      { audit: async (e) => void audits.push(e) },
    );
    expect(userRes.ok).toBe(true);

    const embedRes = await createSafetyReport(
      db,
      {
        reporterUserId: REPORTER_A,
        targetKind: "embed",
        roomId: "!room2:home-b.test",
        eventId: "$embedEvent1",
        reason: "malicious_link",
        frankedPayload: {
          embedUrl: "https://phish.example/login",
          embedTitle: "Urgent login",
          embedKind: "external",
          senderDeviceId: "DEV123",
        },
      },
      {
        env: { SAFETY_REVIEW_QUEUE: "custom-queue" },
        audit: async (e) => void audits.push(e),
      },
    );
    expect(embedRes.ok).toBe(true);
    if (embedRes.ok) {
      expect(embedRes.data.reviewQueue).toBe("custom-queue");
    }

    // Privacy invariant: audit metadata NEVER contains details or frankedPayload contents.
    expect(audits).toHaveLength(3);
    for (const event of audits) {
      expect(event.action).toBe("safety.report.created");
      const serialized = JSON.stringify(event.detail ?? {});
      expect(serialized).not.toContain("Repeated abusive messages");
      expect(serialized).not.toContain("phish.example");
      expect(serialized).not.toContain("Urgent login");
      expect(serialized).not.toContain("DEV123");
      expect(event.detail).not.toHaveProperty("details");
      expect(event.detail).not.toHaveProperty("frankedPayload");
    }
  });

  it("rejects invalid target fields, extra keys, prototype keys, and >8KB frankedPayload", async () => {
    const tables: FakeTables = { safety_reports: [], org_members: [] };
    const db = makeFakeDb(tables);

    // Missing roomId / eventId for message
    const missingRoom = await createSafetyReport(db, {
      reporterUserId: REPORTER_A,
      targetKind: "message",
      eventId: "$evt",
      reason: "spam",
    });
    expect(missingRoom).toMatchObject({ ok: false, kind: "validation", code: "invalid_room_id" });

    // Missing reportedMatrixUserId for user
    const missingUser = await createSafetyReport(db, {
      reporterUserId: REPORTER_A,
      targetKind: "user",
      reason: "impersonation",
    });
    expect(missingUser).toMatchObject({ ok: false, kind: "validation", code: "invalid_reported_user_id" });

    // Invalid prefixes
    const badRoom = await createSafetyReport(db, {
      reporterUserId: REPORTER_A,
      targetKind: "message",
      roomId: "room1:home.test",
      eventId: "$evt",
      reason: "spam",
    });
    expect(badRoom).toMatchObject({ ok: false, kind: "validation", code: "invalid_room_id" });

    const badEvent = await createSafetyReport(db, {
      reporterUserId: REPORTER_A,
      targetKind: "embed",
      roomId: "!room1:home.test",
      eventId: "not-an-event",
      reason: "other",
    });
    expect(badEvent).toMatchObject({ ok: false, kind: "validation", code: "invalid_event_id" });

    // Details > 1000 chars
    const longDetails = await createSafetyReport(db, {
      reporterUserId: REPORTER_A,
      targetKind: "user",
      reportedMatrixUserId: "@u:home.test",
      reason: "other",
      details: "x".repeat(1001),
    });
    expect(longDetails).toMatchObject({ ok: false, kind: "validation", code: "invalid_details" });

    // Extra key in frankedPayload
    const extraKey = await createSafetyReport(db, {
      reporterUserId: REPORTER_A,
      targetKind: "message",
      roomId: "!r:home.test",
      eventId: "$e",
      reason: "harassment",
      frankedPayload: { body: "hello", extra: "nope" },
    });
    expect(extraKey).toMatchObject({ ok: false, kind: "validation", code: "invalid_franked_payload" });

    // Prototype key via JSON.parse("__proto__")
    const protoObj = JSON.parse('{"body":"hi","__proto__":{"polluted":true}}');
    const protoKey = await createSafetyReport(db, {
      reporterUserId: REPORTER_A,
      targetKind: "message",
      roomId: "!r:home.test",
      eventId: "$e",
      reason: "harassment",
      frankedPayload: protoObj,
    });
    expect(protoKey).toMatchObject({ ok: false, kind: "validation", code: "invalid_franked_payload" });

    const ctorKey = await createSafetyReport(db, {
      reporterUserId: REPORTER_A,
      targetKind: "message",
      roomId: "!r:home.test",
      eventId: "$e",
      reason: "harassment",
      frankedPayload: { constructor: {} },
    });
    expect(ctorKey).toMatchObject({ ok: false, kind: "validation", code: "invalid_franked_payload" });

    // > 8KB frankedPayload
    const oversized = await createSafetyReport(db, {
      reporterUserId: REPORTER_A,
      targetKind: "message",
      roomId: "!r:home.test",
      eventId: "$e",
      reason: "harassment",
      frankedPayload: { body: "a".repeat(SAFETY_FRANKED_PAYLOAD_MAX_BYTES) },
    });
    expect(oversized).toMatchObject({ ok: false, kind: "validation", code: "franked_payload_too_large" });

    expect(tables.safety_reports).toHaveLength(0);
  });
});

describe("listOwnSafetyReports & review queue", () => {
  it("scopes listOwnSafetyReports strictly to the reporter", async () => {
    const tables: FakeTables = { safety_reports: [], org_members: [] };
    const db = makeFakeDb(tables);

    await createSafetyReport(
      db,
      {
        reporterUserId: REPORTER_A,
        targetKind: "user",
        reportedMatrixUserId: "@bad:home.test",
        reason: "spam",
        details: "secret details a",
      },
      { audit: async () => {} },
    );
    await createSafetyReport(
      db,
      {
        reporterUserId: REPORTER_B,
        targetKind: "user",
        reportedMatrixUserId: "@other:home.test",
        reason: "harassment",
        details: "secret details b",
      },
      { audit: async () => {} },
    );

    const listA = await listOwnSafetyReports(db, { reporterUserId: REPORTER_A });
    expect(listA.ok).toBe(true);
    if (listA.ok) {
      expect(listA.data).toHaveLength(1);
      expect(listA.data[0]).not.toHaveProperty("details");
      expect(listA.data[0]).not.toHaveProperty("frankedPayload");
      expect(listA.data[0].reason).toBe("spam");
    }
  });

  it("lists and resolves reports in the review queue without leaking resolutionNote to audit", async () => {
    const tables: FakeTables = { safety_reports: [], org_members: [] };
    const audits: AuditEventInput[] = [];
    const db = makeFakeDb(tables);

    const created = await createSafetyReport(
      db,
      {
        reporterUserId: REPORTER_A,
        targetKind: "message",
        roomId: "!r:home.test",
        eventId: "$e1",
        reason: "illegal_content",
        details: "reporter note",
      },
      { audit: async (e) => void audits.push(e) },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const queue = await listReviewQueueReports(db, { status: "open", limit: 10 });
    expect(queue.ok).toBe(true);
    if (queue.ok) {
      expect(queue.data).toHaveLength(1);
      expect(queue.data[0].details).toBe("reporter note");
    }

    const resolved = await resolveSafetyReport(
      db,
      {
        reportId: created.data.id,
        reviewerUserId: REVIEWER_1,
        status: "actioned",
        resolutionNote: "Removed content and warned account",
      },
      {
        now: () => new Date("2026-12-13T19:00:00.000Z"),
        audit: async (e) => void audits.push(e),
      },
    );

    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.data.status).toBe("actioned");
      expect(resolved.data.reviewerUserId).toBe(REVIEWER_1);
      expect(resolved.data.resolutionNote).toBe("Removed content and warned account");
      expect(resolved.data.reviewedAt).toBe("2026-12-13T19:00:00.000Z");
    }

    const resolveAudit = audits.find((a) => a.action === "safety.report.resolved");
    expect(resolveAudit).toBeDefined();
    expect(JSON.stringify(resolveAudit?.detail)).not.toContain("Removed content");
  });

  it("enforces fail-closed safety reviewer authorization", async () => {
    const tables: FakeTables = {
      safety_reports: [],
      org_members: [
        { org_id: OTHER_ORG, user_id: REPORTER_A, role: "admin" },
        { org_id: OPERATOR_ORG, user_id: REPORTER_B, role: "member" },
        { org_id: OPERATOR_ORG, user_id: REVIEWER_1, role: "admin" },
      ],
    };
    const db = makeFakeDb(tables);

    // Unconfigured: fails closed even for admin of unrelated org
    expect(await isSafetyReviewer(db, { userId: REPORTER_A }, { env: {} })).toEqual({
      ok: true,
      data: false,
    });

    // Operator org configured: only admin of OPERATOR_ORG passes
    const orgEnv = { SAFETY_OPERATOR_ORG_ID: OPERATOR_ORG };
    expect(await isSafetyReviewer(db, { userId: REPORTER_A }, { env: orgEnv })).toEqual({
      ok: true,
      data: false,
    });
    expect(await isSafetyReviewer(db, { userId: REPORTER_B }, { env: orgEnv })).toEqual({
      ok: true,
      data: false,
    });
    expect(await isSafetyReviewer(db, { userId: REVIEWER_1 }, { env: orgEnv })).toEqual({
      ok: true,
      data: true,
    });

    // Explicit user ID & confirmed email allowlists
    expect(
      await isSafetyReviewer(
        db,
        { userId: REPORTER_A },
        { env: { SAFETY_REVIEWER_USER_IDS: `${REPORTER_A}, ${REVIEWER_1}` } },
      ),
    ).toEqual({ ok: true, data: true });

    expect(
      await isSafetyReviewer(
        db,
        { userId: REPORTER_A, userEmail: "" },
        { env: { SAFETY_REVIEWER_EMAILS: "safety@example.com" } },
      ),
    ).toEqual({ ok: true, data: false });

    expect(
      await isSafetyReviewer(
        db,
        { userId: REPORTER_A, userEmail: "safety@example.com" },
        { env: { SAFETY_REVIEWER_EMAILS: "Safety@Example.com" } },
      ),
    ).toEqual({ ok: true, data: true });
  });
});

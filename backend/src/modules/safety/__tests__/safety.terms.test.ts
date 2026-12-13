import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AuditEventInput } from "../../../lib/audit";
import type { Db } from "../../../lib/db";
import {
  CURRENT_CHAT_TERMS_VERSION,
  currentTermsVersion,
  getTermsAcceptanceStatus,
  recordTermsAcceptance,
} from "../safety.service";
import type { UserTermsAcceptanceRow } from "../safety.types";

type Row = Record<string, unknown>;

interface FakeTables {
  user_terms_acceptances: UserTermsAcceptanceRow[];
}

function makeFakeDb(tables: FakeTables): Db {
  class FakeQuery {
    private op: "select" | "upsert" = "select";
    private upsertRows: Row[] = [];
    private ignoreDuplicates = false;
    private predicates: Array<(row: Row) => boolean> = [];
    private mode: "many" | "single" | "maybeSingle" = "many";

    constructor(private readonly table: "user_terms_acceptances") {}

    select(_cols?: string) {
      return this;
    }

    upsert(rows: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
      this.op = "upsert";
      this.upsertRows = Array.isArray(rows) ? rows : [rows];
      this.ignoreDuplicates = Boolean(opts?.ignoreDuplicates);
      return this;
    }

    eq(col: string, val: unknown) {
      this.predicates.push((r) => r[col] === val);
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
      const list = tables[this.table] as unknown as Row[];
      const matches = (row: Row) => this.predicates.every((fn) => fn(row));
      let rows: Row[] = [];

      if (this.op === "select") {
        rows = list.filter(matches).map((r) => ({ ...r }));
      } else if (this.op === "upsert") {
        for (const r of this.upsertRows) {
          const existing = list.find(
            (item) => item.user_id === r.user_id && item.terms_version === r.terms_version,
          );
          if (existing) {
            if (!this.ignoreDuplicates) rows.push({ ...existing });
            continue;
          }
          const created: Row = {
            id: crypto.randomUUID(),
            accepted_at: "2026-12-13T18:00:00.000Z",
            ...r,
          };
          list.push(created);
          rows.push({ ...created });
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
    from() {
      return new FakeQuery("user_terms_acceptances");
    },
  } as unknown as Db;
}

const USER_A = "11111111-1111-4111-8111-111111111111";

describe("safety.terms", () => {
  it("exports CURRENT_CHAT_TERMS_VERSION and respects CHAT_TERMS_VERSION override", () => {
    expect(CURRENT_CHAT_TERMS_VERSION).toBe("2026-12-13");
    expect(currentTermsVersion({})).toBe("2026-12-13");
    expect(currentTermsVersion({ CHAT_TERMS_VERSION: "2027-01-01" })).toBe("2027-01-01");
    expect(currentTermsVersion({ CHAT_TERMS_VERSION: "x".repeat(65) })).toBe("2026-12-13");
  });

  it("gates acceptance status per terms version and accepts idempotently", async () => {
    const tables: FakeTables = { user_terms_acceptances: [] };
    const audits: AuditEventInput[] = [];
    const db = makeFakeDb(tables);

    const initial = await getTermsAcceptanceStatus(db, { userId: USER_A });
    expect(initial).toEqual({
      ok: true,
      data: {
        currentVersion: CURRENT_CHAT_TERMS_VERSION,
        accepted: false,
        acceptedAt: null,
      },
    });

    const accepted = await recordTermsAcceptance(
      db,
      { userId: USER_A, termsVersion: CURRENT_CHAT_TERMS_VERSION },
      { audit: async (e) => void audits.push(e) },
    );
    expect(accepted).toEqual({
      ok: true,
      data: {
        currentVersion: CURRENT_CHAT_TERMS_VERSION,
        accepted: true,
        acceptedAt: "2026-12-13T18:00:00.000Z",
      },
    });

    // Idempotent repeat does not duplicate audit row
    const repeat = await recordTermsAcceptance(
      db,
      { userId: USER_A, termsVersion: CURRENT_CHAT_TERMS_VERSION },
      { audit: async (e) => void audits.push(e) },
    );
    expect(repeat).toEqual(accepted);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      userId: USER_A,
      action: "safety.terms.accepted",
      detail: { termsVersion: CURRENT_CHAT_TERMS_VERSION },
    });

    // If terms version bumps, status reports not accepted until new version accepted
    const bumped = await getTermsAcceptanceStatus(
      db,
      { userId: USER_A },
      { env: { CHAT_TERMS_VERSION: "2027-01-01" } },
    );
    expect(bumped).toEqual({
      ok: true,
      data: {
        currentVersion: "2027-01-01",
        accepted: false,
        acceptedAt: null,
      },
    });
  });

  it("refuses stale or unknown termsVersion values", async () => {
    const db = makeFakeDb({ user_terms_acceptances: [] });

    expect(
      await recordTermsAcceptance(db, { userId: USER_A, termsVersion: "2025-01-01" }),
    ).toMatchObject({
      ok: false,
      kind: "validation",
      code: "invalid_terms_version",
    });

    expect(
      await recordTermsAcceptance(db, { userId: USER_A, termsVersion: "" }),
    ).toMatchObject({
      ok: false,
      kind: "validation",
      code: "invalid_terms_version",
    });
  });
});

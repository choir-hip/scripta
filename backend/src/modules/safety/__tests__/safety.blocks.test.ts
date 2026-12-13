import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AuditEventInput } from "../../../lib/audit";
import type { Db } from "../../../lib/db";
import { addUserBlock, listUserBlocks, removeUserBlock } from "../safety.service";
import type { SafetyBlockRow } from "../safety.types";

type Row = Record<string, unknown>;

interface FakeTables {
  safety_blocks: SafetyBlockRow[];
}

function makeFakeDb(tables: FakeTables): Db {
  class FakeQuery {
    private op: "select" | "upsert" | "delete" = "select";
    private upsertRows: Row[] = [];
    private ignoreDuplicates = false;
    private predicates: Array<(row: Row) => boolean> = [];
    private orderBy: { col: string; ascending: boolean } | null = null;
    private mode: "many" | "single" | "maybeSingle" = "many";

    constructor(private readonly table: "safety_blocks") {}

    select(_cols?: string) {
      return this;
    }

    upsert(rows: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
      this.op = "upsert";
      this.upsertRows = Array.isArray(rows) ? rows : [rows];
      this.ignoreDuplicates = Boolean(opts?.ignoreDuplicates);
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
        if (this.orderBy) {
          const { col, ascending } = this.orderBy;
          rows.sort((a, b) => {
            const av = String(a[col] ?? "");
            const bv = String(b[col] ?? "");
            return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
      } else if (this.op === "upsert") {
        for (const r of this.upsertRows) {
          const existing = list.find(
            (item) =>
              item.blocker_user_id === r.blocker_user_id &&
              item.block_kind === r.block_kind &&
              item.target === r.target,
          );
          if (existing) {
            if (!this.ignoreDuplicates) {
              rows.push({ ...existing });
            }
            continue;
          }
          const created: Row = {
            id: crypto.randomUUID(),
            created_at: new Date(Date.now() + list.length * 1000).toISOString(),
            ...r,
          };
          list.push(created);
          rows.push({ ...created });
        }
      } else if (this.op === "delete") {
        const surviving: Row[] = [];
        for (const item of list) {
          if (matches(item)) {
            rows.push({ ...item });
          } else {
            surviving.push(item);
          }
        }
        tables.safety_blocks = surviving as unknown as SafetyBlockRow[];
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
      return new FakeQuery("safety_blocks");
    },
  } as unknown as Db;
}

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

describe("safety.blocks", () => {
  it("adds, lists, deduplicates idempotently, and removes user/server blocks", async () => {
    const tables: FakeTables = { safety_blocks: [] };
    const audits: AuditEventInput[] = [];
    const db = makeFakeDb(tables);

    const userBlock = await addUserBlock(
      db,
      { userId: USER_A, blockKind: "user", target: "@bad:Home-B.test" },
      { audit: async (e) => void audits.push(e) },
    );
    expect(userBlock.ok).toBe(true);
    if (!userBlock.ok) return;
    expect(userBlock.data.target).toBe("@bad:home-b.test");

    // Idempotent repeat returns the same block without a second audit
    const repeat = await addUserBlock(
      db,
      { userId: USER_A, blockKind: "user", target: "@bad:home-b.test" },
      { audit: async (e) => void audits.push(e) },
    );
    expect(repeat.ok).toBe(true);
    if (repeat.ok) {
      expect(repeat.data.id).toBe(userBlock.data.id);
    }
    expect(audits).toHaveLength(1);

    const serverBlock = await addUserBlock(
      db,
      { userId: USER_A, blockKind: "server", target: "Spam.Example:8448" },
      { audit: async (e) => void audits.push(e) },
    );
    expect(serverBlock.ok).toBe(true);
    if (serverBlock.ok) {
      expect(serverBlock.data.target).toBe("spam.example:8448");
    }

    const listA = await listUserBlocks(db, { userId: USER_A });
    expect(listA.ok).toBe(true);
    if (listA.ok) {
      expect(listA.data).toHaveLength(2);
    }

    // Ownership isolation: USER_B cannot remove USER_A's block
    const crossRemove = await removeUserBlock(db, {
      userId: USER_B,
      blockId: userBlock.data.id,
    });
    expect(crossRemove).toMatchObject({ ok: false, kind: "not_found" });
    expect(tables.safety_blocks).toHaveLength(2);

    const ownRemove = await removeUserBlock(
      db,
      { userId: USER_A, blockId: userBlock.data.id },
      { audit: async (e) => void audits.push(e) },
    );
    expect(ownRemove).toEqual({ ok: true, data: { removed: true } });
    expect(tables.safety_blocks).toHaveLength(1);
    expect(audits.map((a) => a.action)).toEqual([
      "safety.block.created",
      "safety.block.created",
      "safety.block.removed",
    ]);
  });

  it("rejects invalid block kinds, targets, and blockIds", async () => {
    const db = makeFakeDb({ safety_blocks: [] });

    expect(await addUserBlock(db, { userId: USER_A, blockKind: "room", target: "!r:a.test" })).toMatchObject({
      ok: false,
      kind: "validation",
      code: "invalid_block_kind",
    });

    expect(await addUserBlock(db, { userId: USER_A, blockKind: "user", target: "alice" })).toMatchObject({
      ok: false,
      kind: "validation",
      code: "invalid_block_target",
    });

    expect(
      await addUserBlock(db, { userId: USER_A, blockKind: "server", target: "@alice:home.test" }),
    ).toMatchObject({
      ok: false,
      kind: "validation",
      code: "invalid_block_target",
    });

    expect(
      await addUserBlock(db, { userId: USER_A, blockKind: "server", target: "bad.test:99999" }),
    ).toMatchObject({
      ok: false,
      kind: "validation",
      code: "invalid_block_target",
    });

    expect(await removeUserBlock(db, { userId: USER_A, blockId: "not-a-uuid" })).toMatchObject({
      ok: false,
      kind: "validation",
      code: "invalid_block_id",
    });
  });
});

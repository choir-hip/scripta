import { describe, expect, it } from "vitest";
import type { Db } from "../../../lib/db";
import {
  principalLeaseLockKey,
  withPrincipalLease,
  type LeaseConnection,
  type LeasePool,
} from "../agentThreads.service";

const PRINCIPAL_1 = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL_2 = "22222222-2222-4222-8222-222222222222";
const FAKE_DB = {} as Db;

function makeInMemoryLockPool() {
  const heldLocks = new Set<string>();
  const events: Array<{ connId: number; op: string; key?: string; destroy?: boolean }> = [];
  let nextConnId = 1;

  const pool: LeasePool = {
    async connect(): Promise<LeaseConnection> {
      const connId = nextConnId++;
      const connLocks = new Set<string>();
      return {
        async query(sql: string, params: unknown[] = []) {
          const key = String(params[0] ?? "");
          if (sql.includes("pg_try_advisory_lock")) {
            events.push({ connId, op: "try_lock", key });
            if (heldLocks.has(key)) {
              return { rows: [{ acquired: false }] };
            }
            heldLocks.add(key);
            connLocks.add(key);
            return { rows: [{ acquired: true }] };
          }
          if (sql.includes("pg_advisory_unlock")) {
            events.push({ connId, op: "unlock", key });
            const had = connLocks.delete(key);
            if (had) heldLocks.delete(key);
            return { rows: [{ released: had }] };
          }
          return { rows: [] };
        },
        release(destroy?: boolean) {
          events.push({ connId, op: "release", destroy: Boolean(destroy) });
          for (const key of connLocks) {
            heldLocks.delete(key);
          }
          connLocks.clear();
        },
      };
    },
  };

  return { pool, heldLocks, events };
}

describe("agentThreads.lease", () => {
  it("derives a deterministic signed 64-bit lock key per principal", () => {
    const k1 = principalLeaseLockKey(PRINCIPAL_1);
    const k1Upper = principalLeaseLockKey(PRINCIPAL_1.toUpperCase());
    const k2 = principalLeaseLockKey(PRINCIPAL_2);

    expect(k1).toBe(k1Upper);
    expect(k1).not.toBe(k2);
    expect(() => BigInt(k1)).not.toThrow();
    const val = BigInt(k1);
    expect(val >= -(1n << 63n) && val <= (1n << 63n) - 1n).toBe(true);
  });

  it("refuses invalid principal UUIDs", async () => {
    const { pool } = makeInMemoryLockPool();
    const res = await withPrincipalLease(FAKE_DB, "not-a-uuid", async () => "ok", { pool });
    expect(res).toEqual({ ok: false, reason: "invalid-principal" });
  });

  it("refuses concurrent holders with lease-busy and releases in finally", async () => {
    const { pool, heldLocks, events } = makeInMemoryLockPool();

    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      void withPrincipalLease(
        FAKE_DB,
        PRINCIPAL_1,
        async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseFirst = done;
          });
          return "first-done";
        },
        { pool },
      );
    });

    await firstEntered;
    expect(heldLocks.size).toBe(1);

    // Concurrent attempt for the same principal fails immediately with lease-busy.
    const second = await withPrincipalLease(
      FAKE_DB,
      PRINCIPAL_1,
      async () => "should-not-run",
      { pool },
    );
    expect(second).toEqual({ ok: false, reason: "lease-busy" });

    // Different principal succeeds independently.
    const other = await withPrincipalLease(
      FAKE_DB,
      PRINCIPAL_2,
      async () => "other-ok",
      { pool },
    );
    expect(other).toEqual({ ok: true, value: "other-ok" });

    // Complete first holder, then re-acquire for PRINCIPAL_1.
    releaseFirst();
    await new Promise((r) => setTimeout(r, 10));
    expect(heldLocks.size).toBe(0);

    const third = await withPrincipalLease(
      FAKE_DB,
      PRINCIPAL_1,
      async () => "third-ok",
      { pool },
    );
    expect(third).toEqual({ ok: true, value: "third-ok" });
    expect(heldLocks.size).toBe(0);
    expect(events.some((e) => e.op === "unlock")).toBe(true);
  });

  it("always unlocks and releases even when fn throws", async () => {
    const { pool, heldLocks, events } = makeInMemoryLockPool();

    await expect(
      withPrincipalLease(
        FAKE_DB,
        PRINCIPAL_1,
        async () => {
          throw new Error("boom");
        },
        { pool },
      ),
    ).rejects.toThrow("boom");

    expect(heldLocks.size).toBe(0);
    expect(events.map((e) => e.op)).toEqual(["try_lock", "unlock", "release"]);
    expect(events[2]?.destroy).toBe(false);
  });

  it("destroys connection on release if advisory unlock fails", async () => {
    const releaseCalls: boolean[] = [];
    const pool: LeasePool = {
      async connect() {
        return {
          async query(sql: string) {
            if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
            throw new Error("unlock failed");
          },
          release(destroy?: boolean) {
            releaseCalls.push(Boolean(destroy));
          },
        };
      },
    };

    const res = await withPrincipalLease(FAKE_DB, PRINCIPAL_1, async () => 42, { pool });
    expect(res).toEqual({ ok: true, value: 42 });
    expect(releaseCalls).toEqual([true]);
  });

  it("returns lease-error when pool.connect fails", async () => {
    const pool: LeasePool = {
      async connect() {
        throw new Error("db unreachable");
      },
    };
    const res = await withPrincipalLease(FAKE_DB, PRINCIPAL_1, async () => 42, { pool });
    expect(res).toEqual({ ok: false, reason: "lease-error" });
  });
});

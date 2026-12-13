// Postgres advisory lease per agent principal (Mission 21 S6 §C.3).
//
// An agent crypto store allows at most one writer at a time across backend
// instances. Acquiring a deterministic 64-bit session advisory lock on a
// dedicated pool connection guarantees mutual exclusion across processes and
// releases the lock deterministically in `finally` (destroying the connection
// if unlock fails so a held lock never leaks back into the pool).

import crypto from "node:crypto";
import { databasePool, type Db } from "../../lib/db";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEASE_DOMAIN_PREFIX = "agent-principal-lease:v1:";

export interface LeaseConnection {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  release(destroy?: boolean): void;
}

export interface LeasePool {
  connect(): Promise<LeaseConnection>;
}

export interface PrincipalLeaseDeps {
  pool?: LeasePool;
}

export type PrincipalLeaseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: "lease-busy" | "invalid-principal" | "lease-error" };

/**
 * Derive a deterministic signed 64-bit integer string for `pg_try_advisory_lock`
 * from `principalId`.
 */
export function principalLeaseLockKey(principalId: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${LEASE_DOMAIN_PREFIX}${principalId.toLowerCase()}`, "utf8")
    .digest();
  return digest.readBigInt64BE(0).toString(10);
}

/**
 * Execute `fn` while holding a per-principal Postgres session advisory lock.
 * Returns `{ ok: false, reason: "lease-busy" }` immediately when another
 * backend instance currently holds the principal's lock.
 */
export async function withPrincipalLease<T>(
  _db: Db,
  principalId: string,
  fn: () => Promise<T>,
  deps: PrincipalLeaseDeps = {},
): Promise<PrincipalLeaseResult<T>> {
  if (typeof principalId !== "string" || !UUID_PATTERN.test(principalId)) {
    return { ok: false, reason: "invalid-principal" };
  }

  const lockKey = principalLeaseLockKey(principalId);
  let conn: LeaseConnection;
  try {
    const pool = deps.pool ?? databasePool();
    conn = await pool.connect();
  } catch {
    return { ok: false, reason: "lease-error" };
  }

  let acquired = false;
  let destroyOnRelease = false;
  try {
    const lockResult = await conn.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [lockKey]);
    acquired = lockResult.rows[0]?.acquired === true;
    if (!acquired) {
      return { ok: false, reason: "lease-busy" };
    }
    const value = await fn();
    return { ok: true, value };
  } catch (error) {
    if (!acquired) {
      destroyOnRelease = true;
      return { ok: false, reason: "lease-error" };
    }
    throw error;
  } finally {
    if (acquired) {
      try {
        const unlockResult = await conn.query("SELECT pg_advisory_unlock($1::bigint) AS released", [lockKey]);
        if (unlockResult.rows[0]?.released !== true) {
          destroyOnRelease = true;
        }
      } catch {
        destroyOnRelease = true;
      }
    }
    try {
      conn.release(destroyOnRelease);
    } catch {
      // Ignore release errors after cleanup attempt.
    }
  }
}

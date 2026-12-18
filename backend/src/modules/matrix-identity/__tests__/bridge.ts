// A whole bridge for the topic-file tests: a ready configuration, the
// in-memory account table, the fake homeserver, a recording audit sink and
// log, a movable clock, and a helper that provisions a person exactly as
// POST /matrix/session would.
import crypto from "node:crypto";
import type { MatrixIdentityConfig } from "../../../lib/matrixIdentityConfig";
import type { AuditEventInput } from "../../../lib/audit";
import type { BridgeOverrides } from "../matrixIdentity.context";
import { ensureAccount } from "../matrixIdentity.provision";
import { openReauthSecret } from "../matrixIdentity.secrets";
import { secretBinding, type MatrixAccountRow } from "../matrixIdentity.shared";
import type { ChatHandleRow, HandleStore } from "../matrixIdentity.handleStore";
import { fakeHomeserver, memoryAccountStore } from "./fakes";

export const SERVER = "home-a.test";
export const ENCRYPTION_SECRET = "reauth-encryption-secret-0123456789abcdef";

export function testConfig(overrides: Partial<MatrixIdentityConfig> = {}): MatrixIdentityConfig {
  return {
    serverName: SERVER,
    homeserverUrl: "http://127.0.0.1:1",
    homeserverPublicUrl: "https://matrix.example.test",
    registrationSharedSecret: "s".repeat(40),
    adminAccessToken: "syt_admin_token",
    loginSigningKey: crypto.generateKeyPairSync("ed25519").privateKey,
    loginIssuer: "chat-identity/home-a",
    identityReset: "allowed",
    reauthEncryptionSecret: ENCRYPTION_SECRET,
    requestTimeoutMs: 2_000,
    credentialChangeCooldownHours: 24,
    ...overrides,
  };
}

export function testBridge(options: { config?: Partial<MatrixIdentityConfig> | null } = {}) {
  let t = Date.parse("2026-12-11T10:00:00.000Z");
  const clock = () => new Date(t);
  const memory = memoryAccountStore([], clock);
  const hs = fakeHomeserver(SERVER, () => t);
  const audits: AuditEventInput[] = [];
  const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
  let auditFails = false;
  let credentialChange: Date | null | "fails" = null;
  const config = options.config === null ? null : testConfig(options.config ?? {});
  const overrides: BridgeOverrides = {
    config,
    store: memory.store,
    homeserver: hs.homeserver,
    now: clock,
    audit: async (event) => {
      if (auditFails) throw new Error("audit insert failed");
      audits.push(event);
    },
    log: (message, fields) => logs.push({ message, fields }),
    credentialChangedAt: async () =>
      credentialChange === "fails" ? { ok: false, error: new Error("lookup failed") } : { ok: true, data: credentialChange },
  };
  return {
    overrides,
    memory,
    hs,
    audits,
    logs,
    config,
    advance(ms: number) {
      t += ms;
    },
    failAudit(value = true) {
      auditFails = value;
    },
    /** What the credential-change lookup answers: a time, null (never changed) or a failure. */
    credentialsChanged(value: Date | null | "fails") {
      credentialChange = value;
    },
    now: clock,
    /** Provision `owner` as the session route would (reset default unless the config says off). */
    async provision(owner: string): Promise<MatrixAccountRow> {
      const cfg = config ?? testConfig();
      const result = await ensureAccount(
        {
          store: memory.store,
          homeserver: hs.homeserver,
          serverName: SERVER,
          identityReset: cfg.identityReset,
          reauthEncryptionSecret: cfg.reauthEncryptionSecret,
          leaseMs: 30_000,
          now: clock,
          log: () => undefined,
        },
        owner,
      );
      if (!result.ok) throw new Error(`provisioning failed: ${JSON.stringify(result.failure)}`);
      return result.data;
    },
    /** A device signs in to the account (as token login would). */
    signIn(userId: string, deviceId: string, info: { displayName?: string; lastSeenTs?: number } = {}) {
      const account = hs.accounts.get(userId)!;
      account.devices.push(deviceId);
      account.deviceInfo = { ...(account.deviceInfo ?? {}), [deviceId]: info };
    },
    passwordOf(row: MatrixAccountRow): string | null {
      return openReauthSecret(ENCRYPTION_SECRET, row, secretBinding(row));
    },
  };
}

export const userIdOf = (row: MatrixAccountRow) => `@${row.localpart}:${row.server_name}`;

/**
 * A database fake that applies the filters it is given (eq, in, maybeSingle,
 * and awaiting the builder), for code that reads org_members and
 * user_profiles directly. Anything else throws, so a test cannot pass by
 * accident on an unsupported query.
 */
export function tablesDb(tables: Record<string, Array<Record<string, unknown>>>) {
  const reads: string[] = [];
  const likeToRegExp = (pattern: string) => {
    let out = "^";
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i]!;
      if (ch === "\\" && i + 1 < pattern.length) {
        i += 1;
        out += pattern[i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      } else if (ch === "%") out += ".*";
      else if (ch === "_") out += ".";
      else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(out + "$", "i");
  };
  const from = (table: string) => {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let order: { column: string; ascending: boolean } | null = null;
    let limit: number | null = null;
    const rows = () => {
      let out = (tables[table] ?? []).filter((row) => filters.every((f) => f(row)));
      if (order) {
        const { column, ascending } = order;
        out = [...out].sort((a, b) => {
          const av = String(a[column] ?? "");
          const bv = String(b[column] ?? "");
          return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (limit !== null) out = out.slice(0, limit);
      return out;
    };
    const builder = {
      select(_columns: string) {
        reads.push(table);
        return builder;
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value);
        return builder;
      },
      neq(column: string, value: unknown) {
        filters.push((row) => row[column] !== value);
        return builder;
      },
      in(column: string, values: readonly unknown[]) {
        filters.push((row) => values.includes(row[column]));
        return builder;
      },
      ilike(column: string, pattern: string) {
        const re = likeToRegExp(pattern);
        filters.push((row) => typeof row[column] === "string" && re.test(row[column] as string));
        return builder;
      },
      order(column: string, opts: { ascending?: boolean } = {}) {
        order = { column, ascending: opts.ascending !== false };
        return builder;
      },
      limit(count: number) {
        limit = count;
        return builder;
      },
      insert(row: Record<string, unknown>) {
        (tables[table] ??= []).push(row);
        return { then: <T>(resolve: (value: { data: null; error: null }) => T) => Promise.resolve({ data: null, error: null }).then(resolve) };
      },
      async maybeSingle() {
        const found = rows();
        if (found.length > 1) return { data: null, error: { code: "PGRST116", message: "more than one row" } };
        return { data: found[0] ?? null, error: null };
      },
      then<T>(resolve: (value: { data: unknown; error: null }) => T, reject?: (reason: unknown) => T) {
        return Promise.resolve({ data: rows(), error: null }).then(resolve, reject);
      },
    };
    return builder;
  };
  // public.auth_latest_credential_change, answered from a pseudo-table
  // `credential_changes` of { user_id, at } rows.
  const rpc = async (name: string, args: Record<string, unknown>) => {
    if (name !== "auth_latest_credential_change") return { data: null, error: { message: `unexpected rpc ${name}` } };
    const times = (tables.credential_changes ?? []).filter((row) => row.user_id === args.p_user_id).map((row) => String(row.at));
    return { data: times.sort().at(-1) ?? null, error: null };
  };
  return { db: { from, rpc } as unknown as import("../../../lib/db").Db, reads };
}

/** In-memory handle store with the table's unique keys and retirement rules. */
export function memoryHandleStore(seed: ChatHandleRow[] = []) {
  const rows = seed.map((row) => ({ ...row }));
  const copy = (row: ChatHandleRow) => ({ ...row });
  const store: HandleStore = {
    async findActiveByOwner(ownerUserId, serverName) {
      const row = rows.find((r) => r.owner_user_id === ownerUserId && r.server_name === serverName && r.state === "active");
      return { ok: true, data: row ? copy(row) : null };
    },
    async findByServerHandle(serverName, handle) {
      const row = rows.find((r) => r.server_name === serverName && r.handle === handle);
      return { ok: true, data: row ? copy(row) : null };
    },
    async insertActive(row, now) {
      if (rows.some((r) => r.server_name === row.serverName && r.handle === row.handle)) return { ok: true, data: "duplicate" };
      if (rows.some((r) => r.server_name === row.serverName && r.owner_user_id === row.ownerUserId && r.state === "active")) return { ok: true, data: "duplicate" };
      const created: ChatHandleRow = {
        id: row.id,
        owner_user_id: row.ownerUserId,
        server_name: row.serverName,
        handle: row.handle,
        state: "active",
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
        retired_at: null,
      };
      rows.push(created);
      return { ok: true, data: copy(created) };
    },
    async retire(id, now) {
      const row = rows.find((r) => r.id === id && r.state === "active");
      if (!row) return { ok: true, data: null };
      row.state = "retired";
      row.retired_at = now.toISOString();
      row.updated_at = now.toISOString();
      return { ok: true, data: copy(row) };
    },
    async restoreActive(id, now) {
      const row = rows.find((r) => r.id === id && r.state === "retired");
      if (!row) return { ok: true, data: null };
      if (row.owner_user_id && rows.some((r) => r.id !== id && r.owner_user_id === row.owner_user_id && r.server_name === row.server_name && r.state === "active")) {
        return { ok: true, data: null };
      }
      row.state = "active";
      row.retired_at = null;
      row.updated_at = now.toISOString();
      return { ok: true, data: copy(row) };
    },
    async searchActiveByHandlePrefix(serverName, prefix, excludeOwnerId, limit) {
      const out = rows
        .filter((r) => r.server_name === serverName && r.state === "active" && r.handle.startsWith(prefix) && r.owner_user_id !== excludeOwnerId)
        .sort((a, b) => a.handle.localeCompare(b.handle))
        .slice(0, limit);
      return { ok: true, data: out.map(copy) };
    },
    async findActiveForOwners(ownerUserIds, serverName) {
      return {
        ok: true,
        data: rows
          .filter((r) => r.server_name === serverName && r.state === "active" && r.owner_user_id && ownerUserIds.includes(r.owner_user_id))
          .map(copy),
      };
    },
  };
  return { store, rows: () => rows.map(copy) };
}

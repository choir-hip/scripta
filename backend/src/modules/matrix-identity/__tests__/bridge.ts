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
  const from = (table: string) => {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    const rows = () => (tables[table] ?? []).filter((row) => filters.every((f) => f(row)));
    const builder = {
      select(_columns: string) {
        reads.push(table);
        return builder;
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value);
        return builder;
      },
      in(column: string, values: readonly unknown[]) {
        filters.push((row) => values.includes(row[column]));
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

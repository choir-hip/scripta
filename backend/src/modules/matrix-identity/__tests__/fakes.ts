// Test doubles for the bridge: an AccountStore that keeps the table's
// unique keys and compare-and-set rules in memory, and a homeserver that
// behaves like Synapse's shared-secret registration and admin routes.
import type {
  HomeserverAdmin,
  HomeserverFailure,
  HomeserverResult,
  HomeserverUser,
  UiaSessionState,
} from "../matrixIdentity.homeserver";
import type { AgentPrincipalRow, AgentPrincipalState, AgentRuntime, MatrixAccountRow } from "../matrixIdentity.shared";
import type {
  AccountStore,
  NewAccount,
  NewAgentAccount,
  NewAgentPrincipal,
  RevokedAgentGrantSummary,
  StoreResult,
} from "../matrixIdentity.store";

export interface FakeAgentGrant {
  id: string;
  principal_id: string;
  owner_user_id: string;
  room_id: string;
  state: "pending" | "active" | "revoked";
  revoke_reason: string | null;
  revoked_at: string | null;
}

export interface FakeAgentCredential {
  id: string;
  principal_id: string;
  revoked_at: string | null;
}

export function memoryAccountStore(
  seed: MatrixAccountRow[] = [],
  clock: () => Date = () => new Date(),
  agentSeed: {
    principals?: AgentPrincipalRow[];
    grants?: FakeAgentGrant[];
    credentials?: FakeAgentCredential[];
  } = {},
) {
  const rows: MatrixAccountRow[] = seed.map((row) => ({ ...row }));
  const principals: AgentPrincipalRow[] = (agentSeed.principals ?? []).map((p) => ({ ...p }));
  const grants: FakeAgentGrant[] = (agentSeed.grants ?? []).map((g) => ({ ...g }));
  const credentials: FakeAgentCredential[] = (agentSeed.credentials ?? []).map((c) => ({ ...c }));
  const copy = (row: MatrixAccountRow) => ({ ...row });
  const copyPrincipal = (row: AgentPrincipalRow) => ({ ...row });
  let failNext: string | null = null;
  const fail = (op: string): StoreResult<never> | null => {
    if (failNext !== op) return null;
    failNext = null;
    return { ok: false, error: { code: "XX000", message: "injected store failure" } };
  };
  const guarded = (id: string, attempts: number, patch: Partial<MatrixAccountRow>): MatrixAccountRow | null => {
    const row = rows.find((r) => r.id === id && r.state === "provisioning" && r.provisioning_attempts === attempts);
    if (!row) return null;
    Object.assign(row, patch);
    return copy(row);
  };

  const store: AccountStore = {
    async findPerson(ownerUserId, serverName) {
      const injected = fail("findPerson");
      if (injected) return injected;
      const row = rows.find((r) => r.owner_user_id === ownerUserId && r.server_name === serverName && r.kind === "person");
      return { ok: true, data: row ? copy(row) : null };
    },
    async insertProvisioning(account: NewAccount) {
      const injected = fail("insertProvisioning");
      if (injected) return injected;
      const taken = rows.some(
        (r) =>
          (r.kind === "person" && r.owner_user_id === account.ownerUserId && r.server_name === account.serverName) ||
          (r.server_name === account.serverName && r.localpart === account.localpart),
      );
      if (taken) return { ok: true, data: "duplicate" as const };
      const now = clock().toISOString();
      const row: MatrixAccountRow = {
        id: account.id,
        kind: "person",
        owner_user_id: account.ownerUserId,
        server_name: account.serverName,
        localpart: account.localpart,
        state: "provisioning",
        reauth_secret_ciphertext: account.sealed?.reauth_secret_ciphertext ?? null,
        reauth_secret_iv: account.sealed?.reauth_secret_iv ?? null,
        reauth_secret_tag: account.sealed?.reauth_secret_tag ?? null,
        provisioning_attempts: 0,
        provisioning_lease_until: null,
        created_at: now,
        updated_at: now,
        provisioned_at: null,
        conflict_detected_at: null,
        deactivation_requested_at: null,
        deactivated_at: null,
        identity_reset_times: [],
        identity_reset_session_ciphertext: null,
        identity_reset_session_iv: null,
        identity_reset_session_tag: null,
        identity_reset_session_close_after: null,
      };
      rows.push(row);
      return { ok: true, data: copy(row) };
    },
    async claimLease(read, now, leaseUntil) {
      const injected = fail("claimLease");
      if (injected) return injected;
      const row = rows.find(
        (r) =>
          r.id === read.id &&
          r.state === "provisioning" &&
          r.provisioning_attempts === read.provisioning_attempts &&
          (r.provisioning_lease_until === null || Date.parse(r.provisioning_lease_until) < now.getTime()),
      );
      if (!row) return { ok: true, data: null };
      row.provisioning_lease_until = leaseUntil.toISOString();
      row.provisioning_attempts += 1;
      row.updated_at = now.toISOString();
      return { ok: true, data: copy(row) };
    },
    async storeSecret(id, attempts, sealed, now) {
      return { ok: true, data: guarded(id, attempts, { ...sealed, updated_at: now.toISOString() }) };
    },
    async markActive(id, attempts, clearSecret, now) {
      const injected = fail("markActive");
      if (injected) return injected;
      return {
        ok: true,
        data: guarded(id, attempts, {
          state: "active",
          provisioning_lease_until: null,
          provisioned_at: now.toISOString(),
          updated_at: now.toISOString(),
          ...(clearSecret ? { reauth_secret_ciphertext: null, reauth_secret_iv: null, reauth_secret_tag: null } : {}),
        }),
      };
    },
    async markConflict(id, attempts, now) {
      return {
        ok: true,
        data: guarded(id, attempts, {
          state: "conflict",
          provisioning_lease_until: null,
          conflict_detected_at: now.toISOString(),
          updated_at: now.toISOString(),
        }),
      };
    },
    async releaseLease(id, attempts, now) {
      guarded(id, attempts, { provisioning_lease_until: null, updated_at: now.toISOString() });
      return { ok: true, data: null };
    },
    async findActiveForOwners(ownerUserIds, serverName) {
      const injected = fail("findActiveForOwners");
      if (injected) return injected;
      return {
        ok: true,
        data: rows
          .filter(
            (r) =>
              r.kind === "person" &&
              r.owner_user_id !== null &&
              ownerUserIds.includes(r.owner_user_id) &&
              r.server_name === serverName &&
              r.state === "active",
          )
          .map(copy),
      };
    },
    async findAllForOwner(ownerUserId) {
      const injected = fail("findAllForOwner");
      if (injected) return injected;
      return { ok: true, data: rows.filter((r) => r.owner_user_id === ownerUserId).map(copy) };
    },
    async beginDeactivation(read, now) {
      const injected = fail("beginDeactivation");
      if (injected) return injected;
      const row = rows.find(
        (r) =>
          r.id === read.id &&
          r.state === read.state &&
          (read.state === "active" ||
            read.state === "conflict" ||
            (read.state === "provisioning" &&
              r.provisioning_attempts === read.provisioning_attempts &&
              (r.provisioning_lease_until === null || Date.parse(r.provisioning_lease_until) < now.getTime()))),
      );
      if (!row) return { ok: true, data: null };
      Object.assign(row, {
        state: "deactivating",
        provisioning_lease_until: null,
        deactivation_requested_at: now.toISOString(),
        updated_at: now.toISOString(),
      });
      return { ok: true, data: copy(row) };
    },
    async markDeactivated(id, now) {
      const injected = fail("markDeactivated");
      if (injected) return injected;
      const row = rows.find((r) => r.id === id && r.state === "deactivating");
      if (!row) return { ok: true, data: null };
      Object.assign(row, {
        state: "deactivated",
        deactivated_at: now.toISOString(),
        updated_at: now.toISOString(),
        reauth_secret_ciphertext: null,
        reauth_secret_iv: null,
        reauth_secret_tag: null,
        identity_reset_times: [],
        identity_reset_session_ciphertext: null,
        identity_reset_session_iv: null,
        identity_reset_session_tag: null,
        identity_reset_session_close_after: null,
      });
      return { ok: true, data: copy(row) };
    },
    // As public.matrix_take_identity_reset_slot does, with the fake clock for database time.
    async takeResetSlot(id, sealed, limits) {
      const injected = fail("takeResetSlot");
      if (injected) return injected;
      const row = rows.find((r) => r.id === id && r.kind === "person" && r.state === "active");
      if (!row) return { ok: true, data: "not_active" as const };
      if (row.identity_reset_session_ciphertext !== null) return { ok: true, data: "pending" as const };
      const now = clock().getTime();
      const recent = (row.identity_reset_times as string[]).filter((t) => Date.parse(t) > now - limits.windowSeconds * 1000);
      if (recent.length >= limits.max) return { ok: true, data: "limited" as const };
      Object.assign(row, {
        identity_reset_times: [...recent, new Date(now).toISOString()],
        ...sealed,
        identity_reset_session_close_after: new Date(now + limits.closeAfterSeconds * 1000).toISOString(),
      });
      return { ok: true, data: "taken" as const };
    },
    async clearResetSession(id, ciphertext) {
      const injected = fail("clearResetSession");
      if (injected) return injected;
      const row = rows.find((r) => r.id === id && r.identity_reset_session_ciphertext === ciphertext);
      if (!row) return { ok: true, data: false };
      Object.assign(row, {
        identity_reset_session_ciphertext: null,
        identity_reset_session_iv: null,
        identity_reset_session_tag: null,
        identity_reset_session_close_after: null,
      });
      return { ok: true, data: true };
    },
    async findById(id) {
      const row = rows.find((r) => r.id === id);
      return { ok: true, data: row ? copy(row) : null };
    },
    async findSink(serverName) {
      const injected = fail("findSink");
      if (injected) return injected;
      const row = rows.find((r) => r.kind === "reset_sink" && r.server_name === serverName && r.state !== "deactivated");
      return { ok: true, data: row ? copy(row) : null };
    },
    async insertSink(sink) {
      if (rows.some((r) => (r.kind === "reset_sink" && r.server_name === sink.serverName && r.state !== "deactivated") || (r.server_name === sink.serverName && r.localpart === sink.localpart))) {
        return { ok: true, data: "duplicate" as const };
      }
      const now = clock().toISOString();
      const row: MatrixAccountRow = {
        id: sink.id,
        kind: "reset_sink",
        owner_user_id: null,
        server_name: sink.serverName,
        localpart: sink.localpart,
        state: "provisioning",
        ...sink.sealed,
        provisioning_attempts: 0,
        provisioning_lease_until: null,
        created_at: now,
        updated_at: now,
        provisioned_at: null,
        conflict_detected_at: null,
        deactivation_requested_at: null,
        deactivated_at: null,
        identity_reset_times: [],
        identity_reset_session_ciphertext: null,
        identity_reset_session_iv: null,
        identity_reset_session_tag: null,
        identity_reset_session_close_after: null,
      };
      rows.push(row);
      return { ok: true, data: copy(row) };
    },
    async markSinkActive(id, now) {
      const row = rows.find((r) => r.id === id && r.kind === "reset_sink" && r.state === "provisioning");
      if (!row) return { ok: true, data: null };
      Object.assign(row, { state: "active", provisioned_at: now.toISOString(), updated_at: now.toISOString() });
      return { ok: true, data: copy(row) };
    },
    async insertAgentProvisioning(account: NewAgentAccount) {
      const injected = fail("insertAgentProvisioning");
      if (injected) return injected;
      const taken = rows.some((r) => r.server_name === account.serverName && r.localpart === account.localpart);
      if (taken) return { ok: true, data: "duplicate" as const };
      const now = clock().toISOString();
      const row: MatrixAccountRow = {
        id: account.id,
        kind: "agent",
        owner_user_id: account.ownerUserId,
        server_name: account.serverName,
        localpart: account.localpart,
        state: "provisioning",
        reauth_secret_ciphertext: null,
        reauth_secret_iv: null,
        reauth_secret_tag: null,
        provisioning_attempts: 0,
        provisioning_lease_until: null,
        created_at: now,
        updated_at: now,
        provisioned_at: null,
        conflict_detected_at: null,
        deactivation_requested_at: null,
        deactivated_at: null,
        identity_reset_times: [],
        identity_reset_session_ciphertext: null,
        identity_reset_session_iv: null,
        identity_reset_session_tag: null,
        identity_reset_session_close_after: null,
      };
      rows.push(row);
      return { ok: true, data: copy(row) };
    },
    async findAgentPrincipalById(principalId: string) {
      const injected = fail("findAgentPrincipalById");
      if (injected) return injected;
      const found = principals.find((p) => p.id === principalId);
      return { ok: true, data: found ? copyPrincipal(found) : null };
    },
    async findAgentPrincipalByAccountId(matrixAccountId: string) {
      const found = principals.find((p) => p.matrix_account_id === matrixAccountId);
      return { ok: true, data: found ? copyPrincipal(found) : null };
    },
    async findAgentPrincipalsForOwner(ownerUserId: string, filter?: { runtime?: AgentRuntime; state?: AgentPrincipalState }) {
      const injected = fail("findAgentPrincipalsForOwner");
      if (injected) return injected;
      const found = principals
        .filter(
          (p) =>
            p.owner_user_id === ownerUserId &&
            (!filter?.runtime || p.runtime === filter.runtime) &&
            (!filter?.state || p.state === filter.state),
        )
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .map(copyPrincipal);
      return { ok: true, data: found };
    },
    async insertAgentPrincipal(principal: NewAgentPrincipal) {
      const injected = fail("insertAgentPrincipal");
      if (injected) return injected;
      if (
        principals.some(
          (p) =>
            p.matrix_account_id === principal.matrixAccountId ||
            (principal.runtime === "private-agent" &&
              p.owner_user_id === principal.ownerUserId &&
              p.runtime === "private-agent" &&
              p.state === "active"),
        )
      ) {
        return { ok: true, data: "duplicate" as const };
      }
      const row: AgentPrincipalRow = {
        id: principal.id,
        matrix_account_id: principal.matrixAccountId,
        owner_user_id: principal.ownerUserId,
        runtime: principal.runtime,
        device_id: null,
        state: "active",
        created_at: clock().toISOString(),
        revoked_at: null,
        revoked_reason: null,
      };
      principals.push(row);
      return { ok: true, data: copyPrincipal(row) };
    },
    async revokeAgentPrincipal(principalId: string, reason: string, now: Date) {
      const injected = fail("revokeAgentPrincipal");
      if (injected) return injected;
      const row = principals.find((p) => p.id === principalId && p.state === "active");
      if (!row) return { ok: true, data: null };
      row.state = "revoked";
      row.revoked_at = now.toISOString();
      row.revoked_reason = reason;
      return { ok: true, data: copyPrincipal(row) };
    },
    async revokeAgentPrincipalsForOwner(ownerUserId: string, reason: string, now: Date) {
      const injected = fail("revokeAgentPrincipalsForOwner");
      if (injected) return injected;
      const updated: AgentPrincipalRow[] = [];
      for (const row of principals) {
        if (row.owner_user_id === ownerUserId && row.state === "active") {
          row.state = "revoked";
          row.revoked_at = now.toISOString();
          row.revoked_reason = reason;
          updated.push(copyPrincipal(row));
        }
      }
      return { ok: true, data: updated };
    },
    async revokeAgentGrants(scope, reason, now) {
      const injected = fail("revokeAgentGrants");
      if (injected) return injected;
      const out: RevokedAgentGrantSummary[] = [];
      for (const g of grants) {
        if (g.state !== "pending" && g.state !== "active") continue;
        if (scope.ownerUserId && g.owner_user_id !== scope.ownerUserId) continue;
        if (scope.principalIds && !scope.principalIds.includes(g.principal_id)) continue;
        g.state = "revoked";
        g.revoke_reason = reason;
        g.revoked_at = now.toISOString();
        out.push({ id: g.id, principal_id: g.principal_id, owner_user_id: g.owner_user_id, room_id: g.room_id });
      }
      return { ok: true, data: out };
    },
    async revokeAgentDeliveryCredentials(principalIds, now) {
      const injected = fail("revokeAgentDeliveryCredentials");
      if (injected) return injected;
      let count = 0;
      for (const c of credentials) {
        if (principalIds.includes(c.principal_id) && c.revoked_at === null) {
          c.revoked_at = now.toISOString();
          count += 1;
        }
      }
      return { ok: true, data: count };
    },
  };
  return {
    store,
    rows: () => rows.map(copy),
    principals: () => principals.map(copyPrincipal),
    grants: () => grants.map((g) => ({ ...g })),
    credentials: () => credentials.map((c) => ({ ...c })),
    seedAgentGrant(grant: FakeAgentGrant) {
      grants.push({ ...grant });
    },
    seedAgentCredential(cred: FakeAgentCredential) {
      credentials.push({ ...cred });
    },
    failNext(
      op:
        | "findPerson"
        | "insertProvisioning"
        | "claimLease"
        | "markActive"
        | "findActiveForOwners"
        | "findAllForOwner"
        | "beginDeactivation"
        | "markDeactivated"
        | "takeResetSlot"
        | "clearResetSession"
        | "findSink"
        | "insertAgentProvisioning"
        | "findAgentPrincipalById"
        | "findAgentPrincipalsForOwner"
        | "insertAgentPrincipal"
        | "revokeAgentPrincipal"
        | "revokeAgentPrincipalsForOwner"
        | "revokeAgentGrants"
        | "revokeAgentDeliveryCredentials",
    ) {
      failNext = op;
    },
    /** Change a row directly, as another process (or a crash) would leave it. */
    patch(id: string, patch: Partial<MatrixAccountRow>) {
      Object.assign(rows.find((r) => r.id === id)!, patch);
    },
    patchPrincipal(id: string, patch: Partial<AgentPrincipalRow>) {
      Object.assign(principals.find((p) => p.id === id)!, patch);
    },
  };
}

export interface FakeAccount {
  password: string;
  admin: boolean;
  displayname?: string;
  creationTimeMs: number;
  devices: string[];
  deactivated?: boolean;
  suspended?: boolean;
  /** Devices that have uploaded device keys. */
  deviceKeys?: string[];
  /** Whether a cross-signing identity is published. */
  crossSigning?: boolean;
  erased?: boolean;
  /** Display names and last activity, by device id. */
  deviceInfo?: Record<string, { displayName?: string; lastSeenTs?: number }>;
}

/** A user-interactive-auth session as the fake homeserver keeps it. */
export interface FakeUiaSession {
  route: "signing_keys" | "other";
  /** The account whose password completed the stage, if any. */
  completedFor: string | null;
}

/** A homeserver whose accounts live in a map; every call is recorded. */
export function fakeHomeserver(serverName: string, clock: () => number = () => Date.now()) {
  const accounts = new Map<string, FakeAccount>();
  const rooms = new Map<string, Set<string>>();
  const tokens = new Map<string, { userId: string; deviceId: string }>();
  const calls: Array<{ op: string; args: unknown }> = [];
  const failures = new Map<string, HomeserverFailure>();
  let seq = 0;
  /** Runs after registration succeeds on the homeserver and before the answer leaves: a crash point. */
  let afterRegister: (() => Promise<void>) | null = null;
  const sessions = new Map<string, FakeUiaSession>();
  const adminId = `@bridgeadmin:${serverName}`;
  let adminCrossSigning = false;

  const failed = (op: string): { ok: false; failure: HomeserverFailure } | null => {
    const failure = failures.get(op);
    if (!failure) return null;
    failures.delete(op);
    return { ok: false, failure };
  };

  const homeserver: HomeserverAdmin = {
    async registerUser({ localpart, password, displayname }) {
      calls.push({ op: "registerUser", args: { localpart, ...(displayname !== undefined ? { displayname } : {}) } });
      const injected = failed("registerUser");
      if (injected) return injected;
      const userId = `@${localpart}:${serverName}`;
      if (accounts.has(userId)) return { ok: false, failure: { kind: "user_in_use" } };
      const deviceId = `REG${(seq += 1)}`;
      accounts.set(userId, {
        password,
        admin: false,
        ...(displayname !== undefined ? { displayname } : {}),
        creationTimeMs: clock(),
        devices: [deviceId],
      });
      const accessToken = `syt_reg_${seq}`;
      tokens.set(accessToken, { userId, deviceId });
      if (afterRegister) await afterRegister();
      return { ok: true, data: { userId, accessToken, deviceId } };
    },
    async logout(accessToken) {
      calls.push({ op: "logout", args: {} });
      const injected = failed("logout");
      if (injected) return injected;
      const session = tokens.get(accessToken);
      if (!session) return { ok: false, failure: { kind: "rejected", status: 401, errcode: "M_UNKNOWN_TOKEN" } };
      tokens.delete(accessToken);
      const account = accounts.get(session.userId)!;
      account.devices = account.devices.filter((d) => d !== session.deviceId);
      return { ok: true, data: null };
    },
    async getUser(userId): Promise<HomeserverResult<HomeserverUser>> {
      calls.push({ op: "getUser", args: { userId } });
      const injected = failed("getUser");
      if (injected) return injected;
      const account = accounts.get(userId);
      if (!account) return { ok: false, failure: { kind: "not_found" } };
      return {
        ok: true,
        data: {
          admin: account.admin,
          deactivated: account.deactivated ?? false,
          erased: false,
          locked: false,
          suspended: account.suspended ?? false,
          shadowBanned: false,
          isGuest: false,
          appserviceId: null,
          userType: null,
          creationTimeMs: account.creationTimeMs,
        },
      };
    },
    async listDevices(userId) {
      calls.push({ op: "listDevices", args: { userId } });
      const injected = failed("listDevices");
      if (injected) return injected;
      const account = accounts.get(userId);
      return account ? { ok: true, data: [...account.devices] } : { ok: false, failure: { kind: "not_found" } };
    },
    async deleteDevices(userId, deviceIds) {
      calls.push({ op: "deleteDevices", args: { userId, deviceIds } });
      const injected = failed("deleteDevices");
      if (injected) return injected;
      const account = accounts.get(userId);
      if (account) {
        // As Synapse does: the devices' tokens and device keys go with them.
        account.devices = account.devices.filter((d) => !deviceIds.includes(d));
        account.deviceKeys = (account.deviceKeys ?? []).filter((d) => !deviceIds.includes(d));
        for (const [token, session] of tokens) {
          if (session.userId === userId && deviceIds.includes(session.deviceId)) tokens.delete(token);
        }
      }
      return { ok: true, data: null };
    },
    async listDeviceDetails(userId) {
      calls.push({ op: "listDeviceDetails", args: { userId } });
      const injected = failed("listDeviceDetails");
      if (injected) return injected;
      const account = accounts.get(userId);
      if (!account) return { ok: false, failure: { kind: "not_found" } };
      return {
        ok: true,
        data: account.devices.map((deviceId) => ({
          deviceId,
          displayName: account.deviceInfo?.[deviceId]?.displayName ?? null,
          lastSeenTs: account.deviceInfo?.[deviceId]?.lastSeenTs ?? null,
        })),
      };
    },
    async setDisplayName(userId, displayname) {
      calls.push({ op: "setDisplayName", args: { userId, displayname } });
      const injected = failed("setDisplayName");
      if (injected) return injected;
      const account = accounts.get(userId);
      if (!account) return { ok: false, failure: { kind: "not_found" } };
      account.displayname = displayname;
      return { ok: true, data: null };
    },
    async deactivateUser(userId) {
      calls.push({ op: "deactivateUser", args: { userId } });
      const injected = failed("deactivateUser");
      if (injected) return injected;
      const account = accounts.get(userId);
      if (!account) return { ok: false, failure: { kind: "not_found" } };
      // As Synapse does with erase: devices, tokens and the password go.
      account.deactivated = true;
      account.erased = true;
      account.devices = [];
      account.password = "";
      for (const [token, session] of tokens) if (session.userId === userId) tokens.delete(token);
      return { ok: true, data: null };
    },
    async listRoomMembers(roomId) {
      calls.push({ op: "listRoomMembers", args: { roomId } });
      const injected = failed("listRoomMembers");
      if (injected) return injected;
      const members = rooms.get(roomId);
      if (!members) return { ok: false, failure: { kind: "not_found" } };
      return { ok: true, data: [...members] };
    },
    async adminUserId() {
      calls.push({ op: "adminUserId", args: {} });
      const injected = failed("adminUserId");
      if (injected) return injected;
      return { ok: true, data: adminId };
    },
    async ensureAdminCrossSigning(id) {
      calls.push({ op: "ensureAdminCrossSigning", args: { id } });
      const injected = failed("ensureAdminCrossSigning");
      if (injected) return injected;
      adminCrossSigning = true;
      return { ok: true, data: null };
    },
    async uiaPasswordStage({ adminUserId: requester, session, user }): Promise<HomeserverResult<UiaSessionState>> {
      // The password is never recorded in `calls`.
      calls.push({ op: "uiaPasswordStage", args: { requester, session, withPassword: Boolean(user), userId: user?.userId } });
      const injected = failed(user ? "uiaSubmit" : "uiaRead");
      if (injected) return injected;
      if (!adminCrossSigning) return { ok: true, data: "not_challenged" };
      const state = sessions.get(session);
      if (!state) return { ok: true, data: "unknown_session" };
      if (state.route !== "signing_keys") return { ok: true, data: "other_operation" };
      if (user) {
        const account = accounts.get(user.userId);
        if (!account || !account.password || account.password !== user.password) return { ok: true, data: "wrong_password" };
        state.completedFor = user.userId;
      }
      return { ok: true, data: state.completedFor ? "completed" : "open" };
    },
    async queryKeys(userId) {
      calls.push({ op: "queryKeys", args: { userId } });
      const injected = failed("queryKeys");
      if (injected) return injected;
      const account = accounts.get(userId);
      return {
        ok: true,
        data: { deviceKeyCount: account?.deviceKeys?.length ?? 0, crossSigning: account?.crossSigning ?? false },
      };
    },
  };

  return {
    homeserver,
    accounts,
    rooms,
    calls,
    sessions,
    /** The account's own client opens a session, as the homeserver's 401 answer to its key upload would. */
    openSession(id: string, route: FakeUiaSession["route"] = "signing_keys") {
      sessions.set(id, { route, completedFor: null });
    },
    count: (op: string) => calls.filter((c) => c.op === op).length,
    failNext(op: string, failure: HomeserverFailure) {
      failures.set(op, failure);
    },
    onAfterRegister(hook: (() => Promise<void>) | null) {
      afterRegister = hook;
    },
  };
}

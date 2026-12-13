// Agent principals in the chat identity bridge (Mission 21 S6, §C.1–C.2):
// each agent principal is its own Matrix user (`^a[a-z2-7]{20}$`, kind = 'agent')
// owned by a human user who holds an active `person` Matrix account.
//
// Invariants enforced here:
// - Agent accounts and person accounts live in strictly disjoint namespaces
//   (`a…` vs `p…`). `mintAgentLoginToken` refuses any non-agent row or `p…`
//   localpart, and never mints for a revoked principal, deactivated agent
//   account, or an owner whose `person` account is no longer active.
// - Agent Matrix accounts are registered with a fixed neutral display name
//   ("Agent", never user/agent free text and never the product name).
import crypto from "node:crypto";
import type { Db } from "../../lib/db";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import {
  bridge,
  homeserverFailure,
  UNAVAILABLE,
  type BridgeOverrides,
} from "./matrixIdentity.context";
import {
  AGENT_DISPLAY_NAME,
  AGENT_RUNTIMES,
  isAgentLocalpart,
  isPersonLocalpart,
  matrixUserId,
  newAgentLocalpart,
  newReauthPassword,
  type AgentPrincipalRow,
  type AgentRuntime,
  type MatrixAccountRow,
} from "./matrixIdentity.shared";
import { mintAgentJwtToken } from "./matrixIdentity.tokens";

const MAX_LOCALPART_ATTEMPTS = 5;
const AGENT_RUNTIME_SET = new Set<string>(AGENT_RUNTIMES);

export interface AgentPrincipalProvisioned {
  principal: AgentPrincipalRow;
  account: MatrixAccountRow;
  userId: string;
  localpart: string;
  homeserver: string;
  created: boolean;
}

export interface AgentLoginTokenResult {
  userId: string;
  localpart: string;
  homeserver: string;
  loginToken: string;
  expiresAt: string;
  principalId: string;
}

export interface AgentPrincipalOverrides extends BridgeOverrides {
  newId?: () => string;
  newLocalpart?: () => string;
  newPassword?: () => string;
}

function isValidRuntime(value: unknown): value is AgentRuntime {
  return typeof value === "string" && AGENT_RUNTIME_SET.has(value);
}

async function verifyActiveOwnerPersonAccount(
  b: NonNullable<ReturnType<typeof bridge>>,
  ownerUserId: string,
): Promise<ServiceResult<MatrixAccountRow>> {
  const ownerFound = await b.store.findPerson(ownerUserId, b.config.serverName);
  if (!ownerFound.ok) return internalFailure(ownerFound.error);
  const ownerAccount = ownerFound.data;
  if (!ownerAccount || ownerAccount.state === "provisioning") {
    return failure(
      "forbidden",
      "An active chat account is required to provision an agent principal.",
      "chat_account_not_active",
    );
  }
  if (ownerAccount.state === "conflict") {
    return failure(
      "conflict",
      "Chat cannot be set up for this account. Contact your administrator.",
      "chat_identity_blocked",
    );
  }
  if (ownerAccount.state !== "active") {
    return failure("forbidden", "Chat is closed for this account.", "chat_account_closed");
  }
  if (
    ownerAccount.kind !== "person" ||
    !isPersonLocalpart(ownerAccount.localpart) ||
    ownerAccount.owner_user_id !== ownerUserId
  ) {
    return internalFailure(new Error("owner matrix account row is not a valid person account"));
  }
  return ok(ownerAccount);
}

/**
 * Provision an agent principal (`kind = 'agent'`, `^a[a-z2-7]{20}$`) for an owner
 * with an active `person` Matrix account.
 *
 * For `runtime = 'private-agent'`, returns the owner's existing active
 * private-agent principal idempotently when one already exists on this home.
 * For `runtime = 'computer'`, creates a new computer principal.
 */
export async function provisionAgentPrincipal(
  db: Db,
  args: { ownerUserId: string; runtime: AgentRuntime },
  overrides: AgentPrincipalOverrides = {},
): Promise<ServiceResult<AgentPrincipalProvisioned>> {
  if (typeof args.ownerUserId !== "string" || !args.ownerUserId.trim()) {
    return failure("validation", "ownerUserId is required.", "invalid_owner_id");
  }
  if (!isValidRuntime(args.runtime)) {
    return failure("validation", "runtime must be 'private-agent' or 'computer'.", "invalid_runtime");
  }

  const b = bridge(db, overrides);
  if (!b) return UNAVAILABLE();

  const ownerCheck = await verifyActiveOwnerPersonAccount(b, args.ownerUserId);
  if (!ownerCheck.ok) return ownerCheck;

  if (args.runtime === "private-agent") {
    const existing = await b.store.findAgentPrincipalsForOwner(args.ownerUserId, {
      runtime: "private-agent",
      state: "active",
    });
    if (!existing.ok) return internalFailure(existing.error);
    for (const candidate of existing.data) {
      const accountFound = await b.store.findById(candidate.matrix_account_id);
      if (!accountFound.ok) return internalFailure(accountFound.error);
      const account = accountFound.data;
      if (!account || account.server_name !== b.config.serverName || account.state !== "active") continue;
      if (
        account.kind !== "agent" ||
        !isAgentLocalpart(account.localpart) ||
        account.owner_user_id !== args.ownerUserId
      ) {
        return internalFailure(new Error("agent principal is paired with a non-agent matrix account"));
      }
      return ok({
        principal: candidate,
        account,
        userId: matrixUserId(account.localpart, account.server_name),
        localpart: account.localpart,
        homeserver: account.server_name,
        created: false,
      });
    }
  }

  const newId = overrides.newId ?? crypto.randomUUID;
  const drawLocalpart = overrides.newLocalpart ?? newAgentLocalpart;
  const newPassword = overrides.newPassword ?? newReauthPassword;

  let provisioningRow: MatrixAccountRow | null = null;
  for (let attempt = 0; attempt < MAX_LOCALPART_ATTEMPTS; attempt += 1) {
    const localpart = drawLocalpart();
    if (!isAgentLocalpart(localpart)) {
      return internalFailure(new Error("agent principal requires an agent localpart"));
    }
    const inserted = await b.store.insertAgentProvisioning({
      id: newId(),
      ownerUserId: args.ownerUserId,
      serverName: b.config.serverName,
      localpart,
    });
    if (!inserted.ok) return internalFailure(inserted.error);
    if (inserted.data !== "duplicate") {
      provisioningRow = inserted.data;
      break;
    }
  }
  if (!provisioningRow) {
    return failure("conflict", "Could not allocate an agent chat identity. Try again.", "chat_identity_busy");
  }

  const started = b.now();
  const leaseMs = b.config.requestTimeoutMs * 5 + 5_000;
  const claimed = await b.store.claimLease(
    provisioningRow,
    started,
    new Date(started.getTime() + leaseMs),
  );
  if (!claimed.ok) return internalFailure(claimed.error);
  if (!claimed.data) {
    return failure("conflict", "Agent chat identity is being set up. Try again.", "chat_identity_busy");
  }
  const leased = claimed.data;
  const attempts = leased.provisioning_attempts;
  const userId = matrixUserId(leased.localpart, leased.server_name);

  const registered = await b.homeserver.registerUser({
    localpart: leased.localpart,
    password: newPassword(),
    displayname: AGENT_DISPLAY_NAME,
  });
  if (!registered.ok) {
    if (registered.failure.kind === "user_in_use") {
      const marked = await b.store.markConflict(leased.id, attempts, b.now());
      if (!marked.ok) {
        await b.store.releaseLease(leased.id, attempts, b.now());
        return internalFailure(marked.error);
      }
      b.log(
        "ALERT localpart collision: the homeserver already has an account at an agent localpart; refused, not adopted",
        { account_id: leased.id, owner_user_id: args.ownerUserId },
      );
      return failure(
        "conflict",
        "Agent chat identity could not be created. Contact your administrator.",
        "chat_identity_blocked",
      );
    }
    await b.store.releaseLease(leased.id, attempts, b.now());
    return homeserverFailure("register_agent", registered.failure);
  }

  if (registered.data.userId !== userId) {
    await b.store.releaseLease(leased.id, attempts, b.now());
    return homeserverFailure("register_agent", { kind: "invalid_response" });
  }

  const loggedOut = await b.homeserver.logout(registered.data.accessToken);
  if (!loggedOut.ok) {
    const deleted = await b.homeserver.deleteDevices(userId, [registered.data.deviceId]);
    if (!deleted.ok) {
      await b.store.releaseLease(leased.id, attempts, b.now());
      return homeserverFailure("delete_agent_registration_device", deleted.failure);
    }
  }

  const activated = await b.store.markActive(leased.id, attempts, true, b.now());
  if (!activated.ok) return internalFailure(activated.error);
  if (!activated.data) {
    return failure("conflict", "Agent chat identity could not be activated.", "chat_identity_busy");
  }
  const activeAccount = activated.data;

  const principalInsert = await b.store.insertAgentPrincipal({
    id: newId(),
    matrixAccountId: activeAccount.id,
    ownerUserId: args.ownerUserId,
    runtime: args.runtime,
  });
  if (!principalInsert.ok) return internalFailure(principalInsert.error);

  let principal: AgentPrincipalRow | null = null;
  if (principalInsert.data === "duplicate") {
    const existing = await b.store.findAgentPrincipalByAccountId(activeAccount.id);
    if (!existing.ok) return internalFailure(existing.error);
    principal = existing.data;
  } else {
    principal = principalInsert.data;
  }
  if (!principal) {
    return internalFailure(new Error("agent principal row could not be created"));
  }

  await b.audit({
    userId: args.ownerUserId,
    action: "agent.principal.created",
    surface: "agent-threads",
    detail: {
      principalId: principal.id,
      matrixAccountId: activeAccount.id,
      runtime: args.runtime,
    },
  });

  return ok({
    principal,
    account: activeAccount,
    userId,
    localpart: activeAccount.localpart,
    homeserver: activeAccount.server_name,
    created: true,
  });
}

/**
 * Get the owner's active `private-agent` principal (or provision one),
 * or provision a new `computer` principal.
 */
export async function getOrCreateAgentPrincipal(
  db: Db,
  args: { ownerUserId: string; runtime?: AgentRuntime },
  overrides: AgentPrincipalOverrides = {},
): Promise<ServiceResult<AgentPrincipalProvisioned>> {
  return provisionAgentPrincipal(
    db,
    { ownerUserId: args.ownerUserId, runtime: args.runtime ?? "private-agent" },
    overrides,
  );
}

/**
 * Mint a short-lived ES256 Matrix login token strictly for an active agent
 * principal's `@a…:home` account whose owner still has an active `person`
 * Matrix account. Refuses `person`/`reset_sink` accounts, `p…` localparts,
 * revoked principals, deactivated agent accounts, and inactive/deleted owners.
 */
export async function mintAgentLoginToken(
  db: Db,
  args: { principalId: string; ownerUserId?: string },
  overrides: BridgeOverrides = {},
): Promise<ServiceResult<AgentLoginTokenResult>> {
  const b = bridge(db, overrides);
  if (!b) return UNAVAILABLE();

  if (typeof args.principalId !== "string" || !args.principalId.trim()) {
    return failure("validation", "principalId is required.", "invalid_principal_id");
  }

  const principalFound = await b.store.findAgentPrincipalById(args.principalId);
  if (!principalFound.ok) return internalFailure(principalFound.error);
  const principal = principalFound.data;
  if (!principal) {
    return failure("not_found", "Agent principal not found.", "agent_principal_not_found");
  }
  if (args.ownerUserId !== undefined && principal.owner_user_id !== args.ownerUserId) {
    return failure("not_found", "Agent principal not found.", "agent_principal_not_found");
  }
  if (principal.state !== "active") {
    return failure("forbidden", "Agent principal has been revoked.", "agent_principal_revoked");
  }

  const accountFound = await b.store.findById(principal.matrix_account_id);
  if (!accountFound.ok) return internalFailure(accountFound.error);
  const account = accountFound.data;
  if (!account) {
    return failure("not_found", "Agent Matrix account not found.", "agent_account_not_found");
  }
  if (account.kind !== "agent" || !isAgentLocalpart(account.localpart)) {
    return failure(
      "forbidden",
      "Account is not a valid agent principal.",
      "invalid_agent_account",
    );
  }
  if (account.owner_user_id !== principal.owner_user_id) {
    return internalFailure(new Error("agent principal owner mismatch"));
  }
  if (account.server_name !== b.config.serverName) {
    return failure(
      "conflict",
      "Agent principal belongs to another homeserver.",
      "chat_identity_unconfigured",
    );
  }
  if (account.state !== "active") {
    return failure("forbidden", "Agent Matrix account is not active.", "chat_account_closed");
  }

  // An offboarded or deleted owner's agent must never be able to mint a login token.
  const ownerFound = await b.store.findPerson(principal.owner_user_id, b.config.serverName);
  if (!ownerFound.ok) return internalFailure(ownerFound.error);
  const ownerAccount = ownerFound.data;
  if (
    !ownerAccount ||
    ownerAccount.kind !== "person" ||
    !isPersonLocalpart(ownerAccount.localpart) ||
    ownerAccount.state !== "active"
  ) {
    return failure(
      "forbidden",
      "Owner does not have an active chat account.",
      "owner_chat_account_inactive",
    );
  }

  const nowSeconds = Math.floor(b.now().getTime() / 1000);
  const { token, claims } = mintAgentJwtToken({
    localpart: account.localpart,
    serverName: account.server_name,
    issuer: b.config.loginIssuer,
    signingKey: b.config.loginSigningKey,
    now: nowSeconds,
  });

  return ok({
    userId: matrixUserId(account.localpart, account.server_name),
    localpart: account.localpart,
    homeserver: account.server_name,
    loginToken: token,
    expiresAt: new Date(claims.exp * 1000).toISOString(),
    principalId: principal.id,
  });
}

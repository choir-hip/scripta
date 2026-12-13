// Provisioning: make sure the signed-in person has exactly one Matrix account
// on this install's home, created by the bridge with the bridge's chosen
// properties, before any login token is minted for it.
//
// The state machine (public.matrix_accounts.state):
//
//   (no row) --insert--> provisioning --register + logout--> active
//                             |   \--found a foreign account--> conflict
//                             \--homeserver failed: lease released, stays provisioning
//
// 1. No row: insert one in `provisioning` with a fresh random localpart (and,
//    under the identity-reset default, the encrypted re-authentication
//    password, so every later attempt registers with the SAME password). The
//    unique index (owner_user_id, server_name) admits one row; a request that
//    loses the insert race re-reads the winner's row.
// 2. `provisioning`: take the lease (a compare-and-set on state, attempt
//    counter and lease expiry), so one request registers at a time; others
//    wait briefly for the row to become active, then answer "busy".
// 3. Register through the shared-secret API: not an admin, the random
//    re-authentication-only password. Then log out the device registration
//    always creates (admin device deletion if the logout fails).
// 4. Mark the row `active` (compare-and-set again).
//
// Crash between "registered on the homeserver" and "recorded active": the row
// stays `provisioning` with its localpart; when the lease runs out the next
// request registers again and gets M_USER_IN_USE. The bridge then adopts the
// existing account only if ALL of these hold:
//   - not an admin, deactivated, erased, locked, suspended, shadow-banned, a
//     guest, an application-service or a typed user;
//   - created no earlier than the row (5 s clock tolerance): the localpart is
//     random and known to no one before the row existed;
//   - at most one device (what the bridge's own registration leaves);
//   - NO published keys at all, neither device keys nor a cross-signing
//     identity, read both before that device is deleted (deletion takes a
//     device's keys with it) and after (no session is left to add any). An
//     account the bridge registered has never had any.
// Anything else goes to `conflict`: refused, never adopted, logged as an
// alert, never minted for. An operator resolves it (docs/matrix-identity.md).
//
// What cannot be checked: that the account has the bridge's password.
// Synapse offers no password check without a session of the account (every
// user-interactive password stage needs an access token, i.e. a sign-in,
// which creates a device, or the admin "log in as user" token, which the
// bridge never uses), and its admin API does not say whether a password is
// set. So an account made by token login AFTER the row, by someone who can
// read this database AND holds the login signing key, and left without keys,
// is indistinguishable from the bridge's own and is adopted. Therefore an
// adopted account never keeps a stored re-authentication password: the
// bridge cannot prove it is the account's, and a reset that silently fails
// is worse than one that is plainly unavailable. Such an account has the
// no-reset path (D-IDENTITY-RESET "off") from then on. The intruder's device
// and token are deleted before adoption, and no identity of theirs survives
// the key check; a key holder can still sign in afterwards, as with any
// account (design §3.1, §4.1).
import crypto from "node:crypto";
import { safeError } from "../../lib/safeError";
import type { IdentityResetMode } from "../../lib/matrixIdentityConfig";
import {
  describeHomeserverFailure,
  type HomeserverAdmin,
  type HomeserverFailure,
  type HomeserverUser,
} from "./matrixIdentity.homeserver";
import { openReauthSecret, sealReauthSecret, type SealedSecret, type SecretBinding } from "./matrixIdentity.secrets";
import {
  isPersonLocalpart,
  matrixUserId,
  newPersonLocalpart,
  newReauthPassword,
  secretBinding,
  type MatrixAccountRow,
} from "./matrixIdentity.shared";
import type { AccountStore } from "./matrixIdentity.store";

export type ProvisionFailure =
  | { kind: "busy" }
  | { kind: "homeserver"; failure: HomeserverFailure }
  | { kind: "conflict" }
  | { kind: "closed" }
  | { kind: "error"; error: unknown };

export type ProvisionResult = { ok: true; data: MatrixAccountRow } | { ok: false; failure: ProvisionFailure };

export interface ProvisionDeps {
  store: AccountStore;
  homeserver: HomeserverAdmin;
  serverName: string;
  identityReset: IdentityResetMode;
  reauthEncryptionSecret: string | null;
  /** How long one provisioning attempt may hold the row. */
  leaseMs: number;
  /** How long a request that finds another one provisioning waits for it. */
  waitMs?: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  newId?: () => string;
  newLocalpart?: () => string;
  newPassword?: () => string;
  log?: (message: string, fields: Record<string, unknown>) => void;
}

/** Tolerated difference between this database's clock and the homeserver's. */
export const CLOCK_SKEW_MS = 5_000;
const MAX_ROUNDS = 6;
const POLL_MS = 200;

const defaultLog = (message: string, fields: Record<string, unknown>) =>
  console.error(`[matrix-identity] ${message}`, fields);

function binding(row: Pick<MatrixAccountRow, "id" | "owner_user_id" | "server_name" | "localpart">): SecretBinding {
  return secretBinding(row);
}

/** Could this existing account only be the one an earlier attempt of ours registered? */
export function adoptableAfterInterruptedAttempt(user: HomeserverUser, row: Pick<MatrixAccountRow, "created_at">): boolean {
  if (user.admin || user.deactivated || user.erased || user.locked || user.suspended || user.shadowBanned || user.isGuest) {
    return false;
  }
  if (user.appserviceId !== null || user.userType !== null) return false;
  if (user.creationTimeMs === null) return false;
  const rowCreated = Date.parse(row.created_at);
  if (!Number.isFinite(rowCreated)) return false;
  return user.creationTimeMs >= rowCreated - CLOCK_SKEW_MS;
}

export async function ensureAccount(deps: ProvisionDeps, ownerUserId: string): Promise<ProvisionResult> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = deps.log ?? defaultLog;
  const waitMs = deps.waitMs ?? 5_000;
  const { store, homeserver, serverName } = deps;
  const keepSecret = deps.identityReset === "allowed" && Boolean(deps.reauthEncryptionSecret);
  let waited = 0;

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const found = await store.findPerson(ownerUserId, serverName);
    if (!found.ok) return { ok: false, failure: { kind: "error", error: found.error } };
    let row = found.data;
    if (row && (row.kind !== "person" || !isPersonLocalpart(row.localpart))) {
      return { ok: false, failure: { kind: "error", error: new Error("matrix account row is not a person account") } };
    }

    if (!row) {
      const id = (deps.newId ?? crypto.randomUUID)();
      const localpart = (deps.newLocalpart ?? newPersonLocalpart)();
      const sealed: SealedSecret | null = keepSecret
        ? sealReauthSecret(
            deps.reauthEncryptionSecret!,
            (deps.newPassword ?? newReauthPassword)(),
            binding({ id, owner_user_id: ownerUserId, server_name: serverName, localpart }),
          )
        : null;
      const inserted = await store.insertProvisioning({ id, ownerUserId, serverName, localpart, sealed });
      if (!inserted.ok) return { ok: false, failure: { kind: "error", error: inserted.error } };
      // A concurrent first request won the insert (or, vanishingly rarely,
      // the random localpart was taken): read again and go on from there.
      if (inserted.data === "duplicate") continue;
      row = inserted.data;
    }

    if (row.state === "active") return { ok: true, data: row };
    if (row.state === "conflict") return { ok: false, failure: { kind: "conflict" } };
    if (row.state === "deactivating" || row.state === "deactivated") return { ok: false, failure: { kind: "closed" } };

    const started = now();
    const claimed = await store.claimLease(row, started, new Date(started.getTime() + deps.leaseMs));
    if (!claimed.ok) return { ok: false, failure: { kind: "error", error: claimed.error } };
    if (!claimed.data) {
      // Another request holds the lease: give it a moment to finish.
      if (waited >= waitMs) return { ok: false, failure: { kind: "busy" } };
      await sleep(POLL_MS);
      waited += POLL_MS;
      round -= 1; // waiting is not a retry
      continue;
    }
    const outcome = await attempt(deps, claimed.data, keepSecret, now, log);
    if (outcome === "retry") continue;
    return outcome;
  }
  return { ok: false, failure: { kind: "busy" } };
}

async function attempt(
  deps: ProvisionDeps,
  row: MatrixAccountRow,
  keepSecret: boolean,
  now: () => Date,
  log: (message: string, fields: Record<string, unknown>) => void,
): Promise<ProvisionResult | "retry"> {
  const { store, homeserver } = deps;
  const attempts = row.provisioning_attempts;
  const userId = matrixUserId(row.localpart, row.server_name);
  const ids = { account_id: row.id, attempt: attempts };

  const giveBack = async (failure: ProvisionFailure): Promise<ProvisionResult> => {
    const released = await store.releaseLease(row.id, attempts, now());
    if (!released.ok) log("could not release the provisioning lease", { ...ids, ...safeError(released.error) });
    return { ok: false, failure };
  };
  const homeserverDown = (failure: HomeserverFailure, step: string) => {
    log("homeserver call failed during provisioning", { ...ids, step, ...describeHomeserverFailure(failure) });
    return giveBack({ kind: "homeserver", failure });
  };

  // The password this attempt registers with. Under the reset default it is
  // the one sealed into the row at insert, so a retry after a crash uses the
  // same one; in no-reset mode it is fresh and dropped when this returns.
  let password: string | null = null;
  if (keepSecret) {
    // The sealed password every attempt on this row registers with.
    password = openReauthSecret(deps.reauthEncryptionSecret!, row, binding(row));
    if (password === null && row.reauth_secret_ciphertext) {
      // Present but unreadable: the encryption secret changed. Do not
      // overwrite it and do not register with something else.
      log("stored re-authentication secret does not decrypt", ids);
      return giveBack({ kind: "error", error: new Error("re-authentication secret does not decrypt") });
    } else if (password === null) {
      password = (deps.newPassword ?? newReauthPassword)();
      const stored = await store.storeSecret(
        row.id,
        attempts,
        sealReauthSecret(deps.reauthEncryptionSecret!, password, binding(row)),
        now(),
      );
      if (!stored.ok) return giveBack({ kind: "error", error: stored.error });
      if (!stored.data) return "retry";
    }
  } else {
    password = (deps.newPassword ?? newReauthPassword)();
  }

  const registered = await homeserver.registerUser({ localpart: row.localpart, password });
  password = null;

  if (registered.ok) {
    if (registered.data.userId !== userId) {
      log("registration answered for another user id", ids);
      return giveBack({ kind: "homeserver", failure: { kind: "invalid_response" } });
    }
    // Registration always creates a device and a token; neither may linger.
    const loggedOut = await homeserver.logout(registered.data.accessToken);
    if (!loggedOut.ok) {
      const deleted = await homeserver.deleteDevices(userId, [registered.data.deviceId]);
      if (!deleted.ok) return homeserverDown(deleted.failure, "delete_registration_device");
    }
    return activate(store, row, !keepSecret, now);
  }

  if (registered.failure.kind !== "user_in_use") return homeserverDown(registered.failure, "register");

  // The localpart is taken. Ours from an interrupted attempt, or not?
  const refuse = async (): Promise<ProvisionResult | "retry"> => {
    const marked = await store.markConflict(row.id, attempts, now());
    if (!marked.ok) return giveBack({ kind: "error", error: marked.error });
    if (!marked.data) return "retry";
    // ALERT: ids only. An operator must look before anything else happens.
    log("ALERT localpart collision: the homeserver already has an account the bridge did not create; refused, not adopted", {
      ...ids,
      owner_user_id: row.owner_user_id,
    });
    return { ok: false, failure: { kind: "conflict" } };
  };

  const existing = await homeserver.getUser(userId);
  if (!existing.ok) return homeserverDown(existing.failure, "lookup_user");
  if (!adoptableAfterInterruptedAttempt(existing.data, row)) return refuse();
  const listed = await homeserver.listDevices(userId);
  if (!listed.ok) return homeserverDown(listed.failure, "list_devices");
  // Ours has at most the registration device; another one means someone signed in.
  if (listed.data.length > 1) return refuse();
  // Keys are read twice. Before the deletion, because deleting a device
  // deletes its device keys too: a device that uploaded keys must be seen
  // while it still exists. After it, because until then a live session could
  // still publish keys; once the device is gone none is left to.
  const hasKeys = async (step: string): Promise<boolean | HomeserverFailure> => {
    const keys = await homeserver.queryKeys(userId);
    if (!keys.ok) {
      log("homeserver call failed during provisioning", { ...ids, step, ...describeHomeserverFailure(keys.failure) });
      return keys.failure;
    }
    return keys.data.deviceKeyCount > 0 || keys.data.crossSigning;
  };
  const before = await hasKeys("query_keys");
  if (typeof before === "object") return giveBack({ kind: "homeserver", failure: before });
  if (before) return refuse();
  const deleted = await homeserver.deleteDevices(userId, listed.data);
  if (!deleted.ok) return homeserverDown(deleted.failure, "delete_registration_device");
  const after = await hasKeys("query_keys_after_delete");
  if (typeof after === "object") return giveBack({ kind: "homeserver", failure: after });
  if (after) return refuse();
  log("recovered an interrupted provisioning attempt; the stored re-authentication password is dropped", ids);
  return activate(store, row, true, now);
}

async function activate(
  store: AccountStore,
  row: MatrixAccountRow,
  clearSecret: boolean,
  now: () => Date,
): Promise<ProvisionResult | "retry"> {
  const active = await store.markActive(row.id, row.provisioning_attempts, clearSecret, now());
  if (!active.ok) return { ok: false, failure: { kind: "error", error: active.error } };
  return active.data ? { ok: true, data: active.data } : "retry";
}

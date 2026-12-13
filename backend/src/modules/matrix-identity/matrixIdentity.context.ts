// What every bridge operation starts from: the configuration (or "switched
// off"), the homeserver client built from it, the account table, and the
// caller's own active account. Shared by the module's topic files; not
// exported through the facade.
import type { Db } from "../../lib/db";
import { insertAuditEvent, recordAudit, type AuditEventInput } from "../../lib/audit";
import { matrixIdentityConfiguration, type MatrixIdentityConfig } from "../../lib/matrixIdentityConfig";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import {
  createHomeserverAdmin,
  describeHomeserverFailure,
  type HomeserverAdmin,
  type HomeserverFailure,
} from "./matrixIdentity.homeserver";
import { isPersonLocalpart, type MatrixAccountRow } from "./matrixIdentity.shared";
import { dbAccountStore, type AccountStore, type StoreResult } from "./matrixIdentity.store";

/** The bridge's configuration, or null while it is switched off or not fully configured (inert). */
export function readyMatrixIdentityConfig(env: NodeJS.ProcessEnv = process.env): MatrixIdentityConfig | null {
  const configuration = matrixIdentityConfiguration(env);
  return configuration.status === "ready" ? configuration.config : null;
}

export function homeserverFor(config: MatrixIdentityConfig): HomeserverAdmin {
  return createHomeserverAdmin({
    baseUrl: config.homeserverUrl,
    registrationSharedSecret: config.registrationSharedSecret,
    adminAccessToken: config.adminAccessToken,
    timeoutMs: config.requestTimeoutMs,
  });
}

/** Test seams; production builds everything from the configuration. */
export interface BridgeOverrides {
  homeserver?: HomeserverAdmin;
  store?: AccountStore;
  config?: MatrixIdentityConfig | null;
  now?: () => Date;
  audit?: (event: AuditEventInput) => Promise<void>;
  log?: (message: string, fields: Record<string, unknown>) => void;
  /** When the person's sign-in credentials last changed (public.auth_latest_credential_change). */
  credentialChangedAt?: (userId: string) => Promise<StoreResult<Date | null>>;
}

export interface Bridge {
  config: MatrixIdentityConfig;
  store: AccountStore;
  homeserver: HomeserverAdmin;
  now: () => Date;
  /** Records an event; never throws (lib/audit recordAudit). */
  audit: (event: AuditEventInput) => Promise<void>;
  /** Records an event or throws: for a step that must not happen unrecorded. */
  auditRequired: (event: AuditEventInput) => Promise<void>;
  log: (message: string, fields: Record<string, unknown>) => void;
  credentialChangedAt: (userId: string) => Promise<StoreResult<Date | null>>;
}

export const UNAVAILABLE = () =>
  failure("not_found", "Chat sign-in is not available on this server.", "chat_identity_unavailable");

const defaultLog = (message: string, fields: Record<string, unknown>) =>
  console.error(`[matrix-identity] ${message}`, fields);

/** The bridge, or null while it is switched off (callers answer UNAVAILABLE, or do nothing). */
export function bridge(db: Db, overrides: BridgeOverrides = {}): Bridge | null {
  const config = overrides.config === undefined ? readyMatrixIdentityConfig() : overrides.config;
  if (!config) return null;
  return {
    config,
    store: overrides.store ?? dbAccountStore(db),
    homeserver: overrides.homeserver ?? homeserverFor(config),
    now: overrides.now ?? (() => new Date()),
    audit: async (event) => {
      try {
        await (overrides.audit ?? ((e: AuditEventInput) => recordAudit(db, e)))(event);
      } catch {
        // recordAudit never throws; a test seam that does must not either here.
      }
    },
    auditRequired: overrides.audit ?? ((event) => insertAuditEvent(db, event)),
    log: overrides.log ?? defaultLog,
    credentialChangedAt: overrides.credentialChangedAt ?? ((userId) => latestCredentialChange(db, userId)),
  };
}

/**
 * When this person's password or sign-in methods last changed, as GoTrue
 * recorded it, through the narrow security-definer function
 * public.auth_latest_credential_change (service role only; it returns one
 * time and nothing else). Null when nothing has changed since sign-up.
 */
async function latestCredentialChange(db: Db, userId: string): Promise<StoreResult<Date | null>> {
  const { data, error } = await db.rpc("auth_latest_credential_change", { p_user_id: userId });
  if (error) return { ok: false, error };
  if (data === null || data === undefined) return { ok: true, data: null };
  const at = new Date(data as string | Date);
  if (Number.isNaN(at.getTime())) return { ok: false, error: new Error("unexpected answer from auth_latest_credential_change") };
  return { ok: true, data: at };
}

export const RECENT_CREDENTIAL_CHANGE = "recent_credential_change";

/**
 * The cooling-off rule. Removing chat devices and resetting a chat identity
 * are refused for `credentialChangeCooldownHours` (default 24) after the
 * person's password or sign-in methods changed: a stolen session can change
 * the password, or enrol its own second factor, and then pass the fresh
 * sign-in check with the new credentials; this makes it wait a day first,
 * while the person can notice the change emails and act. Fails closed: when
 * the time cannot be read, the action is refused as an internal error.
 */
export async function credentialCooldown(b: Bridge, userId: string): Promise<ServiceResult<null>> {
  const changed = await b.credentialChangedAt(userId);
  if (!changed.ok) return internalFailure(changed.error);
  if (changed.data === null) return ok(null);
  const until = changed.data.getTime() + b.config.credentialChangeCooldownHours * 3_600_000;
  if (b.now().getTime() < until) {
    return failure(
      "forbidden",
      "For your safety, this is unavailable for a while after your password or sign-in methods change.",
      RECENT_CREDENTIAL_CHANGE,
    );
  }
  return ok(null);
}

export const describeFailure = (failure: HomeserverFailure) =>
  Object.entries(describeHomeserverFailure(failure))
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");

/**
 * A homeserver failure as a generic 500: the client gets the standard body,
 * the error report gets the step, kind and status only, never the
 * homeserver's text.
 */
export function homeserverFailure(step: string, why: HomeserverFailure): ServiceResult<never> {
  return internalFailure(new Error(`homeserver call failed: step=${step} ${describeFailure(why)}`));
}

/**
 * The caller's own active person account on this home. Every route that acts
 * on an account resolves it here, from the signed-in caller's id only; no
 * request ever names an account.
 */
export async function activeAccountOf(bridgeState: Bridge, userId: string): Promise<ServiceResult<MatrixAccountRow>> {
  const found = await bridgeState.store.findPerson(userId, bridgeState.config.serverName);
  if (!found.ok) return internalFailure(found.error);
  const row = found.data;
  if (!row || row.state === "provisioning") {
    return failure("not_found", "No chat account has been set up for this account yet.", "chat_account_not_found");
  }
  if (row.state === "conflict") {
    return failure("conflict", "Chat cannot be set up for this account. Contact your administrator.", "chat_identity_blocked");
  }
  if (row.state !== "active") return failure("forbidden", "Chat is closed for this account.", "chat_account_closed");
  if (
    row.kind !== "person" ||
    row.owner_user_id !== userId ||
    row.server_name !== bridgeState.config.serverName ||
    !isPersonLocalpart(row.localpart)
  ) {
    return internalFailure(new Error("matrix account row does not belong to the caller"));
  }
  return ok(row);
}

/**
 * The caller's network, coarsened for the audit log: an IPv4 address to its
 * /24, an IPv6 address to its /48. Never the full address.
 */
export function coarseNetwork(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/i.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (ip.includes(":")) {
    const [head] = ip.split("::");
    const groups = head.split(":").filter(Boolean);
    while (groups.length < 3) groups.push("0");
    return `${groups.slice(0, 3).join(":")}::/48`;
  }
  return null;
}

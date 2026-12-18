// The two things a signed-in person's browser asks the bridge for: whether
// chat sign-in is available (and their account's state), and a session —
// their Matrix account made sure of, plus a freshly minted 60 s login token
// for THAT account's recorded localpart. The browser posts the token to the
// homeserver's /login itself; the bridge never proxies a login or any Matrix
// traffic and never holds the person's Matrix access token.
import type { MatrixAccountResponse, MatrixSessionResponse } from "@mike/contracts";
import type { Db } from "../../lib/db";
import type { MatrixIdentityConfig } from "../../lib/matrixIdentityConfig";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import { describeFailure, homeserverFor, readyMatrixIdentityConfig, UNAVAILABLE } from "./matrixIdentity.context";
import type { HomeserverAdmin } from "./matrixIdentity.homeserver";
import { ensureAccount, type ProvisionDeps } from "./matrixIdentity.provision";
import { isPersonLocalpart, matrixUserId } from "./matrixIdentity.shared";
import { dbAccountStore, type AccountStore } from "./matrixIdentity.store";
import { dbHandleStore, type HandleStore } from "./matrixIdentity.handleStore";
import { LOGIN_TOKEN_TTL_SECONDS, mintLoginToken } from "./matrixIdentity.tokens";

export { readyMatrixIdentityConfig };

export interface SessionOverrides {
  /** Tests substitute the homeserver client; production builds it from the configuration. */
  homeserver?: HomeserverAdmin;
  store?: AccountStore;
  handles?: HandleStore;
  config?: MatrixIdentityConfig | null;
  provision?: Partial<Omit<ProvisionDeps, "store" | "homeserver">>;
}

/** GET: never provisions, never mints. */
export async function getMatrixAccount(
  db: Db,
  args: { userId: string },
  overrides: Pick<SessionOverrides, "config" | "store"> = {},
): Promise<ServiceResult<MatrixAccountResponse>> {
  const config = overrides.config === undefined ? readyMatrixIdentityConfig() : overrides.config;
  if (!config) return ok({ enabled: false });
  const found = await (overrides.store ?? dbAccountStore(db)).findPerson(args.userId, config.serverName);
  if (!found.ok) return internalFailure(found.error);
  const row = found.data;
  if (row && (row.kind !== "person" || !isPersonLocalpart(row.localpart))) {
    return internalFailure(new Error("matrix account row is not a person account"));
  }
  const state: Extract<MatrixAccountResponse, { enabled: true }>["state"] = !row
    ? "none"
    : row.state === "active"
      ? "active"
      : row.state === "provisioning"
        ? "provisioning"
        : "unavailable";
  return ok({
    enabled: true,
    server_name: config.serverName,
    homeserver_base_url: config.homeserverPublicUrl,
    user_id: row && row.state === "active" ? matrixUserId(row.localpart, row.server_name) : null,
    state,
  });
}

/** POST: make sure the caller's account exists, then mint a login token for it. */
export async function createMatrixSession(
  db: Db,
  args: { userId: string; emailConfirmed: boolean },
  overrides: SessionOverrides = {},
): Promise<ServiceResult<MatrixSessionResponse>> {
  const config = overrides.config === undefined ? readyMatrixIdentityConfig() : overrides.config;
  if (!config) return UNAVAILABLE();
  if (!args.emailConfirmed) {
    return failure("forbidden", "Confirm your email address before using chat.", "email_unconfirmed");
  }

  const store = overrides.store ?? dbAccountStore(db);
  const existing = await store.findPerson(args.userId, config.serverName);
  if (!existing.ok) return internalFailure(existing.error);
  const wasActive = existing.data?.state === "active";
  const provisioned = await ensureAccount(
    {
      store,
      homeserver: overrides.homeserver ?? homeserverFor(config),
      serverName: config.serverName,
      identityReset: config.identityReset,
      reauthEncryptionSecret: config.reauthEncryptionSecret,
      // One attempt is at most five homeserver calls, each with its own deadline.
      leaseMs: config.requestTimeoutMs * 5 + 5_000,
      ...overrides.provision,
    },
    args.userId,
  );
  if (!provisioned.ok) {
    const why = provisioned.failure;
    switch (why.kind) {
      case "busy":
        return failure("conflict", "Chat is being set up. Try again in a moment.", "chat_identity_busy");
      case "homeserver":
        // A generic 500 through sendInternalError: the client gets the
        // standard body and request id, the error report gets the failure's
        // kind and status only, never the homeserver's text.
        return internalFailure(new Error(`homeserver call failed: ${describeFailure(why.failure)}`));
      case "conflict":
        return failure(
          "conflict",
          "Chat cannot be set up for this account. Contact your administrator.",
          "chat_identity_blocked",
        );
      case "closed":
        return failure("forbidden", "Chat is closed for this account.", "chat_account_closed");
      default:
        return internalFailure(why.error);
    }
  }

  // The token names the localpart recorded for THIS caller's row, and
  // nothing a request carried. The row's owner and kind are re-checked here
  // as well: no login token is ever minted for the reset sink.
  const row = provisioned.data;
  if (
    row.kind !== "person" ||
    row.owner_user_id !== args.userId ||
    row.server_name !== config.serverName ||
    !isPersonLocalpart(row.localpart)
  ) {
    return internalFailure(new Error("matrix account row does not belong to the caller"));
  }
  // A first-run handle is chosen before the Matrix account exists, so sync it
  // as the display name when provisioning first makes the account active. A
  // later session must not overwrite a display name the person set afterwards.
  if (!wasActive) {
    const handleStore =
      overrides.handles ??
      (typeof (db as { from?: unknown }).from === "function" ? dbHandleStore(db) : null);
    if (handleStore) {
      const handle = await handleStore.findActiveByOwner(args.userId, config.serverName);
      if (handle.ok && handle.data?.handle) {
        const hs = overrides.homeserver ?? homeserverFor(config);
        await hs.setDisplayName(matrixUserId(row.localpart, row.server_name), handle.data.handle);
      }
    }
  }
  const { token } = mintLoginToken({
    localpart: row.localpart,
    serverName: config.serverName,
    issuer: config.loginIssuer,
    signingKey: config.loginSigningKey,
  });
  return ok({
    homeserver_base_url: config.homeserverPublicUrl,
    server_name: config.serverName,
    user_id: matrixUserId(row.localpart, config.serverName),
    login_token: token,
    expires_in: LOGIN_TOKEN_TTL_SECONDS,
  });
}

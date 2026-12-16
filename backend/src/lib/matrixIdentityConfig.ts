// Configuration of the chat identity bridge (modules/matrix-identity): where
// this install's Matrix homeserver is, and the credentials the bridge holds
// for it. Read here, in the kernel, so the boot check in runtimeConfig can
// refuse a half-configured bridge the operator switched on; the module reads
// the same function at request time.
//
// The bridge is OFF unless MATRIX_IDENTITY_ENABLED=true. Switched on, every
// required setting must be present and valid, or startup fails (and, should
// the process somehow run, the routes stay inert).
//
// Secrets, all equally sensitive (docs/matrix-identity.md, "What the bridge
// holds"): the registration shared secret and the admin token reach every
// account on the home; so does the login signing key, because Synapse's
// token login signs in as ANY local account (a server admin included) and
// creates an account for any free name. None of them is ever logged or sent
// to a browser. Only the server name and the public homeserver URL are.
import crypto from "node:crypto";
import { BRAND } from "./brand";

export type IdentityResetMode = "allowed" | "off";

export interface MatrixIdentityConfig {
  /** The home's server name: the part after the colon of every user id. */
  serverName: string;
  /** How this process reaches the homeserver (client and admin API). Never sent to a browser. */
  homeserverUrl: string;
  /** How a browser reaches the homeserver's client API. */
  homeserverPublicUrl: string;
  registrationSharedSecret: string;
  adminAccessToken: string;
  /** EdDSA (Ed25519) private key that signs login tokens; the home holds its public half. */
  loginSigningKey: crypto.KeyObject;
  /** The `iss` claim; the home's jwt_config.issuer. Name-neutral. */
  loginIssuer: string;
  /**
   * Decision D-IDENTITY-RESET. "allowed" (the default): the re-authentication
   * password is kept, encrypted, for the identity-reset flow. "off" (no-reset
   * mode): it is generated, used once for registration and discarded.
   */
  identityReset: IdentityResetMode;
  /** AES-256-GCM key material for the stored re-authentication password ("allowed" only). */
  reauthEncryptionSecret: string | null;
  /** Deadline for one homeserver request. */
  requestTimeoutMs: number;
  /**
   * How long after a password or sign-in-method change the destructive chat
   * routes (removing devices, identity reset) are refused, in hours.
   * MATRIX_CREDENTIAL_CHANGE_COOLDOWN_HOURS, default 24, clamped to 1-720.
   */
  credentialChangeCooldownHours: number;
}

export type MatrixIdentityConfiguration =
  | { status: "disabled" }
  | { status: "invalid"; errors: string[] }
  | { status: "ready"; config: MatrixIdentityConfig };

const SERVER_NAME =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?$/;
const ISSUER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const MIN_SECRET_LENGTH = 32;

function value(env: NodeJS.ProcessEnv, name: string): string {
  return env[name]?.trim() ?? "";
}

/** 127.0.0.0/8, ::1 and localhost: traffic that never leaves the machine. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function httpUrl(raw: string, name: string, errors: string[], production: boolean, mustBeHttps: boolean): string {
  if (!raw) {
    errors.push(`${name} is required`);
    return "";
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      errors.push(`${name} must use http or https`);
      return "";
    }
    if (production && mustBeHttps && url.protocol !== "https:") {
      errors.push(`${name} must use https in production`);
      return "";
    }
    if (url.username || url.password || url.search || url.hash) {
      errors.push(`${name} must be a plain base URL`);
      return "";
    }
    return url.toString().replace(/\/+$/, "");
  } catch {
    errors.push(`${name} must be an absolute URL`);
    return "";
  }
}

/** A PKCS#8 PEM; env files often carry it on one line with literal "\n". */
function signingKey(raw: string, errors: string[]): crypto.KeyObject | null {
  if (!raw) {
    errors.push("MATRIX_LOGIN_JWT_PRIVATE_KEY is required");
    return null;
  }
  try {
    const key = crypto.createPrivateKey(raw.replace(/\\n/g, "\n"));
    if (key.asymmetricKeyType !== "ed25519") {
      errors.push("MATRIX_LOGIN_JWT_PRIVATE_KEY must be an Ed25519 (EdDSA) private key");
      return null;
    }
    return key;
  } catch {
    errors.push("MATRIX_LOGIN_JWT_PRIVATE_KEY must be a PEM private key");
    return null;
  }
}

/** Letters and digits only, lower case: "Acme Law" -> "acmelaw". */
function squash(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * True when `label` carries the product's name (brand rule: protocol labels
 * stay name-neutral). Names shorter than three letters are not checked: they
 * occur by chance in any random label.
 */
export function carriesProductName(label: string, productName: string = BRAND.name): boolean {
  const name = squash(productName);
  return name.length >= 3 && squash(label).includes(name);
}

export function matrixIdentityConfiguration(
  env: NodeJS.ProcessEnv = process.env,
): MatrixIdentityConfiguration {
  if (value(env, "MATRIX_IDENTITY_ENABLED").toLowerCase() !== "true") {
    return { status: "disabled" };
  }
  const errors: string[] = [];
  const production = env.NODE_ENV === "production";

  const serverName = value(env, "MATRIX_SERVER_NAME").toLowerCase();
  if (!serverName) errors.push("MATRIX_SERVER_NAME is required");
  else if (serverName.length > 255 || !SERVER_NAME.test(serverName)) {
    errors.push("MATRIX_SERVER_NAME must be a host name, optionally with a port");
  }

  const homeserverUrl = httpUrl(value(env, "MATRIX_HOMESERVER_URL"), "MATRIX_HOMESERVER_URL", errors, production, false);
  // This link carries the admin token, the registration MAC exchange, the
  // re-authentication password and registration's access token. In
  // production it is TLS, the loopback interface, or a private network the
  // operator vouches for explicitly.
  if (
    production &&
    homeserverUrl.startsWith("http:") &&
    !isLoopbackHost(new URL(homeserverUrl).hostname) &&
    value(env, "MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL").toLowerCase() !== "true"
  ) {
    errors.push(
      "MATRIX_HOMESERVER_URL must use https in production unless it is a loopback address or MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL=true",
    );
  }
  const homeserverPublicUrl = httpUrl(
    value(env, "MATRIX_HOMESERVER_PUBLIC_URL"),
    "MATRIX_HOMESERVER_PUBLIC_URL",
    errors,
    production,
    true,
  );

  const registrationSharedSecret = value(env, "MATRIX_REGISTRATION_SHARED_SECRET");
  if (registrationSharedSecret.length < MIN_SECRET_LENGTH) {
    errors.push(`MATRIX_REGISTRATION_SHARED_SECRET must contain at least ${MIN_SECRET_LENGTH} characters`);
  }
  const adminAccessToken = value(env, "MATRIX_ADMIN_ACCESS_TOKEN");
  if (!adminAccessToken) errors.push("MATRIX_ADMIN_ACCESS_TOKEN is required");

  const loginSigningKey = signingKey(value(env, "MATRIX_LOGIN_JWT_PRIVATE_KEY"), errors);

  const loginIssuer = value(env, "MATRIX_LOGIN_JWT_ISSUER");
  if (!loginIssuer) errors.push("MATRIX_LOGIN_JWT_ISSUER is required");
  else if (!ISSUER.test(loginIssuer)) {
    errors.push("MATRIX_LOGIN_JWT_ISSUER must be 1-200 characters of letters, digits and ._:/-");
  } else if (carriesProductName(loginIssuer)) {
    errors.push("MATRIX_LOGIN_JWT_ISSUER must not contain the product name");
  }

  const resetRaw = value(env, "MATRIX_IDENTITY_RESET").toLowerCase() || "allowed";
  let identityReset: IdentityResetMode = "allowed";
  if (resetRaw === "off") identityReset = "off";
  else if (resetRaw !== "allowed") errors.push("MATRIX_IDENTITY_RESET must be allowed or off");

  const reauthEncryptionSecret = value(env, "MATRIX_REAUTH_ENCRYPTION_SECRET");
  if (identityReset === "allowed" && reauthEncryptionSecret.length < MIN_SECRET_LENGTH) {
    errors.push(
      `MATRIX_REAUTH_ENCRYPTION_SECRET must contain at least ${MIN_SECRET_LENGTH} characters while MATRIX_IDENTITY_RESET is allowed`,
    );
  }

  const timeoutRaw = Number.parseInt(value(env, "MATRIX_HOMESERVER_TIMEOUT_MS"), 10);
  const requestTimeoutMs = Number.isFinite(timeoutRaw) ? Math.min(Math.max(timeoutRaw, 1_000), 60_000) : 10_000;
  const cooldownRaw = Number.parseInt(value(env, "MATRIX_CREDENTIAL_CHANGE_COOLDOWN_HOURS"), 10);
  const credentialChangeCooldownHours = Number.isFinite(cooldownRaw) ? Math.min(Math.max(cooldownRaw, 1), 720) : 24;

  if (errors.length > 0 || !loginSigningKey) return { status: "invalid", errors };
  return {
    status: "ready",
    config: {
      serverName,
      homeserverUrl,
      homeserverPublicUrl,
      registrationSharedSecret,
      adminAccessToken,
      loginSigningKey,
      loginIssuer,
      identityReset,
      reauthEncryptionSecret: identityReset === "allowed" ? reauthEncryptionSecret : null,
      requestTimeoutMs,
      credentialChangeCooldownHours,
    },
  };
}

/**
 * The warning an enabled bridge logs at startup (no ids, no values) while
 * identity reset is allowed: the reset sends an email notice before it is
 * authorised, and no email sender is wired in this repository yet, so every
 * reset is refused (modules/matrix-identity/matrixIdentity.notice.ts).
 */
export const MATRIX_IDENTITY_RESET_NOTICE_WARNING =
  "chat identity reset is allowed, but no email sender for reset notices is configured, so every identity reset is refused (docs/matrix-identity.md)";

export function matrixIdentityStartupWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const configuration = matrixIdentityConfiguration(env);
  return configuration.status === "ready" && configuration.config.identityReset === "allowed"
    ? MATRIX_IDENTITY_RESET_NOTICE_WARNING
    : null;
}

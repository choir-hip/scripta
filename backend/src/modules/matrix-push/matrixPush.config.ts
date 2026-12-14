import crypto from "node:crypto";
import type {
  ApnsAdapterConfig,
  FcmAdapterConfig,
  MatrixPushConfig,
} from "./matrixPush.types";

export const MIN_SHARED_SECRET_BYTES = 32;
const NOTIFY_PATH = "/_matrix/push/v1/notify";

function envValue(env: NodeJS.ProcessEnv, name: string): string {
  return env[name]?.trim() ?? "";
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * Push gateway and device registration are off by default unless
 * `MATRIX_PUSH_ENABLED=true`.
 */
export function matrixPushEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envValue(env, "MATRIX_PUSH_ENABLED").toLowerCase() === "true";
}

/**
 * Read `MATRIX_PUSH_SHARED_SECRET` and verify it meets the minimum 32-byte
 * length requirement. Never logs or exposes the secret value.
 */
export function readMatrixPushSharedSecret(
  env: NodeJS.ProcessEnv = process.env,
): { secret: string | null; valid: boolean } {
  const raw = envValue(env, "MATRIX_PUSH_SHARED_SECRET");
  const valid = Buffer.byteLength(raw, "utf8") >= MIN_SHARED_SECRET_BYTES;
  return {
    secret: valid ? raw : null,
    valid,
  };
}

/**
 * Constant-time shared secret verification using `crypto.timingSafeEqual` over
 * fixed-length SHA-256 digests combined with exact byte-length verification.
 */
export function verifyMatrixPushSecret(
  provided: string | null | undefined,
  expected: string,
): boolean {
  if (typeof provided !== "string" || provided.length === 0 || expected.length === 0) {
    return false;
  }
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedDigest = crypto.createHash("sha256").update(providedBuf).digest();
  const expectedDigest = crypto.createHash("sha256").update(expectedBuf).digest();
  return (
    crypto.timingSafeEqual(providedDigest, expectedDigest) &&
    providedBuf.length === expectedBuf.length
  );
}

/**
 * Resolve the public push gateway notify URL returned inside `pusher_config`.
 * Uses `MATRIX_PUSH_GATEWAY_URL`, falling back to `API_PUBLIC_URL` if set.
 * Returns `null` (fail closed) when unconfigured or invalid.
 */
export function resolveMatrixPushGatewayUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw =
    envValue(env, "MATRIX_PUSH_GATEWAY_URL") ||
    envValue(env, "API_PUBLIC_URL");
  if (!raw) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || url.search || url.hash) return null;

  const production = env.NODE_ENV === "production";
  if (production && url.protocol !== "https:" && !isLoopbackHost(url.hostname)) {
    return null;
  }

  const normalized = url.toString().replace(/\/+$/, "");
  const cleanPath = url.pathname.replace(/\/+$/, "");
  if (cleanPath.endsWith(NOTIFY_PATH)) {
    return normalized;
  }
  return `${normalized}${NOTIFY_PATH}`;
}

export function readApnsConfig(
  env: NodeJS.ProcessEnv = process.env,
): ApnsAdapterConfig | null {
  const keyId = envValue(env, "MATRIX_PUSH_APNS_KEY_ID");
  const teamId = envValue(env, "MATRIX_PUSH_APNS_TEAM_ID");
  const privateKeyPem = envValue(env, "MATRIX_PUSH_APNS_PRIVATE_KEY").replace(/\\n/g, "\n");
  const topic = envValue(env, "MATRIX_PUSH_APNS_TOPIC");
  if (!keyId || !teamId || !privateKeyPem || !topic) {
    return null;
  }
  const envRaw = envValue(env, "MATRIX_PUSH_APNS_ENVIRONMENT").toLowerCase();
  const environment: "production" | "sandbox" =
    envRaw === "sandbox" ? "sandbox" : "production";
  return {
    keyId,
    teamId,
    privateKeyPem,
    topic,
    environment,
  };
}

export function readFcmConfig(
  env: NodeJS.ProcessEnv = process.env,
): FcmAdapterConfig | null {
  const projectId = envValue(env, "MATRIX_PUSH_FCM_PROJECT_ID");
  const clientEmail = envValue(env, "MATRIX_PUSH_FCM_CLIENT_EMAIL");
  const privateKeyPem = envValue(env, "MATRIX_PUSH_FCM_PRIVATE_KEY").replace(/\\n/g, "\n");
  if (!projectId || !clientEmail || !privateKeyPem) {
    return null;
  }
  return {
    projectId,
    clientEmail,
    privateKeyPem,
  };
}

export function readMatrixPushConfig(
  env: NodeJS.ProcessEnv = process.env,
): MatrixPushConfig {
  const enabled = matrixPushEnabled(env);
  const { secret, valid } = readMatrixPushSharedSecret(env);
  return {
    enabled,
    sharedSecret: secret,
    sharedSecretValid: valid,
    gatewayUrl: resolveMatrixPushGatewayUrl(env),
    apns: readApnsConfig(env),
    fcm: readFcmConfig(env),
  };
}

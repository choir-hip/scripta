// Authenticated AES-256-GCM sealing for per-principal agent device state.
//
// Keyed via HKDF-SHA256 from `AGENT_DEVICE_SEAL_SECRET` and the principal ID,
// with the principal ID bound into AES-GCM associated data so ciphertext from
// one principal cannot decrypt under another. Fails closed when the secret is
// missing or shorter than 32 bytes, or when tag/AAD/payload verification fails.

import crypto from "node:crypto";
import { agentThreadsEnabled } from "./agentThreads.grants";

export const MIN_AGENT_SEAL_SECRET_BYTES = 32;

const SEAL_VERSION = 1 as const;
const HKDF_SALT = Buffer.from("agent-device-sealed-store-salt-v1", "utf8");
const HKDF_INFO_PREFIX = "agent-device-sealed-store-v1";
const AAD_PREFIX = "agent-device-sealed-state-v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SealedAgentState {
  readonly v: 1;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

export type SealAgentStateResult =
  | { readonly ok: true; readonly sealed: SealedAgentState }
  | { readonly ok: false; readonly reason: "unconfigured" | "invalid-secret" | "invalid-principal" };

export type UnsealAgentStateResult =
  | { readonly ok: true; readonly plaintext: Buffer }
  | {
      readonly ok: false;
      readonly reason:
        | "unconfigured"
        | "invalid-secret"
        | "invalid-principal"
        | "invalid-payload"
        | "decryption-failed";
    };

/**
 * Reads `AGENT_DEVICE_SEAL_SECRET` from `env` and returns it only when present
 * and at least 32 UTF-8 bytes long; otherwise returns `null` (fail closed).
 */
export function readAgentSealSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.AGENT_DEVICE_SEAL_SECRET?.trim() ?? "";
  if (!raw || Buffer.byteLength(raw, "utf8") < MIN_AGENT_SEAL_SECRET_BYTES) {
    return null;
  }
  return raw;
}

/**
 * Whether the agent gateway runtime may run in this environment.
 * Requires both `agentThreadsEnabled()` and a valid `AGENT_DEVICE_SEAL_SECRET`.
 */
export function agentGatewayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return agentThreadsEnabled(env) && readAgentSealSecret(env) !== null;
}

function validatePrincipalId(principalId: unknown): principalId is string {
  return typeof principalId === "string" && UUID_PATTERN.test(principalId);
}

function validateSecret(
  explicitSecret: string | undefined,
  env: NodeJS.ProcessEnv,
): { ok: true; secret: string } | { ok: false; reason: "unconfigured" | "invalid-secret" } {
  if (explicitSecret !== undefined) {
    const trimmed = explicitSecret.trim();
    if (!trimmed) return { ok: false, reason: "unconfigured" };
    if (Buffer.byteLength(trimmed, "utf8") < MIN_AGENT_SEAL_SECRET_BYTES) {
      return { ok: false, reason: "invalid-secret" };
    }
    return { ok: true, secret: trimmed };
  }
  const rawEnv = env.AGENT_DEVICE_SEAL_SECRET?.trim() ?? "";
  if (!rawEnv) return { ok: false, reason: "unconfigured" };
  if (Buffer.byteLength(rawEnv, "utf8") < MIN_AGENT_SEAL_SECRET_BYTES) {
    return { ok: false, reason: "invalid-secret" };
  }
  return { ok: true, secret: rawEnv };
}

function derivePrincipalKey(secret: string, principalId: string): Buffer {
  const key = crypto.hkdfSync(
    "sha256",
    Buffer.from(secret, "utf8"),
    HKDF_SALT,
    Buffer.from(`${HKDF_INFO_PREFIX}\0${principalId.toLowerCase()}`, "utf8"),
    KEY_BYTES,
  );
  return Buffer.from(key);
}

function buildAad(principalId: string): Buffer {
  return Buffer.from(`${AAD_PREFIX}\0${principalId.toLowerCase()}`, "utf8");
}

function decodeStrictBase64(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length === 0) return null;
  // Reject non-base64 characters or whitespace before decoding.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    return null;
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) return null;
  return decoded;
}

/**
 * Seal agent device state for `principalId` using AES-256-GCM keyed via
 * HKDF-SHA256 from `AGENT_DEVICE_SEAL_SECRET` and bound to `principalId`.
 */
export function sealAgentState(input: {
  principalId: string;
  plaintext: Buffer | string;
  secret?: string;
  env?: NodeJS.ProcessEnv;
}): SealAgentStateResult {
  if (!validatePrincipalId(input.principalId)) {
    return { ok: false, reason: "invalid-principal" };
  }
  const secretCheck = validateSecret(input.secret, input.env ?? process.env);
  if (!secretCheck.ok) return secretCheck;

  const key = derivePrincipalKey(secretCheck.secret, input.principalId);
  try {
    const iv = crypto.randomBytes(IV_BYTES);
    const plaintextBuf = typeof input.plaintext === "string" ? Buffer.from(input.plaintext, "utf8") : input.plaintext;

    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(buildAad(input.principalId));
    const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      ok: true,
      sealed: {
        v: SEAL_VERSION,
        iv: iv.toString("base64"),
        tag: tag.toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      },
    };
  } finally {
    key.fill(0);
  }
}

/**
 * Unseal agent device state for `principalId`. Fails closed on missing/short
 * secret, malformed payload, tag mismatch, or AAD mismatch.
 */
export function unsealAgentState(input: {
  principalId: string;
  sealed: unknown;
  secret?: string;
  env?: NodeJS.ProcessEnv;
}): UnsealAgentStateResult {
  if (!validatePrincipalId(input.principalId)) {
    return { ok: false, reason: "invalid-principal" };
  }
  const secretCheck = validateSecret(input.secret, input.env ?? process.env);
  if (!secretCheck.ok) return secretCheck;

  const raw = input.sealed;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "invalid-payload" };
  }
  const record = raw as Record<string, unknown>;
  if (record.v !== SEAL_VERSION) {
    return { ok: false, reason: "invalid-payload" };
  }

  const iv = decodeStrictBase64(record.iv);
  const tag = decodeStrictBase64(record.tag);
  const ciphertext =
    record.ciphertext === ""
      ? Buffer.alloc(0)
      : decodeStrictBase64(record.ciphertext);

  if (!iv || iv.byteLength !== IV_BYTES || !tag || tag.byteLength !== TAG_BYTES || ciphertext === null) {
    return { ok: false, reason: "invalid-payload" };
  }

  const key = derivePrincipalKey(secretCheck.secret, input.principalId);
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(buildAad(input.principalId));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { ok: true, plaintext };
  } catch {
    return { ok: false, reason: "decryption-failed" };
  } finally {
    key.fill(0);
  }
}

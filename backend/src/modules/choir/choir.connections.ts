// Explicit test-user mapping for Mission 22 E1, before the durable
// choir_identity_links/choir_computer_links tables and Choir sign-in handoff
// land. The file is named by CHOIR_TEST_CONNECTIONS_FILE and is read only
// when that variable is set; it maps Scripta user ids to one computer-bound
// Choir connection each.
//
// Shape (mode 0600 file, never committed or logged):
// {
//   "<scripta-user-id>": {
//     "base_url": "https://choir.news",
//     "computer_id": "computer-...",
//     "api_key": "choir_sk_...",
//     "files_subroot": "Workspace",   // optional
//     "timeout_ms": 180000            // optional
//   }
// }

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import type { Db } from "../../lib/db";
import {
  createChoirComputerGateway,
  type ChoirComputerConnection,
  type ChoirComputerGateway,
} from "./choir.gateway";

const KEY_SALT = "choir-computer-credential-v1";
const derivedKeys = new Map<string, Buffer>();

function credentialKey(): Buffer {
  const secret = process.env.USER_API_KEYS_ENCRYPTION_SECRET;
  if (!secret) throw new Error("USER_API_KEYS_ENCRYPTION_SECRET is not configured");
  const cacheKey = `${KEY_SALT}:${secret}`;
  const cached = derivedKeys.get(cacheKey);
  if (cached) return cached;
  const derived = crypto.scryptSync(secret, KEY_SALT, 32);
  derivedKeys.set(cacheKey, derived);
  return derived;
}

export type SealedChoirCredential = {
  choir_credential_ciphertext: string;
  choir_credential_iv: string;
  choir_credential_tag: string;
};

/** Seal a computer-bound Choir API key for choir_identity_links (AES-256-GCM). */
export function sealChoirCredential(value: string): SealedChoirCredential {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", credentialKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return {
    choir_credential_ciphertext: encrypted.toString("base64"),
    choir_credential_iv: iv.toString("base64"),
    choir_credential_tag: cipher.getAuthTag().toString("base64"),
  };
}

export function openChoirCredential(row: {
  choir_credential_ciphertext: string | null;
  choir_credential_iv: string | null;
  choir_credential_tag: string | null;
}): string | null {
  if (!row.choir_credential_ciphertext || !row.choir_credential_iv || !row.choir_credential_tag) {
    return null;
  }
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      credentialKey(),
      Buffer.from(row.choir_credential_iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(row.choir_credential_tag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(row.choir_credential_ciphertext, "base64")),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}

type RawConnection = Partial<Record<"base_url" | "computer_id" | "api_key" | "files_subroot" | "timeout_ms" | "baseUrl" | "computerId" | "apiKey" | "filesSubroot" | "timeoutMs", unknown>>;
type Mapping = Record<string, RawConnection>;

function readConnectionMap(env: Record<string, string | undefined>): Mapping | null {
  const path = env.CHOIR_TEST_CONNECTIONS_FILE?.trim();
  if (!path) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw as Mapping;
  } catch {
    return null;
  }
}

/**
 * The Choir computer gateway for one Scripta user, or null when no explicit
 * test mapping is configured/valid for that user. Production callers will
 * replace this with the reviewed account/computer link lookup.
 */
export function choirGatewayForUser(
  userId: string,
  env: Record<string, string | undefined> = process.env,
): ChoirComputerGateway | null {
  if (!userId) return null;
  const map = readConnectionMap(env);
  const entry = map?.[userId];
  if (!entry || typeof entry !== "object") return null;
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  const connection: ChoirComputerConnection = {
    baseUrl: str(entry.baseUrl ?? entry.base_url),
    apiKey: str(entry.apiKey ?? entry.api_key),
    computerId: str(entry.computerId ?? entry.computer_id),
    filesSubroot: str(entry.filesSubroot ?? entry.files_subroot) || undefined,
    timeoutMs: num(entry.timeoutMs ?? entry.timeout_ms),
  };
  if (!connection.baseUrl || !connection.apiKey || !connection.computerId) return null;
  return createChoirComputerGateway(connection);
}

type IdentityLinkRow = {
  scripta_user_id: string;
  choir_host: string;
  choir_user_id: string;
  state: string;
  choir_credential_ciphertext: string | null;
  choir_credential_iv: string | null;
  choir_credential_tag: string | null;
};

type ComputerLinkRow = {
  scripta_user_id: string;
  choir_host: string;
  choir_computer_id: string;
  desktop_id: string;
  state: string;
  files_subroot: string;
};

export type ChoirIdentityCredential = {
  host: string;
  choirUserId: string;
  apiKey: string;
};

/**
 * Opens the sealed computer-bound Choir credential for a linked Scripta user.
 * Used by server-side Choir calls that are not files operations (for example
 * the consent-gated corpus handoff); Choir remains authoritative for the key.
 */
export async function resolveChoirIdentityCredential(
  db: Db,
  userId: string,
): Promise<ChoirIdentityCredential | null> {
  if (!userId || typeof (db as { from?: unknown } | null | undefined)?.from !== "function") return null;
  try {
    const { data, error } = await db
      .from("choir_identity_links")
      .select(
        "scripta_user_id, choir_host, choir_user_id, state, choir_credential_ciphertext, choir_credential_iv, choir_credential_tag",
      )
      .eq("scripta_user_id", userId)
      .maybeSingle();
    if (error || !data) return null;
    const link = data as IdentityLinkRow;
    if (link.state !== "linked" || !link.choir_host || !link.choir_user_id) return null;
    const apiKey = openChoirCredential(link);
    if (!apiKey) return null;
    return { host: link.choir_host, choirUserId: link.choir_user_id, apiKey };
  } catch {
    return null;
  }
}

/**
 * Resolve a durable choir_identity_links + choir_computer_links pair into a
 * gateway. Choir stays authoritative for the ComputerID and route; this reads
 * the local mapping and opens the sealed computer-bound credential. Explicit
 * CHOIR_TEST_CONNECTIONS_FILE entries remain an override for disposable
 * experiments only; with no file this reads only the two link tables.
 */
export async function resolveChoirGatewayForUser(
  db: Db,
  userId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<ChoirComputerGateway | null> {
  if (!userId) return null;
  const testGateway = choirGatewayForUser(userId, env);
  if (testGateway) return testGateway;
  if (typeof (db as { from?: unknown } | null | undefined)?.from !== "function") return null;
  try {
    const { data: identity, error: identityError } = await db
      .from("choir_identity_links")
      .select(
        "scripta_user_id, choir_host, choir_user_id, state, choir_credential_ciphertext, choir_credential_iv, choir_credential_tag",
      )
      .eq("scripta_user_id", userId)
      .maybeSingle();
    if (identityError || !identity) return null;
    const link = identity as IdentityLinkRow;
    if (link.state !== "linked") return null;
    const apiKey = openChoirCredential(link);
    if (!apiKey) return null;

    const { data: computer, error: computerError } = await db
      .from("choir_computer_links")
      .select("scripta_user_id, choir_host, choir_computer_id, desktop_id, state, files_subroot")
      .eq("scripta_user_id", userId)
      .eq("choir_host", link.choir_host)
      .eq("desktop_id", "primary")
      .maybeSingle();
    if (computerError || !computer) return null;
    const target = computer as ComputerLinkRow;
    if (target.state !== "active") return null;
    return createChoirComputerGateway({
      baseUrl: link.choir_host,
      apiKey,
      computerId: target.choir_computer_id,
      filesSubroot: target.files_subroot,
    });
  } catch {
    return null;
  }
}

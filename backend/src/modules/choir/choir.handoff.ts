// Scripta -> Choir registered-client sign-in handoff (Mission 22 E1).
//
// The signed-in Scripta user starts a PKCE handoff: Scripta stores a hashed
// state + sealed verifier for 10 minutes, sends the browser to Choir's
// /auth/client/authorize, and Choir redirects back with code + state. The
// callback consumes the state, redeems the code server-side, requires the
// Choir account's verified email to match the Scripta user's verified email,
// and records a choir_identity_links row. No Choir cookie or token is stored
// or returned.

import crypto from "node:crypto";
import type { Db } from "../../lib/db";
import {
  failure,
  internalFailure,
  ok,
  type ServiceResult,
} from "../../lib/serviceResult";
import { openChoirCredential, sealChoirCredential } from "./choir.connections";
import { findScriptaAccountForChoirEmail } from "../auth/auth.service";

const STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_NEXT = "/assistant";

export type ChoirHandoffSettings = {
  choirHost: string;
  clientId: string;
  redirectUri: string;
  fetch?: typeof fetch;
  now?: () => Date;
};

export type StartedChoirHandoff = { url: string; expires_at: string };
export type CompletedChoirHandoff = {
  linked: true;
  intent: "link" | "sign_in";
  choir_user_id: string;
  choir_email: string;
  scripta_user_id: string;
  next_path: string;
};

export type ChoirHandoffDeps = {
  findScriptaAccount?: typeof findScriptaAccountForChoirEmail;
};

type HandoffStateRow = {
  intent: "link" | "sign_in";
  scripta_user_id: string | null;
  scripta_email: string | null;
  choir_host: string;
  client_id: string;
  redirect_uri: string;
  code_verifier_ciphertext: string;
  code_verifier_iv: string;
  code_verifier_tag: string;
  next_path: string | null;
};

type ChoirRedeemBody = {
  authenticated?: unknown;
  choir_user_id?: unknown;
  email?: unknown;
  email_verified?: unknown;
  auth_method?: unknown;
};

function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed).origin === trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

/** Read handoff configuration from env; null means not configured. */
export function choirHandoffSettings(
  env: NodeJS.ProcessEnv = process.env,
): ChoirHandoffSettings | null {
  const choirHost = normalizeBaseUrl(env.CHOIR_PLATFORM_URL ?? "");
  const clientId = (env.CHOIR_CLIENT_ID ?? "").trim() || "scripta";
  const redirectUri = (env.CHOIR_CLIENT_REDIRECT_URI ?? "").trim();
  if (!choirHost || !redirectUri || !/^https?:\/\//i.test(redirectUri)) return null;
  return { choirHost, clientId, redirectUri };
}

function safeNextPath(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return DEFAULT_NEXT;
  if (typeof value !== "string") return null;
  const next = value.trim();
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\")) return null;
  if (/[\u0000-\u001f\u007f]/.test(next)) return null;
  return next;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function pkceChallenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
}

function randomToken(bytes: number): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

async function createChoirHandoff(
  db: Db,
  args: {
    intent: "link" | "sign_in";
    scriptaUserId?: string;
    scriptaEmail?: string;
    nextPath?: unknown;
  },
  settings: ChoirHandoffSettings | null,
): Promise<ServiceResult<StartedChoirHandoff>> {
  if (!settings) {
    return failure("unavailable", "Choir sign-in is not configured.", "choir_not_configured");
  }
  let email: string | null = null;
  if (args.intent === "link") {
    email = String(args.scriptaEmail ?? "").trim().toLowerCase();
    if (!args.scriptaUserId || !email) {
      return failure("forbidden", "Confirm your email before connecting a Choir account.", "email_unconfirmed");
    }
  }
  const nextPath = safeNextPath(args.nextPath);
  if (!nextPath) return failure("validation", "The return path is not allowed.");

  const state = randomToken(32);
  const verifier = randomToken(48);
  const now = settings.now?.() ?? new Date();
  const expires = new Date(now.getTime() + STATE_TTL_MS);
  let sealedVerifier: ReturnType<typeof sealChoirCredential>;
  try {
    sealedVerifier = sealChoirCredential(verifier);
  } catch {
    return failure("unavailable", "Choir sign-in is not configured.", "choir_not_configured");
  }
  const { error } = await db
    .from("choir_handoff_states")
    .insert({
      intent: args.intent,
      scripta_user_id: args.scriptaUserId ?? null,
      scripta_email: email,
      state_hash: sha256Hex(state),
      choir_host: settings.choirHost,
      client_id: settings.clientId,
      redirect_uri: settings.redirectUri,
      code_verifier_ciphertext: sealedVerifier.choir_credential_ciphertext,
      code_verifier_iv: sealedVerifier.choir_credential_iv,
      code_verifier_tag: sealedVerifier.choir_credential_tag,
      next_path: nextPath,
      created_at: now.toISOString(),
      expires_at: expires.toISOString(),
    })
    .select("id")
    .single();
  if (error) return internalFailure(error);

  const url = new URL(`${settings.choirHost}/auth/client/authorize`);
  url.searchParams.set("client_id", settings.clientId);
  url.searchParams.set("redirect_uri", settings.redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", pkceChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  return ok({ url: url.toString(), expires_at: expires.toISOString() });
}

export function startChoirHandoff(
  db: Db,
  args: { scriptaUserId: string; scriptaEmail: string; nextPath?: unknown },
  settings: ChoirHandoffSettings | null = choirHandoffSettings(),
): Promise<ServiceResult<StartedChoirHandoff>> {
  return createChoirHandoff(
    db,
    {
      intent: "link",
      scriptaUserId: args.scriptaUserId,
      scriptaEmail: args.scriptaEmail,
      nextPath: args.nextPath,
    },
    settings,
  );
}

/** Logged-out conversion start: the Scripta account is matched by verified email at callback. */
export function startChoirSignInHandoff(
  db: Db,
  args: { nextPath?: unknown } = {},
  settings: ChoirHandoffSettings | null = choirHandoffSettings(),
): Promise<ServiceResult<StartedChoirHandoff>> {
  return createChoirHandoff(db, { intent: "sign_in", nextPath: args.nextPath }, settings);
}

export async function completeChoirHandoff(
  db: Db,
  args: { state: string; code: string },
  settings: ChoirHandoffSettings | null = choirHandoffSettings(),
  deps: ChoirHandoffDeps = {},
): Promise<ServiceResult<CompletedChoirHandoff>> {
  if (!settings) {
    return failure("unavailable", "Choir sign-in is not configured.", "choir_not_configured");
  }
  const state = String(args.state ?? "").trim();
  const code = String(args.code ?? "").trim();
  if (!state || !code) {
    return failure("validation", "The Choir sign-in callback is incomplete.", "choir_callback_invalid");
  }
  const now = settings.now?.() ?? new Date();
  const { data, error } = await db
    .from("choir_handoff_states")
    .update({ consumed_at: now.toISOString() })
    .eq("state_hash", sha256Hex(state))
    .is("consumed_at", null)
    .gt("expires_at", now.toISOString())
    .select(
      "intent, scripta_user_id, scripta_email, choir_host, client_id, redirect_uri, code_verifier_ciphertext, code_verifier_iv, code_verifier_tag, next_path",
    )
    .maybeSingle();
  if (error) return internalFailure(error);
  if (!data) {
    return failure("validation", "This Choir sign-in request is invalid or expired.", "choir_state_invalid");
  }
  const row = data as HandoffStateRow;
  if (
    row.choir_host !== settings.choirHost ||
    row.client_id !== settings.clientId ||
    row.redirect_uri !== settings.redirectUri
  ) {
    return failure("validation", "This Choir sign-in request is invalid or expired.", "choir_state_invalid");
  }
  const verifier = openChoirCredential({
    choir_credential_ciphertext: row.code_verifier_ciphertext,
    choir_credential_iv: row.code_verifier_iv,
    choir_credential_tag: row.code_verifier_tag,
  });
  if (!verifier) {
    return failure("unavailable", "Choir sign-in could not be verified.", "choir_redeem_unavailable");
  }
  const doFetch = settings.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${row.choir_host}/auth/client/redeem`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: row.client_id,
        redirect_uri: row.redirect_uri,
        code,
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return failure("unavailable", "Choir sign-in could not be verified.", "choir_redeem_unavailable");
  }
  if (!response.ok) {
    return failure("forbidden", "Choir sign-in could not be verified.", "choir_redeem_failed");
  }
  let body: ChoirRedeemBody;
  try {
    body = (await response.json()) as ChoirRedeemBody;
  } catch {
    return failure("unavailable", "Choir sign-in could not be verified.", "choir_redeem_unavailable");
  }
  if (
    body.authenticated !== true ||
    typeof body.choir_user_id !== "string" ||
    !body.choir_user_id.trim() ||
    typeof body.email !== "string" ||
    body.email_verified !== true
  ) {
    return failure("forbidden", "Choir sign-in could not be verified.", "choir_redeem_failed");
  }
  const choirEmail = body.email.trim().toLowerCase();
  let scriptaUserId: string;
  let scriptaEmail: string;
  if (row.intent === "sign_in") {
    const lookup = await (deps.findScriptaAccount ?? findScriptaAccountForChoirEmail)(db, choirEmail);
    if (!lookup.ok) return lookup;
    if (lookup.data.mfaOnLogin) {
      return failure(
        "conflict",
        "This account requires its normal MFA sign-in before Choir conversion.",
        "choir_mfa_required",
      );
    }
    scriptaUserId = lookup.data.userId;
    scriptaEmail = lookup.data.email.trim().toLowerCase();
  } else {
    if (!row.scripta_user_id || !row.scripta_email) {
      return failure("validation", "This Choir sign-in request is invalid or expired.", "choir_state_invalid");
    }
    scriptaUserId = row.scripta_user_id;
    scriptaEmail = row.scripta_email.trim().toLowerCase();
    if (choirEmail !== scriptaEmail) {
      return failure(
        "forbidden",
        "The Choir account email does not match this account.",
        "choir_email_mismatch",
      );
    }
  }
  const { data: link, error: linkError } = await db
    .from("choir_identity_links")
    .insert({
      scripta_user_id: scriptaUserId,
      choir_host: row.choir_host,
      choir_user_id: body.choir_user_id.trim(),
      state: "linked",
      proof: "verified_email",
      linked_at: now.toISOString(),
      verified_at: now.toISOString(),
      updated_at: now.toISOString(),
    })
    .select("id, scripta_user_id, choir_user_id, state")
    .single();
  if (linkError) {
    if ((linkError as { code?: string }).code === "23505") {
      return failure("conflict", "This account is already linked to Choir.", "choir_link_conflict");
    }
    return internalFailure(linkError);
  }
  void link;
  const nextPath = safeNextPath(row.next_path) ?? DEFAULT_NEXT;
  return ok({
    linked: true,
    intent: row.intent,
    choir_user_id: body.choir_user_id.trim(),
    choir_email: choirEmail,
    scripta_user_id: scriptaUserId,
    next_path: nextPath,
  });
}

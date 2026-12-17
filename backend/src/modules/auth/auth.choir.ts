// Helpers for converting a verified Choir identity into a Scripta/GoTrue
// session (Mission 22 logged-out conversion). The session is minted through
// GoTrue's own admin magic-link verify path on the request's cookie-bound
// client, so Scripta keeps one session mechanism and never returns tokens to
// the browser in JSON.

import type { Session, User } from "@supabase/auth-js";
import type { Db } from "../../lib/db";
import type { AuthAdmin, AuthClient } from "../../lib/gotrue";
import {
  failure,
  internalFailure,
  ok,
  type ServiceResult,
} from "../../lib/serviceResult";

export type ChoirScriptaAccount = {
  userId: string;
  email: string;
  mfaOnLogin: boolean;
};

export async function findScriptaAccountForChoirEmail(
  db: Db,
  email: string,
): Promise<ServiceResult<ChoirScriptaAccount>> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return failure("forbidden", "No account here matches this Choir account.", "choir_no_scripta_account");
  const { data, error } = await db
    .from("user_profiles")
    .select("user_id, email, mfa_on_login")
    .ilike("email", normalized)
    .maybeSingle();
  if (error) return internalFailure(error);
  if (!data || typeof (data as { user_id?: unknown }).user_id !== "string") {
    return failure("forbidden", "No account here matches this Choir account.", "choir_no_scripta_account");
  }
  const row = data as { user_id: string; email?: unknown; mfa_on_login?: unknown };
  return ok({
    userId: row.user_id,
    email: typeof row.email === "string" ? row.email : normalized,
    mfaOnLogin: row.mfa_on_login === true,
  });
}

export type ConvertedChoirSessionResult =
  | { ok: true; user: User; session: Session }
  | { ok: false; error: string };

export async function issueConvertedChoirSession(
  client: AuthClient,
  admin: AuthAdmin,
  args: { userId: string; verifiedEmail: string },
): Promise<ConvertedChoirSessionResult> {
  const verifiedEmail = args.verifiedEmail.trim().toLowerCase();
  const userResult = await admin.admin.getUserById(args.userId);
  const user = userResult.data.user;
  if (
    userResult.error ||
    !user ||
    !user.email ||
    user.email.trim().toLowerCase() !== verifiedEmail ||
    !user.email_confirmed_at
  ) {
    return { ok: false, error: "account_unavailable" };
  }
  const link = await admin.admin.generateLink({ type: "magiclink", email: user.email });
  const tokenHash = link.data?.properties?.hashed_token;
  if (link.error || !tokenHash) return { ok: false, error: "session_mint_failed" };
  const verified = await client.verifyOtp({ type: "magiclink", token_hash: tokenHash });
  if (
    verified.error ||
    !verified.data.user ||
    !verified.data.session ||
    verified.data.user.id !== args.userId
  ) {
    return { ok: false, error: "session_mint_failed" };
  }
  return { ok: true, user: verified.data.user, session: verified.data.session };
}

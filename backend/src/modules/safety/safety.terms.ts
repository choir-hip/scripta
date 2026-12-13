import type { Db } from "../../lib/db";
import {
  failure,
  internalFailure,
  ok,
  type ServiceResult,
} from "../../lib/serviceResult";
import { auditWriter, hasControlOrLoneSurrogate } from "./safety.shared";
import type {
  GetTermsAcceptanceStatusInput,
  RecordTermsAcceptanceInput,
  SafetyServiceDeps,
  TermsAcceptanceStatusResponse,
  UserTermsAcceptanceRow,
} from "./safety.types";

export const CURRENT_CHAT_TERMS_VERSION = "2026-12-13";
const USER_TERMS_ACCEPTANCES_TABLE = "user_terms_acceptances";
const MAX_TERMS_VERSION_LENGTH = 64;

/** Active Terms of Use version required before using chat. */
export function currentTermsVersion(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.CHAT_TERMS_VERSION?.trim();
  if (
    configured &&
    configured.length <= MAX_TERMS_VERSION_LENGTH &&
    !hasControlOrLoneSurrogate(configured, false)
  ) {
    return configured;
  }
  return CURRENT_CHAT_TERMS_VERSION;
}

/** Return whether the caller has accepted the active Terms of Use version. */
export async function getTermsAcceptanceStatus(
  db: Db,
  input: GetTermsAcceptanceStatusInput,
  deps?: SafetyServiceDeps,
): Promise<ServiceResult<TermsAcceptanceStatusResponse>> {
  const version = currentTermsVersion(deps?.env);

  const { data, error } = await db
    .from(USER_TERMS_ACCEPTANCES_TABLE)
    .select("accepted_at")
    .eq("user_id", input.userId)
    .eq("terms_version", version)
    .maybeSingle();

  if (error) return internalFailure(error);
  const row = data as Pick<UserTermsAcceptanceRow, "accepted_at"> | null;
  return ok({
    currentVersion: version,
    accepted: Boolean(row),
    acceptedAt: row?.accepted_at ?? null,
  });
}

/** Record acceptance of the active Terms of Use version; rejects stale/unknown versions. */
export async function recordTermsAcceptance(
  db: Db,
  input: RecordTermsAcceptanceInput,
  deps?: SafetyServiceDeps,
): Promise<ServiceResult<TermsAcceptanceStatusResponse>> {
  const version = currentTermsVersion(deps?.env);

  if (
    typeof input.termsVersion !== "string" ||
    input.termsVersion.length === 0 ||
    input.termsVersion.length > MAX_TERMS_VERSION_LENGTH ||
    input.termsVersion !== version
  ) {
    return failure(
      "validation",
      "termsVersion must match the current Terms of Use version.",
      "invalid_terms_version",
    );
  }

  const { data: inserted, error: upsertError } = await db
    .from(USER_TERMS_ACCEPTANCES_TABLE)
    .upsert(
      {
        user_id: input.userId,
        terms_version: version,
      },
      {
        onConflict: "user_id,terms_version",
        ignoreDuplicates: true,
      },
    )
    .select("accepted_at")
    .maybeSingle();

  if (upsertError) return internalFailure(upsertError);

  if (inserted) {
    const row = inserted as Pick<UserTermsAcceptanceRow, "accepted_at">;
    await auditWriter(db, deps)({
      userId: input.userId,
      action: "safety.terms.accepted",
      surface: "safety",
      detail: { termsVersion: version },
    });
    return ok({
      currentVersion: version,
      accepted: true,
      acceptedAt: row.accepted_at,
    });
  }

  const { data: existing, error: selectError } = await db
    .from(USER_TERMS_ACCEPTANCES_TABLE)
    .select("accepted_at")
    .eq("user_id", input.userId)
    .eq("terms_version", version)
    .single();

  if (selectError) return internalFailure(selectError);
  const row = existing as Pick<UserTermsAcceptanceRow, "accepted_at">;
  return ok({
    currentVersion: version,
    accepted: true,
    acceptedAt: row.accepted_at,
  });
}

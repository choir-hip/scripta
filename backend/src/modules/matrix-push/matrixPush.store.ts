import type {
  MatrixPushDevice,
  RegisterMatrixPushDeviceResponse,
} from "@mike/contracts";
import { recordAudit, type AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import { resolveMatrixPushGatewayUrl } from "./matrixPush.config";
import type {
  MatrixPushPlatform,
  MatrixPushRegistrationRow,
} from "./matrixPush.types";

export const MATRIX_PUSH_REGISTRATIONS_TABLE = "matrix_push_registrations";

const REGISTRATION_COLUMNS =
  "id, user_id, device_id, platform, app_id, pushkey, created_at, updated_at";

const MAX_DEVICE_ID_LENGTH = 255;
const MAX_APP_ID_LENGTH = 255;
const MAX_PUSHKEY_LENGTH = 4096;
const UNIQUE_VIOLATION = "23505";
const MAX_UPSERT_ATTEMPTS = 4;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const WHITESPACE = /\s/;
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export interface PushStoreDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly gatewayUrl?: string | null;
  readonly now?: () => Date;
  readonly audit?: (event: AuditEventInput) => Promise<void>;
}

function validateBoundedIdentifier(
  raw: unknown,
  field: string,
  code: string,
  maxChars: number,
  allowWhitespace: boolean,
): ServiceResult<string> {
  if (typeof raw !== "string") {
    return failure("validation", `${field} must be a string.`, code);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxChars) {
    return failure(
      "validation",
      `${field} must be between 1 and ${maxChars} characters.`,
      code,
    );
  }
  if (
    CONTROL_CHARS.test(trimmed) ||
    LONE_SURROGATE.test(trimmed) ||
    (!allowWhitespace && WHITESPACE.test(trimmed))
  ) {
    return failure(
      "validation",
      `${field} contains disallowed characters.`,
      code,
    );
  }
  return ok(trimmed);
}

function validatePlatform(raw: unknown): ServiceResult<MatrixPushPlatform> {
  if (raw === "ios" || raw === "android") {
    return ok(raw);
  }
  return failure(
    "validation",
    "platform must be 'ios' or 'android'.",
    "invalid_push_platform",
  );
}

function toMatrixPushDevice(row: MatrixPushRegistrationRow): MatrixPushDevice {
  return {
    id: row.id,
    deviceId: row.device_id,
    platform: row.platform,
    appId: row.app_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function emitAudit(
  db: Db,
  deps: PushStoreDeps | undefined,
  event: AuditEventInput,
): Promise<void> {
  try {
    await (deps?.audit ?? ((entry: AuditEventInput) => recordAudit(db, entry)))(event);
  } catch {
    // Audit writes are best-effort and must never fail registration mutations.
  }
}

export async function upsertPushRegistration(
  db: Db,
  input: {
    userId: string;
    deviceId: unknown;
    platform: unknown;
    appId: unknown;
    pushkey: unknown;
  },
  deps?: PushStoreDeps,
): Promise<ServiceResult<RegisterMatrixPushDeviceResponse>> {
  const deviceId = validateBoundedIdentifier(
    input.deviceId,
    "deviceId",
    "invalid_device_id",
    MAX_DEVICE_ID_LENGTH,
    true,
  );
  if (!deviceId.ok) return deviceId;

  const platform = validatePlatform(input.platform);
  if (!platform.ok) return platform;

  const appId = validateBoundedIdentifier(
    input.appId,
    "appId",
    "invalid_app_id",
    MAX_APP_ID_LENGTH,
    false,
  );
  if (!appId.ok) return appId;

  const pushkey = validateBoundedIdentifier(
    input.pushkey,
    "pushkey",
    "invalid_pushkey",
    MAX_PUSHKEY_LENGTH,
    false,
  );
  if (!pushkey.ok) return pushkey;

  const gatewayUrl =
    deps?.gatewayUrl !== undefined
      ? deps.gatewayUrl
      : resolveMatrixPushGatewayUrl(deps?.env);
  if (!gatewayUrl) {
    return failure(
      "unavailable",
      "Push gateway URL is not configured.",
      "push_gateway_unconfigured",
    );
  }

  const nowIso = (deps?.now ?? (() => new Date()))().toISOString();
  let row: MatrixPushRegistrationRow | null = null;
  let lastError: unknown = null;

  for (let attempt = 0; attempt < MAX_UPSERT_ATTEMPTS; attempt += 1) {
    const { data: existingData, error: findError } = await db
      .from(MATRIX_PUSH_REGISTRATIONS_TABLE)
      .select(REGISTRATION_COLUMNS)
      .eq("app_id", appId.data)
      .eq("pushkey", pushkey.data)
      .maybeSingle();

    if (findError) return internalFailure(findError);

    const existing = (existingData as MatrixPushRegistrationRow | null) ?? null;

    if (existing && existing.user_id === input.userId) {
      const { data: updatedData, error: updateError } = await db
        .from(MATRIX_PUSH_REGISTRATIONS_TABLE)
        .update({
          device_id: deviceId.data,
          platform: platform.data,
          updated_at: nowIso,
        })
        .eq("id", existing.id)
        .eq("user_id", input.userId)
        .select(REGISTRATION_COLUMNS)
        .maybeSingle();

      if (updateError) return internalFailure(updateError);
      if (updatedData) {
        row = updatedData as MatrixPushRegistrationRow;
        break;
      }
      // Concurrent delete removed the row between lookup and update; retry.
      continue;
    }

    if (existing && existing.user_id !== input.userId) {
      // Reassigned device: remove the prior user's stale registration before
      // inserting a brand-new row with a fresh UUID owned by the new user.
      const { error: deleteError } = await db
        .from(MATRIX_PUSH_REGISTRATIONS_TABLE)
        .delete()
        .eq("app_id", appId.data)
        .eq("pushkey", pushkey.data)
        .neq("user_id", input.userId);

      if (deleteError) return internalFailure(deleteError);
    }

    const { data: insertedData, error: insertError } = await db
      .from(MATRIX_PUSH_REGISTRATIONS_TABLE)
      .insert({
        user_id: input.userId,
        device_id: deviceId.data,
        platform: platform.data,
        app_id: appId.data,
        pushkey: pushkey.data,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select(REGISTRATION_COLUMNS)
      .single();

    if (!insertError) {
      row = insertedData as MatrixPushRegistrationRow;
      break;
    }

    if ((insertError as { code?: unknown }).code === UNIQUE_VIOLATION) {
      lastError = insertError;
      continue;
    }

    return internalFailure(insertError);
  }

  if (!row) {
    return internalFailure(
      lastError ?? new Error("Failed to upsert push registration after retries."),
    );
  }
  await emitAudit(db, deps, {
    userId: input.userId,
    action: "matrix_push.device.registered",
    surface: "matrix-push",
    detail: {
      registrationId: row.id,
      deviceId: row.device_id,
      platform: row.platform,
      appId: row.app_id,
    },
  });

  return ok({
    device: toMatrixPushDevice(row),
    pusher_config: {
      kind: "http",
      app_id: row.app_id,
      pushkey: row.pushkey,
      data: {
        url: gatewayUrl,
        format: "event_id_only",
      },
    },
  });
}

export async function listPushRegistrationsForUser(
  db: Db,
  input: { userId: string },
): Promise<ServiceResult<MatrixPushDevice[]>> {
  const { data, error } = await db
    .from(MATRIX_PUSH_REGISTRATIONS_TABLE)
    .select(REGISTRATION_COLUMNS)
    .eq("user_id", input.userId)
    .order("created_at", { ascending: false });

  if (error) return internalFailure(error);

  const rows = (data ?? []) as MatrixPushRegistrationRow[];
  return ok(rows.map(toMatrixPushDevice));
}

export async function deletePushRegistration(
  db: Db,
  input: { userId: string; registrationId: unknown },
  deps?: PushStoreDeps,
): Promise<ServiceResult<{ deleted: true }>> {
  if (
    typeof input.registrationId !== "string" ||
    !UUID_PATTERN.test(input.registrationId)
  ) {
    return failure(
      "validation",
      "Push registration id must be a valid UUID.",
      "invalid_registration_id",
    );
  }

  const { data, error } = await db
    .from(MATRIX_PUSH_REGISTRATIONS_TABLE)
    .delete()
    .eq("id", input.registrationId)
    .eq("user_id", input.userId)
    .select("id")
    .maybeSingle();

  if (error) return internalFailure(error);
  if (!data) {
    return failure(
      "not_found",
      "Push registration not found.",
      "push_registration_not_found",
    );
  }

  await emitAudit(db, deps, {
    userId: input.userId,
    action: "matrix_push.device.deleted",
    surface: "matrix-push",
    detail: {
      registrationId: input.registrationId,
    },
  });

  return ok({ deleted: true });
}

export async function deletePushRegistrationsForUser(
  db: Db,
  userId: string,
): Promise<ServiceResult<{ deletedCount: number }>> {
  if (typeof userId !== "string" || !userId.trim()) {
    return failure("validation", "userId is required.", "invalid_user_id");
  }

  const { data, error } = await db
    .from(MATRIX_PUSH_REGISTRATIONS_TABLE)
    .delete()
    .eq("user_id", userId)
    .select("id");

  if (error) return internalFailure(error);

  return ok({ deletedCount: Array.isArray(data) ? data.length : 0 });
}

export async function findRegistrationsByAppAndPushkeys(
  db: Db,
  targets: ReadonlyArray<{ appId: string; pushkey: string }>,
): Promise<ServiceResult<MatrixPushRegistrationRow[]>> {
  if (targets.length === 0) return ok([]);

  const uniquePushkeys = [...new Set(targets.map((target) => target.pushkey))];
  const { data, error } = await db
    .from(MATRIX_PUSH_REGISTRATIONS_TABLE)
    .select(REGISTRATION_COLUMNS)
    .in("pushkey", uniquePushkeys)
    .order("updated_at", { ascending: false })
    .order("id", { ascending: true });

  if (error) return internalFailure(error);

  const wantedPairs = new Set(
    targets.map((target) => `${target.appId}\u0000${target.pushkey}`),
  );
  const rows = (data ?? []) as MatrixPushRegistrationRow[];
  return ok(
    rows.filter((row) => wantedPairs.has(`${row.app_id}\u0000${row.pushkey}`)),
  );
}

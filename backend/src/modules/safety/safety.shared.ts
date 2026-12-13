import { recordAudit, type AuditEventInput } from "../../lib/audit";
import type { Db } from "../../lib/db";
import { failure, ok, type ServiceResult } from "../../lib/serviceResult";
import { SAFETY_TEXT_MAX_CHARS, type SafetyServiceDeps } from "./safety.types";

const MAX_MATRIX_ID_LENGTH = 255;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MATRIX_SERVER_NAME_PATTERN =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?$/;
const MATRIX_LOCALPART_PATTERN = /^[^\s:]+$/;
const MATRIX_ROOM_ID_PATTERN =
  /^![A-Za-z0-9._~+-]+(?::([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?)?$/;
const MATRIX_EVENT_ID_PATTERN =
  /^\$[A-Za-z0-9._~+/=-]+(?::([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?)?$/;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_WHITESPACE = /[\u0000-\u001f\u007f-\u009f\s]/;
// eslint-disable-next-line no-control-regex
const DISALLOWED_TEXT_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  return true;
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isValidServerName(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_MATRIX_ID_LENGTH
  ) {
    return false;
  }
  if (CONTROL_OR_WHITESPACE.test(value) || LONE_SURROGATE.test(value)) {
    return false;
  }
  const match = MATRIX_SERVER_NAME_PATTERN.exec(value);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
  }
  return true;
}

export function normalizeServerName(server: string): string {
  return server.toLowerCase();
}

export function parseMatrixUserId(
  value: unknown,
): { userId: string; serverName: string } | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_MATRIX_ID_LENGTH
  ) {
    return null;
  }
  if (CONTROL_OR_WHITESPACE.test(value) || LONE_SURROGATE.test(value)) {
    return null;
  }
  if (!value.startsWith("@")) return null;
  const colon = value.indexOf(":");
  if (colon < 2) return null;
  const localpart = value.slice(1, colon);
  if (!MATRIX_LOCALPART_PATTERN.test(localpart)) return null;
  const server = value.slice(colon + 1);
  if (!isValidServerName(server)) return null;
  const serverName = normalizeServerName(server);
  return { userId: `@${localpart}:${serverName}`, serverName };
}

export function parseMatrixRoomId(
  value: unknown,
): { roomId: string; serverName: string | null } | null {
  if (
    typeof value !== "string" ||
    value.length < 2 ||
    value.length > MAX_MATRIX_ID_LENGTH
  ) {
    return null;
  }
  if (CONTROL_OR_WHITESPACE.test(value) || LONE_SURROGATE.test(value)) {
    return null;
  }
  if (!MATRIX_ROOM_ID_PATTERN.test(value)) return null;
  const colon = value.indexOf(":");
  if (colon === -1) return { roomId: value, serverName: null };
  const server = value.slice(colon + 1);
  if (!isValidServerName(server)) return null;
  return { roomId: value, serverName: normalizeServerName(server) };
}

export function isValidMatrixEventId(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length < 2 ||
    value.length > MAX_MATRIX_ID_LENGTH
  ) {
    return false;
  }
  if (CONTROL_OR_WHITESPACE.test(value) || LONE_SURROGATE.test(value)) {
    return false;
  }
  if (!MATRIX_EVENT_ID_PATTERN.test(value)) return false;
  const colon = value.indexOf(":");
  if (colon === -1) return true;
  return isValidServerName(value.slice(colon + 1));
}

export function validateOptionalBoundedText(
  raw: unknown,
  field: string,
  code: string,
  maxChars = SAFETY_TEXT_MAX_CHARS,
): ServiceResult<string | null> {
  if (raw === undefined || raw === null) return ok(null);
  if (typeof raw !== "string") {
    return failure("validation", `${field} must be a string.`, code);
  }
  if (DISALLOWED_TEXT_CONTROLS.test(raw) || LONE_SURROGATE.test(raw)) {
    return failure(
      "validation",
      `${field} must not contain control characters.`,
      code,
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return ok(null);
  if ([...trimmed].length > maxChars) {
    return failure(
      "validation",
      `${field} must be at most ${maxChars} characters.`,
      code,
    );
  }
  return ok(trimmed);
}

export function auditWriter(
  db: Db,
  deps?: SafetyServiceDeps,
): (event: AuditEventInput) => Promise<void> {
  return deps?.audit ?? ((event) => recordAudit(db, event));
}

export function hasControlOrLoneSurrogate(value: string, allowLineBreaks = false): boolean {
  if (LONE_SURROGATE.test(value)) return true;
  return allowLineBreaks
    ? DISALLOWED_TEXT_CONTROLS.test(value)
    : CONTROL_OR_WHITESPACE.test(value);
}

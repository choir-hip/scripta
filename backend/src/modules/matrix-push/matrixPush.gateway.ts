import type { Db } from "../../lib/db";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import { readMatrixPushConfig } from "./matrixPush.config";
import { createDefaultPushProviderRegistry } from "./matrixPush.providers";
import { findRegistrationsByAppAndPushkeys } from "./matrixPush.store";
import type {
  MatrixPushRegistrationRow,
  ParsedSygnalDevice,
  ParsedSygnalNotification,
  PushProviderRegistry,
  SygnalNotifyResponse,
} from "./matrixPush.types";

export const AGENT_EMBED_EVENT_TYPE = "x.artifact.embed" as const;
export const AGENT_SENDER_PATTERN = /^@a[a-z2-7]{20}:/;

const MAX_ID_LENGTH = 255;
const MAX_PUSHKEY_LENGTH = 4096;
const MAX_DEVICES_PER_NOTIFY = 500;
const MAX_UNREAD_COUNT = 1_000_000;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const WHITESPACE = /\s/;
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const SERVER_NAME =
  /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?$/;

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  if (hasOwn(value, "__proto__")) return false;
  return true;
}

function isOpaqueMatrixId(value: unknown, maxLength = MAX_ID_LENGTH): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    !LONE_SURROGATE.test(value) &&
    !CONTROL_CHARS.test(value) &&
    !WHITESPACE.test(value)
  );
}

function isValidEventId(value: unknown): value is string {
  return isOpaqueMatrixId(value) && /^\$\S+$/.test(value);
}

function isValidRoomId(value: unknown): value is string {
  return isOpaqueMatrixId(value) && /^!\S+$/.test(value);
}

function isValidMatrixUserId(value: unknown): value is string {
  if (!isOpaqueMatrixId(value) || !value.startsWith("@")) return false;
  const colon = value.indexOf(":");
  if (colon < 2) return false;
  const server = value.slice(colon + 1);
  const match = SERVER_NAME.exec(server);
  return match !== null && (match[1] === undefined || Number(match[1]) <= 65_535);
}

/**
 * S6 O16 Agent-Embed Push Suppression:
 * Agent artifact deliveries (`x.artifact.embed` or `@a[a-z2-7]{20}:...` sender)
 * must not buzz phones.
 */
export function isSuppressedAgentNotification(
  eventType: string | null,
  sender: string | null,
): boolean {
  return (
    eventType === AGENT_EMBED_EVENT_TYPE ||
    (sender !== null && AGENT_SENDER_PATTERN.test(sender))
  );
}

/**
 * Validate Sygnal `POST /_matrix/push/v1/notify` payload and strip/discard
 * every content-bearing field (`content`, `sender_display_name`, `room_name`,
 * `room_alias`, `sender`, and any extra fields).
 */
export function parseAndStripSygnalNotification(
  rawBody: unknown,
): ServiceResult<ParsedSygnalNotification> {
  if (!isPlainObject(rawBody) || !isPlainObject(rawBody.notification)) {
    return failure(
      "validation",
      "Request body must contain a notification object.",
      "invalid_push_notification",
    );
  }

  const notification = rawBody.notification;

  if (!isValidEventId(notification.event_id)) {
    return failure(
      "validation",
      "notification.event_id must be a valid Matrix event ID.",
      "invalid_event_id",
    );
  }
  const eventId = notification.event_id;

  if (!isValidRoomId(notification.room_id)) {
    return failure(
      "validation",
      "notification.room_id must be a valid Matrix room ID.",
      "invalid_room_id",
    );
  }
  const roomId = notification.room_id;

  let eventType: string | null = null;
  if (notification.type !== undefined && notification.type !== null) {
    if (!isOpaqueMatrixId(notification.type)) {
      return failure(
        "validation",
        "notification.type must be a valid event type string.",
        "invalid_event_type",
      );
    }
    eventType = notification.type;
  }

  // `sender` is validated and read ONLY for O16 agent suppression; it is
  // never copied onto `dispatchPayload`, never forwarded, and never logged.
  let senderForSuppression: string | null = null;
  if (notification.sender !== undefined && notification.sender !== null) {
    if (!isValidMatrixUserId(notification.sender)) {
      return failure(
        "validation",
        "notification.sender must be a valid Matrix user ID.",
        "invalid_sender",
      );
    }
    senderForSuppression = notification.sender;
  }

  let unreadCount: number | undefined;
  if (notification.counts !== undefined && notification.counts !== null) {
    if (!isPlainObject(notification.counts)) {
      return failure(
        "validation",
        "notification.counts must be an object.",
        "invalid_counts",
      );
    }
    const rawUnread = notification.counts.unread;
    if (rawUnread !== undefined && rawUnread !== null) {
      if (
        typeof rawUnread !== "number" ||
        !Number.isInteger(rawUnread) ||
        rawUnread < 0 ||
        rawUnread > MAX_UNREAD_COUNT
      ) {
        return failure(
          "validation",
          "notification.counts.unread must be a non-negative integer.",
          "invalid_unread_count",
        );
      }
      unreadCount = rawUnread;
    }
  }

  if (!Array.isArray(notification.devices)) {
    return failure(
      "validation",
      "notification.devices must be an array.",
      "invalid_devices",
    );
  }
  if (notification.devices.length > MAX_DEVICES_PER_NOTIFY) {
    return failure(
      "validation",
      `notification.devices must contain at most ${MAX_DEVICES_PER_NOTIFY} entries.`,
      "too_many_devices",
    );
  }

  const devices: ParsedSygnalDevice[] = [];
  for (const rawDevice of notification.devices) {
    if (!isPlainObject(rawDevice)) {
      return failure(
        "validation",
        "Each device entry must be an object.",
        "invalid_device",
      );
    }
    if (!isOpaqueMatrixId(rawDevice.app_id)) {
      return failure(
        "validation",
        "device.app_id must be a non-empty string.",
        "invalid_app_id",
      );
    }
    if (!isOpaqueMatrixId(rawDevice.pushkey, MAX_PUSHKEY_LENGTH)) {
      return failure(
        "validation",
        "device.pushkey must be a non-empty string.",
        "invalid_pushkey",
      );
    }
    if (rawDevice.data !== undefined && rawDevice.data !== null) {
      if (!isPlainObject(rawDevice.data)) {
        return failure(
          "validation",
          "device.data must be an object when provided.",
          "invalid_device_data",
        );
      }
      if (
        rawDevice.data.format !== undefined &&
        rawDevice.data.format !== null &&
        typeof rawDevice.data.format !== "string"
      ) {
        return failure(
          "validation",
          "device.data.format must be a string when provided.",
          "invalid_device_data",
        );
      }
    }
    devices.push({
      appId: rawDevice.app_id,
      pushkey: rawDevice.pushkey,
    });
  }

  const suppressAgentPush = isSuppressedAgentNotification(
    eventType,
    senderForSuppression,
  );

  return ok({
    suppressAgentPush,
    dispatchPayload: {
      eventId,
      roomId,
      ...(unreadCount !== undefined ? { unreadCount } : {}),
    },
    devices,
  });
}

export interface SygnalNotifyDeps {
  readonly providers?: PushProviderRegistry;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}

export async function processSygnalNotify(
  db: Db,
  rawBody: unknown,
  deps: SygnalNotifyDeps = {},
): Promise<ServiceResult<SygnalNotifyResponse>> {
  const parsed = parseAndStripSygnalNotification(rawBody);
  if (!parsed.ok) return parsed;

  if (parsed.data.suppressAgentPush || parsed.data.devices.length === 0) {
    return ok({ rejected: [] });
  }

  const registrationsRes = await findRegistrationsByAppAndPushkeys(
    db,
    parsed.data.devices,
  );
  if (!registrationsRes.ok) return registrationsRes;

  const registrationByKey = new Map<string, MatrixPushRegistrationRow>();
  const conflictingKeys = new Set<string>();
  for (const row of registrationsRes.data) {
    const key = `${row.app_id}\u0000${row.pushkey}`;
    if (conflictingKeys.has(key)) continue;
    const existing = registrationByKey.get(key);
    if (existing) {
      if (existing.platform !== row.platform) {
        conflictingKeys.add(key);
        registrationByKey.delete(key);
      }
      continue;
    }
    registrationByKey.set(key, row);
  }

  const providers =
    deps.providers ??
    createDefaultPushProviderRegistry(readMatrixPushConfig(deps.env));

  const rejectedSet = new Set<string>();
  for (const device of parsed.data.devices) {
    const key = `${device.appId}\u0000${device.pushkey}`;
    if (conflictingKeys.has(key)) {
      // Fail closed on conflicting platform rows: skip dispatch rather than
      // sending a token to the wrong provider.
      continue;
    }
    const registration = registrationByKey.get(key);
    if (!registration) {
      rejectedSet.add(device.pushkey);
      continue;
    }

    const adapter = providers[registration.platform];
    let outcome;
    try {
      outcome = await adapter.send(
        {
          appId: registration.app_id,
          pushkey: registration.pushkey,
          platform: registration.platform,
        },
        parsed.data.dispatchPayload,
        deps.signal,
      );
    } catch (error) {
      return internalFailure(error);
    }

    if (outcome.outcome === "rejected") {
      rejectedSet.add(device.pushkey);
    }
  }

  return ok({ rejected: [...rejectedSet] });
}

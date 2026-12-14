import type {
  ApnsAdapterConfig,
  ApnsPayload,
  FcmAdapterConfig,
  FcmPayload,
  MatrixPushConfig,
  PushDeliveryOutcome,
  PushDeliveryTarget,
  PushDispatchPayload,
  PushProviderRegistry,
} from "./matrixPush.types";

/**
 * Strictly content-free iOS APNs payload builder.
 * Never carries sender, room name, message text, or product name.
 */
export function buildApnsPayload(payload: PushDispatchPayload): ApnsPayload {
  const badge =
    typeof payload.unreadCount === "number" &&
    Number.isInteger(payload.unreadCount) &&
    payload.unreadCount >= 0
      ? payload.unreadCount
      : undefined;

  return {
    aps: {
      alert: {
        body: "New message",
      },
      "mutable-content": 1,
      ...(badge !== undefined ? { badge } : {}),
    },
    event_id: payload.eventId,
    room_id: payload.roomId,
  };
}

/**
 * Strictly content-free data-only Android FCM payload builder.
 * Never emits a `notification` block and never carries message text, sender, or room name.
 */
export function buildFcmPayload(payload: PushDispatchPayload): FcmPayload {
  const unreadCount =
    typeof payload.unreadCount === "number" &&
    Number.isInteger(payload.unreadCount) &&
    payload.unreadCount >= 0
      ? String(payload.unreadCount)
      : undefined;

  return {
    event_id: payload.eventId,
    room_id: payload.roomId,
    ...(unreadCount !== undefined ? { unread_count: unreadCount } : {}),
  };
}

export interface PushProviderTransportDeps {
  readonly sendApns?: (
    target: PushDeliveryTarget,
    payload: ApnsPayload,
    config: ApnsAdapterConfig,
    signal?: AbortSignal,
  ) => Promise<PushDeliveryOutcome>;
  readonly sendFcm?: (
    target: PushDeliveryTarget,
    payload: FcmPayload,
    config: FcmAdapterConfig,
    signal?: AbortSignal,
  ) => Promise<PushDeliveryOutcome>;
}

/**
 * Default APNs/FCM provider registry.
 * Fails closed (`{ outcome: "unconfigured" }`) when credentials are not
 * configured or no delivery transport is wired, making zero network calls.
 */
export function createDefaultPushProviderRegistry(
  config: Pick<MatrixPushConfig, "apns" | "fcm">,
  deps: PushProviderTransportDeps = {},
): PushProviderRegistry {
  return {
    ios: {
      async send(target, payload, signal) {
        if (!config.apns || !deps.sendApns) {
          return { outcome: "unconfigured" };
        }
        const strictPayload = buildApnsPayload(payload);
        return deps.sendApns(target, strictPayload, config.apns, signal);
      },
    },
    android: {
      async send(target, payload, signal) {
        if (!config.fcm || !deps.sendFcm) {
          return { outcome: "unconfigured" };
        }
        const strictPayload = buildFcmPayload(payload);
        return deps.sendFcm(target, strictPayload, config.fcm, signal);
      },
    },
  };
}

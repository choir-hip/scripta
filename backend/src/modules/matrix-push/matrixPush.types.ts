import type { MatrixPushPlatform } from "@mike/contracts";

export const MATRIX_PUSH_PLATFORMS = ["ios", "android"] as const;
export type { MatrixPushPlatform };

export interface MatrixPushRegistrationRow {
  id: string;
  user_id: string;
  device_id: string;
  platform: MatrixPushPlatform;
  app_id: string;
  pushkey: string;
  created_at: string;
  updated_at: string;
}

export interface ApnsAdapterConfig {
  readonly keyId: string;
  readonly teamId: string;
  readonly privateKeyPem: string;
  readonly topic: string;
  readonly environment: "production" | "sandbox";
}

export interface FcmAdapterConfig {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKeyPem: string;
}

export interface MatrixPushConfig {
  readonly enabled: boolean;
  readonly sharedSecret: string | null;
  readonly sharedSecretValid: boolean;
  readonly gatewayUrl: string | null;
  readonly apns: ApnsAdapterConfig | null;
  readonly fcm: FcmAdapterConfig | null;
}

/**
 * Strictly content-free push dispatch payload: never carries message text,
 * sender, sender display name, room name, or room alias.
 */
export interface PushDispatchPayload {
  readonly eventId: string;
  readonly roomId: string;
  readonly unreadCount?: number;
}

/** Strict iOS APNs payload allowlist. */
export interface ApnsPayload {
  readonly aps: {
    readonly alert: {
      readonly body: "New message";
    };
    readonly "mutable-content": 1;
    readonly badge?: number;
  };
  readonly event_id: string;
  readonly room_id: string;
}

/** Strict Android FCM data-only payload allowlist (no `notification` block). */
export interface FcmPayload {
  readonly event_id: string;
  readonly room_id: string;
  readonly unread_count?: string;
}

export type PushDeliveryOutcome =
  | { readonly outcome: "sent" }
  | { readonly outcome: "rejected" }
  | { readonly outcome: "unconfigured" }
  | { readonly outcome: "failed" };

export interface PushDeliveryTarget {
  readonly appId: string;
  readonly pushkey: string;
  readonly platform: MatrixPushPlatform;
}

export interface PushProviderAdapter {
  send(
    target: PushDeliveryTarget,
    payload: PushDispatchPayload,
    signal?: AbortSignal,
  ): Promise<PushDeliveryOutcome>;
}

export interface PushProviderRegistry {
  readonly ios: PushProviderAdapter;
  readonly android: PushProviderAdapter;
}

export interface ParsedSygnalDevice {
  readonly appId: string;
  readonly pushkey: string;
}

export interface ParsedSygnalNotification {
  readonly suppressAgentPush: boolean;
  readonly dispatchPayload: PushDispatchPayload;
  readonly devices: readonly ParsedSygnalDevice[];
}

export interface SygnalNotifyResponse {
  readonly rejected: string[];
}

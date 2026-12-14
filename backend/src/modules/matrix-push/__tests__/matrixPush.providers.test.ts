import { describe, expect, it, vi } from "vitest";
import { BRAND } from "../../../lib/brand";
import {
  buildApnsPayload,
  buildFcmPayload,
  createDefaultPushProviderRegistry,
  type ApnsAdapterConfig,
  type ApnsPayload,
  type FcmAdapterConfig,
  type FcmPayload,
  type PushDeliveryOutcome,
  type PushDeliveryTarget,
} from "../matrixPush.service";

describe("matrixPush.providers", () => {
  it("builds strictly content-free iOS APNs payloads with 'New message' and zero product name", () => {
    const withBadge = buildApnsPayload({
      eventId: "$evt1:home.test",
      roomId: "!room1:home.test",
      unreadCount: 3,
    });
    expect(withBadge).toEqual({
      aps: {
        alert: {
          body: "New message",
        },
        "mutable-content": 1,
        badge: 3,
      },
      event_id: "$evt1:home.test",
      room_id: "!room1:home.test",
    });
    expect(JSON.stringify(withBadge).toLowerCase()).not.toContain(
      BRAND.name.toLowerCase(),
    );

    const withoutBadge = buildApnsPayload({
      eventId: "$evt2:home.test",
      roomId: "!room2:home.test",
    });
    expect(withoutBadge).toEqual({
      aps: {
        alert: {
          body: "New message",
        },
        "mutable-content": 1,
      },
      event_id: "$evt2:home.test",
      room_id: "!room2:home.test",
    });
    expect("badge" in withoutBadge.aps).toBe(false);
  });

  it("builds strictly data-only Android FCM payloads with no notification block", () => {
    const withUnread = buildFcmPayload({
      eventId: "$evt1:home.test",
      roomId: "!room1:home.test",
      unreadCount: 5,
    });
    expect(withUnread).toEqual({
      event_id: "$evt1:home.test",
      room_id: "!room1:home.test",
      unread_count: "5",
    });
    expect("notification" in withUnread).toBe(false);

    const withoutUnread = buildFcmPayload({
      eventId: "$evt2:home.test",
      roomId: "!room2:home.test",
    });
    expect(withoutUnread).toEqual({
      event_id: "$evt2:home.test",
      room_id: "!room2:home.test",
    });
    expect("unread_count" in withoutUnread).toBe(false);
  });

  it("fails closed with outcome 'unconfigured' when APNs/FCM credentials or transports are absent", async () => {
    const registry = createDefaultPushProviderRegistry({ apns: null, fcm: null });
    const payload = {
      eventId: "$evt1:home.test",
      roomId: "!room1:home.test",
      unreadCount: 1,
    };

    expect(
      await registry.ios.send(
        { appId: "org.example.ios", pushkey: "apns-tok-1", platform: "ios" },
        payload,
      ),
    ).toEqual({ outcome: "unconfigured" });
    expect(
      await registry.android.send(
        { appId: "org.example.android", pushkey: "fcm-tok-1", platform: "android" },
        payload,
      ),
    ).toEqual({ outcome: "unconfigured" });

    // Even when config is present without a wired transport, fail closed (no network calls).
    const noTransportRegistry = createDefaultPushProviderRegistry({
      apns: {
        keyId: "KEY1",
        teamId: "TEAM1",
        privateKeyPem: "placeholder",
        topic: "org.example.ios",
        environment: "production",
      },
      fcm: {
        projectId: "proj-1",
        clientEmail: "push@example.test",
        privateKeyPem: "placeholder",
      },
    });
    expect(
      await noTransportRegistry.ios.send(
        { appId: "org.example.ios", pushkey: "apns-tok-1", platform: "ios" },
        payload,
      ),
    ).toEqual({ outcome: "unconfigured" });
    expect(
      await noTransportRegistry.android.send(
        { appId: "org.example.android", pushkey: "fcm-tok-1", platform: "android" },
        payload,
      ),
    ).toEqual({ outcome: "unconfigured" });
  });

  it("passes strictly built payloads when a transport is injected", async () => {
    const sendApns = vi.fn<
      (
        target: PushDeliveryTarget,
        payload: ApnsPayload,
        config: ApnsAdapterConfig,
        signal?: AbortSignal,
      ) => Promise<PushDeliveryOutcome>
    >(async () => ({ outcome: "sent" }));
    const sendFcm = vi.fn<
      (
        target: PushDeliveryTarget,
        payload: FcmPayload,
        config: FcmAdapterConfig,
        signal?: AbortSignal,
      ) => Promise<PushDeliveryOutcome>
    >(async () => ({ outcome: "sent" }));
    const registry = createDefaultPushProviderRegistry(
      {
        apns: {
          keyId: "KEY1",
          teamId: "TEAM1",
          privateKeyPem: "placeholder",
          topic: "org.example.ios",
          environment: "production",
        },
        fcm: {
          projectId: "proj-1",
          clientEmail: "push@example.test",
          privateKeyPem: "placeholder",
        },
      },
      { sendApns, sendFcm },
    );

    const extraPayload = {
      eventId: "$evt1:home.test",
      roomId: "!room1:home.test",
      unreadCount: 2,
      // Simulate accidental extra property at runtime
      content: { body: "SECRET TEXT" },
      sender: "@alice:home.test",
    } as unknown as Parameters<typeof registry.ios.send>[1];

    await registry.ios.send(
      { appId: "org.example.ios", pushkey: "apns-tok-1", platform: "ios" },
      extraPayload,
    );
    await registry.android.send(
      { appId: "org.example.android", pushkey: "fcm-tok-1", platform: "android" },
      extraPayload,
    );

    expect(sendApns).toHaveBeenCalledOnce();
    expect(sendApns.mock.calls[0]![1]).toEqual({
      aps: { alert: { body: "New message" }, "mutable-content": 1, badge: 2 },
      event_id: "$evt1:home.test",
      room_id: "!room1:home.test",
    });

    expect(sendFcm).toHaveBeenCalledOnce();
    expect(sendFcm.mock.calls[0]![1]).toEqual({
      event_id: "$evt1:home.test",
      room_id: "!room1:home.test",
      unread_count: "2",
    });
  });
});

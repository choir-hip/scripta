import { describe, expect, it, vi } from "vitest";
import type { Db } from "../../../lib/db";
import {
  isSuppressedAgentNotification,
  parseAndStripSygnalNotification,
  processSygnalNotify,
  type MatrixPushRegistrationRow,
  type PushProviderRegistry,
} from "../matrixPush.service";

function makeLookupDb(registrations: MatrixPushRegistrationRow[]): Db {
  return {
    from() {
      let pushkeys: unknown[] = [];
      const orders: Array<{ col: string; ascending: boolean }> = [];
      const builder: Record<string, unknown> = {
        select() {
          return builder;
        },
        in(_col: string, vals: unknown[]) {
          pushkeys = vals;
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orders.push({ col, ascending: opts?.ascending !== false });
          return builder;
        },
        then(onF: (v: unknown) => unknown) {
          const matched = registrations
            .filter((r) => pushkeys.includes(r.pushkey))
            .map((r) => ({ ...r }));
          if (orders.length > 0) {
            matched.sort((a, b) => {
              for (const ord of orders) {
                const av = String((a as unknown as Record<string, unknown>)[ord.col] ?? "");
                const bv = String((b as unknown as Record<string, unknown>)[ord.col] ?? "");
                if (av !== bv) {
                  return ord.ascending ? av.localeCompare(bv) : bv.localeCompare(av);
                }
              }
              return 0;
            });
          }
          return Promise.resolve({ data: matched, error: null }).then(onF);
        },
      };
      return builder;
    },
  } as unknown as Db;
}

const REG_IOS: MatrixPushRegistrationRow = {
  id: "11111111-1111-4111-8111-111111111111",
  user_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  device_id: "DEV-IOS",
  platform: "ios",
  app_id: "org.example.ios",
  pushkey: "apns-pushkey-1",
  created_at: "2026-12-13T00:00:00.000Z",
  updated_at: "2026-12-13T00:00:00.000Z",
};

const REG_ANDROID: MatrixPushRegistrationRow = {
  id: "22222222-2222-4222-8222-222222222222",
  user_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  device_id: "DEV-ANDROID",
  platform: "android",
  app_id: "org.example.android",
  pushkey: "fcm-pushkey-1",
  created_at: "2026-12-13T00:00:00.000Z",
  updated_at: "2026-12-13T00:00:00.000Z",
};

describe("matrixPush.gateway", () => {
  it("strips and discards content, sender_display_name, room_name, room_alias, sender, and extra fields", () => {
    const parsed = parseAndStripSygnalNotification({
      extra_top: "SECRET_TOP",
      notification: {
        event_id: "$evt123:home.test",
        room_id: "!room123:home.test",
        type: "m.room.encrypted",
        sender: "@palicebcdefghijklmnop:home.test",
        sender_display_name: "Alice Confidential",
        room_name: "Board Acquisition",
        room_alias: "#board-acq:home.test",
        prio: "high",
        content: {
          msgtype: "m.text",
          body: "TOP SECRET MESSAGE CONTENT",
        },
        counts: {
          unread: 4,
          missed_calls: 2,
        },
        devices: [
          {
            app_id: "org.example.ios",
            pushkey: "apns-pushkey-1",
            pushkey_ts: 1700000,
            data: { format: "event_id_only", custom_secret: "SECRET_DATA" },
            tweaks: { sound: "default" },
          },
        ],
      },
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.data.suppressAgentPush).toBe(false);
    expect(parsed.data.dispatchPayload).toEqual({
      eventId: "$evt123:home.test",
      roomId: "!room123:home.test",
      unreadCount: 4,
    });
    expect(parsed.data.devices).toEqual([
      { appId: "org.example.ios", pushkey: "apns-pushkey-1" },
    ]);

    const serialized = JSON.stringify(parsed.data);
    for (const secret of [
      "SECRET_TOP",
      "Alice Confidential",
      "Board Acquisition",
      "#board-acq",
      "TOP SECRET MESSAGE CONTENT",
      "@palicebcdefghijklmnop:home.test",
      "SECRET_DATA",
      "missed_calls",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("rejects malformed Sygnal payloads with validation failure", () => {
    const badInputs: unknown[] = [
      null,
      [],
      {},
      { notification: null },
      { notification: { room_id: "!r:h", devices: [] } }, // missing event_id
      { notification: { event_id: "bad-id", room_id: "!r:h", devices: [] } },
      { notification: { event_id: "$e:h", room_id: "bad-room", devices: [] } },
      { notification: { event_id: "$e:h", room_id: "!r:h", devices: "not-array" } },
      {
        notification: {
          event_id: "$e:h",
          room_id: "!r:h",
          counts: { unread: -1 },
          devices: [],
        },
      },
      {
        notification: {
          event_id: "$e:h",
          room_id: "!r:h",
          devices: [{ app_id: "", pushkey: "k" }],
        },
      },
      {
        notification: {
          event_id: "$e:h",
          room_id: "!r:h",
          sender: "not-a-mxid",
          devices: [],
        },
      },
    ];

    for (const bad of badInputs) {
      expect(parseAndStripSygnalNotification(bad)).toMatchObject({
        ok: false,
        kind: "validation",
      });
    }
  });

  it("suppresses S6 O16 agent artifact updates by type or @a[a-z2-7]{20}: sender without dispatching", async () => {
    const agentSender = `@a${"bcdefghijklmnopqrstu"}:home.test`;
    expect(agentSender).toMatch(/^@a[a-z2-7]{20}:/);
    expect(isSuppressedAgentNotification("x.artifact.embed", null)).toBe(true);
    expect(isSuppressedAgentNotification("m.room.encrypted", agentSender)).toBe(true);
    expect(
      isSuppressedAgentNotification("m.room.encrypted", `@p${"bcdefghijklmnopqrstu"}:home.test`),
    ).toBe(false);

    const iosSend = vi.fn(async () => ({ outcome: "sent" as const }));
    const androidSend = vi.fn(async () => ({ outcome: "sent" as const }));
    const providers: PushProviderRegistry = {
      ios: { send: iosSend },
      android: { send: androidSend },
    };
    const db = makeLookupDb([REG_IOS, REG_ANDROID]);

    const byType = await processSygnalNotify(
      db,
      {
        notification: {
          event_id: "$evt-embed:home.test",
          room_id: "!room1:home.test",
          type: "x.artifact.embed",
          sender: `@p${"bcdefghijklmnopqrstu"}:home.test`,
          devices: [{ app_id: REG_IOS.app_id, pushkey: REG_IOS.pushkey }],
        },
      },
      { providers },
    );
    expect(byType).toEqual({ ok: true, data: { rejected: [] } });

    const bySender = await processSygnalNotify(
      db,
      {
        notification: {
          event_id: "$evt-enc:home.test",
          room_id: "!room1:home.test",
          type: "m.room.encrypted",
          sender: agentSender,
          devices: [{ app_id: REG_ANDROID.app_id, pushkey: REG_ANDROID.pushkey }],
        },
      },
      { providers },
    );
    expect(bySender).toEqual({ ok: true, data: { rejected: [] } });
    expect(iosSend).not.toHaveBeenCalled();
    expect(androidSend).not.toHaveBeenCalled();
  });

  it("dispatches registered devices by platform and returns rejected tokens only for unregistered or permanently rejected tokens", async () => {
    const iosSend = vi.fn<
      (
        target: { appId: string; pushkey: string; platform: "ios" | "android" },
        payload: { eventId: string; roomId: string; unreadCount?: number },
      ) => Promise<{ outcome: "sent" | "rejected" }>
    >(async (target) =>
      target.pushkey === "apns-rejected"
        ? { outcome: "rejected" }
        : { outcome: "sent" },
    );
    const androidSend = vi.fn(async () => ({ outcome: "unconfigured" as const }));
    const providers: PushProviderRegistry = {
      ios: { send: iosSend },
      android: { send: androidSend },
    };
    const regIosRejected: MatrixPushRegistrationRow = {
      ...REG_IOS,
      id: "33333333-3333-4333-8333-333333333333",
      pushkey: "apns-rejected",
    };
    const db = makeLookupDb([REG_IOS, regIosRejected, REG_ANDROID]);

    const res = await processSygnalNotify(
      db,
      {
        notification: {
          event_id: "$evt1:home.test",
          room_id: "!room1:home.test",
          type: "m.room.encrypted",
          sender: `@p${"bcdefghijklmnopqrstu"}:home.test`,
          sender_display_name: "Alice",
          room_name: "Private Room",
          content: { body: "Plaintext leak test" },
          counts: { unread: 2 },
          devices: [
            { app_id: REG_IOS.app_id, pushkey: REG_IOS.pushkey },
            { app_id: regIosRejected.app_id, pushkey: regIosRejected.pushkey },
            { app_id: REG_ANDROID.app_id, pushkey: REG_ANDROID.pushkey },
            { app_id: "org.example.ios", pushkey: "unregistered-pushkey" },
          ],
        },
      },
      { providers },
    );

    expect(res).toEqual({
      ok: true,
      data: {
        rejected: ["apns-rejected", "unregistered-pushkey"],
      },
    });
    expect(iosSend).toHaveBeenCalledTimes(2);
    expect(androidSend).toHaveBeenCalledTimes(1);
    expect(iosSend.mock.calls[0]![1]).toEqual({
      eventId: "$evt1:home.test",
      roomId: "!room1:home.test",
      unreadCount: 2,
    });
    expect(JSON.stringify(iosSend.mock.calls)).not.toContain("Plaintext leak test");
    expect(JSON.stringify(iosSend.mock.calls)).not.toContain("Alice");
    expect(JSON.stringify(iosSend.mock.calls)).not.toContain("Private Room");
  });

  it("fails closed without dispatching to either provider when duplicate rows have conflicting platforms for the same (app_id, pushkey)", async () => {
    const iosSend = vi.fn(async () => ({ outcome: "sent" as const }));
    const androidSend = vi.fn(async () => ({ outcome: "sent" as const }));
    const providers: PushProviderRegistry = {
      ios: { send: iosSend },
      android: { send: androidSend },
    };

    const conflictIos: MatrixPushRegistrationRow = {
      id: "44444444-4444-4444-8444-444444444444",
      user_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      device_id: "DEV-IOS",
      platform: "ios",
      app_id: "com.example.shared",
      pushkey: "colliding-pushkey",
      created_at: "2026-12-13T00:00:00.000Z",
      updated_at: "2026-12-13T01:00:00.000Z",
    };
    const conflictAndroid: MatrixPushRegistrationRow = {
      id: "55555555-5555-4555-8555-555555555555",
      user_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      device_id: "DEV-ANDROID",
      platform: "android",
      app_id: "com.example.shared",
      pushkey: "colliding-pushkey",
      created_at: "2026-12-13T00:00:00.000Z",
      updated_at: "2026-12-13T02:00:00.000Z",
    };

    const db = makeLookupDb([conflictIos, conflictAndroid]);
    const res = await processSygnalNotify(
      db,
      {
        notification: {
          event_id: "$evt-conflict:home.test",
          room_id: "!room1:home.test",
          type: "m.room.encrypted",
          sender: `@p${"bcdefghijklmnopqrstu"}:home.test`,
          devices: [
            { app_id: "com.example.shared", pushkey: "colliding-pushkey" },
          ],
        },
      },
      { providers },
    );

    expect(res).toEqual({ ok: true, data: { rejected: [] } });
    expect(iosSend).not.toHaveBeenCalled();
    expect(androidSend).not.toHaveBeenCalled();
  });
});

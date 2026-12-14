import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Db } from "../../../lib/db";
import * as matrixPushProviders from "../matrixPush.providers";
import type { MatrixPushRegistrationRow, PushProviderAdapter } from "../matrixPush.service";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  db: undefined as Db | undefined,
}));

vi.mock("../../../lib/db", () => ({
  createDb: () => state.db,
}));

vi.mock("../../../middleware/auth", () => ({
  requireAuth: (
    req: { get(name: string): string | undefined },
    res: {
      locals: Record<string, unknown>;
      status(code: number): { json(body: unknown): void };
    },
    next: () => void,
  ) => {
    const user = req.get("x-test-user");
    if (!user) {
      return void res.status(401).json({ detail: "Invalid or expired session" });
    }
    res.locals.userId = user;
    res.locals.userEmail = `${user}@test.local`;
    next();
  },
  requireMfaIfEnrolled: (
    req: { get(name: string): string | undefined },
    res: { status(code: number): { json(body: unknown): void } },
    next: () => void,
  ) => {
    if (req.get("x-test-mfa") === "required") {
      return void res.status(403).json({
        code: "mfa_verification_required",
        detail: "MFA verification required",
      });
    }
    next();
  },
}));

import { app } from "../../../app";

interface Store {
  matrix_push_registrations: MatrixPushRegistrationRow[];
  audit_events: Row[];
}

function makeInMemoryDb(store: Store): Db {
  function query(table: "matrix_push_registrations" | "audit_events") {
    let op: "select" | "insert" | "upsert" | "update" | "delete" = "select";
    let insertRows: Row[] = [];
    let updateValues: Row = {};
    const predicates: Array<(r: Row) => boolean> = [];
    const orders: Array<{ col: string; ascending: boolean }> = [];
    let mode: "many" | "single" | "maybeSingle" = "many";

    const exec = async () => {
      if (table === "audit_events" && op === "insert") {
        store.audit_events.push(...insertRows);
        return { data: insertRows, error: null, count: insertRows.length, status: 201, statusText: "Created" };
      }

      const list = store.matrix_push_registrations;
      const matches = (r: Row) => predicates.every((fn) => fn(r));
      let rows: Row[] = [];

      if (op === "select") {
        rows = list.filter((r) => matches(r as unknown as Row)).map((r) => ({ ...r }));
        if (orders.length > 0) {
          rows.sort((a, b) => {
            for (const ord of orders) {
              const av = String(a[ord.col] ?? "");
              const bv = String(b[ord.col] ?? "");
              if (av !== bv) {
                return ord.ascending ? av.localeCompare(bv) : bv.localeCompare(av);
              }
            }
            return 0;
          });
        }
      } else if (op === "insert") {
        for (const incoming of insertRows) {
          const conflict = list.find(
            (r) => r.app_id === incoming.app_id && r.pushkey === incoming.pushkey,
          );
          if (conflict) {
            return {
              data: null,
              error: {
                code: "23505",
                message: "duplicate key value violates unique constraint \"idx_matrix_push_registrations_app_pushkey_unique\"",
                details: null,
                hint: null,
              },
              count: null,
              status: 409,
              statusText: "Conflict",
            };
          }
          const created: MatrixPushRegistrationRow = {
            id: crypto.randomUUID(),
            user_id: String(incoming.user_id),
            device_id: String(incoming.device_id),
            platform: incoming.platform as "ios" | "android",
            app_id: String(incoming.app_id),
            pushkey: String(incoming.pushkey),
            created_at: String(incoming.created_at ?? incoming.updated_at),
            updated_at: String(incoming.updated_at),
          };
          list.push(created);
          rows.push({ ...created });
        }
      } else if (op === "update") {
        for (const item of list) {
          if (matches(item as unknown as Row)) {
            Object.assign(item, updateValues);
            rows.push({ ...item });
          }
        }
      } else if (op === "upsert") {
        for (const incoming of insertRows) {
          const existing = list.find(
            (r) => r.app_id === incoming.app_id && r.pushkey === incoming.pushkey,
          );
          if (existing) {
            existing.device_id = String(incoming.device_id);
            existing.platform = incoming.platform as "ios" | "android";
            existing.updated_at = String(incoming.updated_at);
            rows.push({ ...existing });
          } else {
            const created: MatrixPushRegistrationRow = {
              id: crypto.randomUUID(),
              user_id: String(incoming.user_id),
              device_id: String(incoming.device_id),
              platform: incoming.platform as "ios" | "android",
              app_id: String(incoming.app_id),
              pushkey: String(incoming.pushkey),
              created_at: String(incoming.updated_at),
              updated_at: String(incoming.updated_at),
            };
            list.push(created);
            rows.push({ ...created });
          }
        }
      } else if (op === "delete") {
        const remaining: MatrixPushRegistrationRow[] = [];
        for (const item of list) {
          if (matches(item as unknown as Row)) rows.push({ ...item });
          else remaining.push(item);
        }
        store.matrix_push_registrations = remaining;
      }

      if (mode === "single") {
        return { data: rows[0], error: null, count: 1, status: 200, statusText: "OK" };
      }
      if (mode === "maybeSingle") {
        return { data: rows[0] ?? null, error: null, count: rows.length, status: 200, statusText: "OK" };
      }
      return { data: rows, error: null, count: rows.length, status: 200, statusText: "OK" };
    };

    const builder: Record<string, unknown> = {
      select() {
        return builder;
      },
      insert(val: Row | Row[]) {
        op = "insert";
        insertRows = Array.isArray(val) ? val : [val];
        return builder;
      },
      upsert(val: Row | Row[]) {
        op = "upsert";
        insertRows = Array.isArray(val) ? val : [val];
        return builder;
      },
      update(val: Row) {
        op = "update";
        updateValues = val;
        return builder;
      },
      delete() {
        op = "delete";
        return builder;
      },
      eq(col: string, val: unknown) {
        predicates.push((r) => r[col] === val);
        return builder;
      },
      neq(col: string, val: unknown) {
        predicates.push((r) => r[col] !== val);
        return builder;
      },
      in(col: string, vals: unknown[]) {
        predicates.push((r) => vals.includes(r[col]));
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orders.push({ col, ascending: opts?.ascending !== false });
        return builder;
      },
      single() {
        mode = "single";
        return exec();
      },
      maybeSingle() {
        mode = "maybeSingle";
        return exec();
      },
      then(onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) {
        return exec().then(onF, onR);
      },
    };
    return builder;
  }

  return {
    from: (table: string) =>
      query(table as "matrix_push_registrations" | "audit_events"),
  } as unknown as Db;
}

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const TEST_SECRET = "p".repeat(32);

let store: Store;

beforeEach(() => {
  vi.unstubAllEnvs();
  store = {
    matrix_push_registrations: [],
    audit_events: [],
  };
  state.db = makeInMemoryDb(store);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("/matrix/push and /_matrix/push routes", () => {
  it("returns 404 not_found on all routes when MATRIX_PUSH_ENABLED is off", async () => {
    const expected = {
      error: "not_found",
      message: "Push notifications are not enabled.",
    };

    const r1 = await request(app).get("/matrix/push/devices").set("x-test-user", USER_A);
    expect(r1.status).toBe(404);
    expect(r1.body).toEqual(expected);

    const r2 = await request(app)
      .post("/matrix/push/devices")
      .set("x-test-user", USER_A)
      .send({
        deviceId: "DEV1",
        platform: "ios",
        appId: "org.example.app",
        pushkey: "tok1",
      });
    expect(r2.status).toBe(404);
    expect(r2.body).toEqual(expected);

    const r3 = await request(app)
      .delete(`/matrix/push/devices/${USER_A}`)
      .set("x-test-user", USER_A);
    expect(r3.status).toBe(404);
    expect(r3.body).toEqual(expected);

    const r4 = await request(app)
      .post("/_matrix/push/v1/notify")
      .send({ notification: {} });
    expect(r4.status).toBe(404);
    expect(r4.body).toEqual(expected);
  });

  it("enforces auth, MFA, and device CRUD lifecycle when enabled", async () => {
    vi.stubEnv("MATRIX_PUSH_ENABLED", "true");
    vi.stubEnv("MATRIX_PUSH_GATEWAY_URL", "https://push.example.test");

    expect((await request(app).get("/matrix/push/devices")).status).toBe(401);
    expect(
      (
        await request(app)
          .get("/matrix/push/devices")
          .set("x-test-user", USER_A)
          .set("x-test-mfa", "required")
      ).status,
    ).toBe(403);

    const regRes = await request(app)
      .post("/matrix/push/devices")
      .set("x-test-user", USER_A)
      .send({
        deviceId: "IPHONE-1",
        platform: "ios",
        appId: "org.example.ios",
        pushkey: "apns-tok-1",
      });
    expect(regRes.status).toBe(200);
    expect(regRes.headers["cache-control"]).toBe("no-store");
    expect(regRes.body.pusher_config).toEqual({
      kind: "http",
      app_id: "org.example.ios",
      pushkey: "apns-tok-1",
      data: {
        url: "https://push.example.test/_matrix/push/v1/notify",
        format: "event_id_only",
      },
    });

    const listA = await request(app).get("/matrix/push/devices").set("x-test-user", USER_A);
    expect(listA.status).toBe(200);
    expect(listA.body.devices).toHaveLength(1);
    expect(listA.body.devices[0]).not.toHaveProperty("pushkey");

    const regId = regRes.body.device.id as string;
    const crossDel = await request(app)
      .delete(`/matrix/push/devices/${regId}`)
      .set("x-test-user", USER_B);
    expect(crossDel.status).toBe(404);

    const ownDel = await request(app)
      .delete(`/matrix/push/devices/${regId}`)
      .set("x-test-user", USER_A);
    expect(ownDel.status).toBe(204);
  });

  it("enforces fail-closed 503 when gateway secret is unset/short, 401 on wrong secret, and 413 on oversized body", async () => {
    vi.stubEnv("MATRIX_PUSH_ENABLED", "true");
    vi.spyOn(console, "error").mockImplementation(() => {});

    const validBody = {
      notification: {
        event_id: "$evt1:home.test",
        room_id: "!room1:home.test",
        devices: [],
      },
    };

    // Unset secret -> 503 fail closed
    const unsetRes = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("Authorization", `Bearer ${TEST_SECRET}`)
      .send(validBody);
    expect(unsetRes.status).toBe(503);

    // Short (<32 byte) secret -> 503 fail closed
    vi.stubEnv("MATRIX_PUSH_SHARED_SECRET", "p".repeat(31));
    const shortRes = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("Authorization", `Bearer ${"p".repeat(31)}`)
      .send(validBody);
    expect(shortRes.status).toBe(503);

    // Valid secret configured
    vi.stubEnv("MATRIX_PUSH_SHARED_SECRET", TEST_SECRET);

    const missingAuth = await request(app).post("/_matrix/push/v1/notify").send(validBody);
    expect(missingAuth.status).toBe(401);

    const wrongBearer = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("Authorization", `Bearer ${"q".repeat(32)}`)
      .send(validBody);
    expect(wrongBearer.status).toBe(401);

    const wrongHeader = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("X-Matrix-Push-Secret", "q".repeat(32))
      .send(validBody);
    expect(wrongHeader.status).toBe(401);

    // Valid Authorization: Bearer
    const okBearer = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("Authorization", `Bearer ${TEST_SECRET}`)
      .send(validBody);
    expect(okBearer.status).toBe(200);
    expect(okBearer.body).toEqual({ rejected: [] });

    // Valid X-Matrix-Push-Secret
    const okHeader = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("X-Matrix-Push-Secret", TEST_SECRET)
      .send(validBody);
    expect(okHeader.status).toBe(200);
    expect(okHeader.body).toEqual({ rejected: [] });

    // Malformed body -> 400
    const malformed = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("X-Matrix-Push-Secret", TEST_SECRET)
      .send({ notification: { room_id: "!r:h" } });
    expect(malformed.status).toBe(400);

    // Oversized >64KB JSON body -> 413
    const oversized = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("X-Matrix-Push-Secret", TEST_SECRET)
      .send({
        notification: {
          event_id: "$evt1:home.test",
          room_id: "!room1:home.test",
          content: { body: "x".repeat(70 * 1024) },
          devices: [],
        },
      });
    expect(oversized.status).toBe(413);
  });

  it("handles registered device dispatch (unconfigured fail-closed), unregistered rejection, and O16 agent suppression over HTTP", async () => {
    vi.stubEnv("MATRIX_PUSH_ENABLED", "true");
    vi.stubEnv("MATRIX_PUSH_SHARED_SECRET", TEST_SECRET);
    vi.stubEnv("MATRIX_PUSH_GATEWAY_URL", "https://push.example.test");

    await request(app)
      .post("/matrix/push/devices")
      .set("x-test-user", USER_A)
      .send({
        deviceId: "IOS-1",
        platform: "ios",
        appId: "org.example.ios",
        pushkey: "apns-registered-1",
      });

    // Registered token with unconfigured APNs fails closed (not rejected), unregistered token is rejected.
    const res = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("X-Matrix-Push-Secret", TEST_SECRET)
      .send({
        notification: {
          event_id: "$evt1:home.test",
          room_id: "!room1:home.test",
          type: "m.room.encrypted",
          sender: `@p${"bcdefghijklmnopqrstu"}:home.test`,
          sender_display_name: "Bob Secret",
          room_name: "Confidential Room",
          content: { body: "Sensitive plaintext" },
          counts: { unread: 1 },
          devices: [
            { app_id: "org.example.ios", pushkey: "apns-registered-1" },
            { app_id: "org.example.ios", pushkey: "stale-unregistered-tok" },
          ],
        },
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rejected: ["stale-unregistered-tok"] });

    // O16 agent suppression returns 200 { rejected: [] } even for unregistered tokens.
    const agentRes = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("X-Matrix-Push-Secret", TEST_SECRET)
      .send({
        notification: {
          event_id: "$evt2:home.test",
          room_id: "!room1:home.test",
          type: "x.artifact.embed",
          sender: `@a${"bcdefghijklmnopqrstu"}:home.test`,
          devices: [{ app_id: "org.example.ios", pushkey: "stale-unregistered-tok" }],
        },
      });
    expect(agentRes.status).toBe(200);
    expect(agentRes.body).toEqual({ rejected: [] });
  });

  it("transfers (app_id, pushkey) ownership cleanly across users/platforms with fresh UUIDs and stops dispatch after deletion", async () => {
    vi.stubEnv("MATRIX_PUSH_ENABLED", "true");
    vi.stubEnv("MATRIX_PUSH_SHARED_SECRET", TEST_SECRET);
    vi.stubEnv("MATRIX_PUSH_GATEWAY_URL", "https://push.example.test");

    const iosSend = vi.fn<PushProviderAdapter["send"]>(async () => ({ outcome: "sent" }));
    const androidSend = vi.fn<PushProviderAdapter["send"]>(async () => ({ outcome: "sent" }));
    vi.spyOn(matrixPushProviders, "createDefaultPushProviderRegistry").mockReturnValue({
      ios: { send: iosSend },
      android: { send: androidSend },
    });

    const regA = await request(app)
      .post("/matrix/push/devices")
      .set("x-test-user", USER_A)
      .send({
        deviceId: "IPHONE-A",
        platform: "ios",
        appId: "com.example.shared",
        pushkey: "shared-tok-1",
      });
    expect(regA.status).toBe(200);
    const regAId = regA.body.device.id as string;

    const regB = await request(app)
      .post("/matrix/push/devices")
      .set("x-test-user", USER_B)
      .send({
        deviceId: "ANDROID-B",
        platform: "android",
        appId: "com.example.shared",
        pushkey: "shared-tok-1",
      });
    expect(regB.status).toBe(200);
    const regBId = regB.body.device.id as string;
    expect(regBId).not.toBe(regAId);

    const listA = await request(app).get("/matrix/push/devices").set("x-test-user", USER_A);
    expect(listA.status).toBe(200);
    expect(listA.body.devices).toEqual([]);

    const delBByA = await request(app)
      .delete(`/matrix/push/devices/${regBId}`)
      .set("x-test-user", USER_A);
    expect(delBByA.status).toBe(404);

    const notifyRes = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("X-Matrix-Push-Secret", TEST_SECRET)
      .send({
        notification: {
          event_id: "$evt-transfer:home.test",
          room_id: "!room1:home.test",
          type: "m.room.encrypted",
          sender: `@p${"bcdefghijklmnopqrstu"}:home.test`,
          devices: [{ app_id: "com.example.shared", pushkey: "shared-tok-1" }],
        },
      });
    expect(notifyRes.status).toBe(200);
    expect(notifyRes.body).toEqual({ rejected: [] });
    expect(iosSend).not.toHaveBeenCalled();
    expect(androidSend).toHaveBeenCalledTimes(1);
    expect(androidSend.mock.calls[0]![0]).toEqual({
      appId: "com.example.shared",
      pushkey: "shared-tok-1",
      platform: "android",
    });

    const delBByB = await request(app)
      .delete(`/matrix/push/devices/${regBId}`)
      .set("x-test-user", USER_B);
    expect(delBByB.status).toBe(204);

    const afterDeleteNotify = await request(app)
      .post("/_matrix/push/v1/notify")
      .set("X-Matrix-Push-Secret", TEST_SECRET)
      .send({
        notification: {
          event_id: "$evt-after-del:home.test",
          room_id: "!room1:home.test",
          type: "m.room.encrypted",
          sender: `@p${"bcdefghijklmnopqrstu"}:home.test`,
          devices: [{ app_id: "com.example.shared", pushkey: "shared-tok-1" }],
        },
      });
    expect(afterDeleteNotify.status).toBe(200);
    expect(afterDeleteNotify.body).toEqual({ rejected: ["shared-tok-1"] });
    expect(iosSend).not.toHaveBeenCalled();
    expect(androidSend).toHaveBeenCalledTimes(1);
  });

  it("transfers (app_id, pushkey) ownership cleanly on same-platform reassignment without leaving an orphaned row", async () => {
    vi.stubEnv("MATRIX_PUSH_ENABLED", "true");
    vi.stubEnv("MATRIX_PUSH_GATEWAY_URL", "https://push.example.test");

    const regA = await request(app)
      .post("/matrix/push/devices")
      .set("x-test-user", USER_A)
      .send({
        deviceId: "IPHONE-A",
        platform: "ios",
        appId: "com.example.ios",
        pushkey: "same-plat-tok",
      });
    expect(regA.status).toBe(200);

    const regB = await request(app)
      .post("/matrix/push/devices")
      .set("x-test-user", USER_B)
      .send({
        deviceId: "IPHONE-B",
        platform: "ios",
        appId: "com.example.ios",
        pushkey: "same-plat-tok",
      });
    expect(regB.status).toBe(200);
    expect(regB.body.device.id).not.toBe(regA.body.device.id);

    const listA = await request(app).get("/matrix/push/devices").set("x-test-user", USER_A);
    expect(listA.status).toBe(200);
    expect(listA.body.devices).toEqual([]);

    const listB = await request(app).get("/matrix/push/devices").set("x-test-user", USER_B);
    expect(listB.status).toBe(200);
    expect(listB.body.devices).toHaveLength(1);
    expect(listB.body.devices[0].id).toBe(regB.body.device.id);
    expect(store.matrix_push_registrations).toHaveLength(1);
  });
});

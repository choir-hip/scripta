import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Db } from "../../../lib/db";
import {
  deletePushRegistration,
  deletePushRegistrationsForUser,
  findRegistrationsByAppAndPushkeys,
  listPushRegistrationsForUser,
  upsertPushRegistration,
  type MatrixPushRegistrationRow,
} from "../matrixPush.service";

type Row = Record<string, unknown>;

function makePushDb(initial: MatrixPushRegistrationRow[] = []): {
  db: Db;
  rows: MatrixPushRegistrationRow[];
  audits: Row[];
} {
  const rows: MatrixPushRegistrationRow[] = initial.map((r) => ({ ...r }));
  const audits: Row[] = [];

  function query(table: string) {
    let op: "select" | "upsert" | "delete" | "insert" = "select";
    let upsertRows: Row[] = [];
    let insertRows: Row[] = [];
    const predicates: Array<(r: Row) => boolean> = [];
    let mode: "many" | "single" | "maybeSingle" = "many";

    const exec = async () => {
      if (table === "audit_events" && op === "insert") {
        audits.push(...insertRows);
        return { data: insertRows, error: null, count: insertRows.length, status: 201, statusText: "Created" };
      }
      const matches = (r: Row) => predicates.every((fn) => fn(r));
      let result: Row[] = [];

      if (op === "select") {
        result = rows.filter((r) => matches(r as unknown as Row)).map((r) => ({ ...r }));
      } else if (op === "upsert") {
        for (const incoming of upsertRows) {
          const existing = rows.find(
            (r) =>
              r.user_id === incoming.user_id &&
              r.platform === incoming.platform &&
              r.pushkey === incoming.pushkey,
          );
          if (existing) {
            existing.device_id = String(incoming.device_id);
            existing.app_id = String(incoming.app_id);
            existing.updated_at = String(incoming.updated_at);
            result.push({ ...existing });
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
            rows.push(created);
            result.push({ ...created });
          }
        }
      } else if (op === "delete") {
        const remaining: MatrixPushRegistrationRow[] = [];
        for (const r of rows) {
          if (matches(r as unknown as Row)) result.push({ ...r });
          else remaining.push(r);
        }
        rows.length = 0;
        rows.push(...remaining);
      }

      if (mode === "single") {
        return { data: result[0], error: null, count: 1, status: 200, statusText: "OK" };
      }
      if (mode === "maybeSingle") {
        return { data: result[0] ?? null, error: null, count: result.length, status: 200, statusText: "OK" };
      }
      return { data: result, error: null, count: result.length, status: 200, statusText: "OK" };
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
        upsertRows = Array.isArray(val) ? val : [val];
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
      in(col: string, vals: unknown[]) {
        predicates.push((r) => vals.includes(r[col]));
        return builder;
      },
      order() {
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
    db: { from: query } as unknown as Db,
    rows,
    audits,
  };
}

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

describe("matrixPush.store", () => {
  it("validates inputs, fails closed without gatewayUrl, and returns event_id_only pusher_config", async () => {
    const { db, audits } = makePushDb();
    const env = { MATRIX_PUSH_GATEWAY_URL: "https://push.example.test" };

    const badPlatform = await upsertPushRegistration(
      db,
      {
        userId: USER_A,
        deviceId: "DEV1",
        platform: "desktop",
        appId: "org.example.app",
        pushkey: "push-token-1",
      },
      { env },
    );
    expect(badPlatform).toMatchObject({ ok: false, kind: "validation" });

    const noGateway = await upsertPushRegistration(
      db,
      {
        userId: USER_A,
        deviceId: "DEV1",
        platform: "ios",
        appId: "org.example.app",
        pushkey: "push-token-1",
      },
      { env: {} },
    );
    expect(noGateway).toMatchObject({ ok: false, kind: "unavailable" });

    const created = await upsertPushRegistration(
      db,
      {
        userId: USER_A,
        deviceId: "DEV1",
        platform: "ios",
        appId: "org.example.app",
        pushkey: "push-token-1",
      },
      { env, now: () => new Date("2026-12-13T10:00:00.000Z") },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.data.device).toMatchObject({
      deviceId: "DEV1",
      platform: "ios",
      appId: "org.example.app",
    });
    expect("pushkey" in created.data.device).toBe(false);
    expect(created.data.pusher_config).toEqual({
      kind: "http",
      app_id: "org.example.app",
      pushkey: "push-token-1",
      data: {
        url: "https://push.example.test/_matrix/push/v1/notify",
        format: "event_id_only",
      },
    });

    // Audit event never records raw pushkey.
    expect(JSON.stringify(audits)).not.toContain("push-token-1");

    // Upsert same (user_id, platform, pushkey) updates deviceId/appId without duplicating row.
    const updated = await upsertPushRegistration(
      db,
      {
        userId: USER_A,
        deviceId: "DEV2",
        platform: "ios",
        appId: "org.example.app.v2",
        pushkey: "push-token-1",
      },
      { env, now: () => new Date("2026-12-13T11:00:00.000Z") },
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.data.device.id).toBe(created.data.device.id);
    expect(updated.data.device.deviceId).toBe("DEV2");

    const listed = await listPushRegistrationsForUser(db, { userId: USER_A });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.data).toHaveLength(1);
    expect("pushkey" in listed.data[0]!).toBe(false);
  });

  it("enforces owner isolation on delete and supports bulk user deletion", async () => {
    const { db, rows } = makePushDb();
    const env = { MATRIX_PUSH_GATEWAY_URL: "https://push.example.test" };

    const regA = await upsertPushRegistration(
      db,
      {
        userId: USER_A,
        deviceId: "DEV-A",
        platform: "ios",
        appId: "org.example.ios",
        pushkey: "tok-a",
      },
      { env },
    );
    const regB = await upsertPushRegistration(
      db,
      {
        userId: USER_B,
        deviceId: "DEV-B",
        platform: "android",
        appId: "org.example.android",
        pushkey: "tok-b",
      },
      { env },
    );
    expect(regA.ok && regB.ok).toBe(true);
    if (!regA.ok || !regB.ok) return;

    const badId = await deletePushRegistration(db, {
      userId: USER_A,
      registrationId: "not-a-uuid",
    });
    expect(badId).toMatchObject({ ok: false, kind: "validation" });

    const crossDelete = await deletePushRegistration(db, {
      userId: USER_A,
      registrationId: regB.data.device.id,
    });
    expect(crossDelete).toMatchObject({ ok: false, kind: "not_found" });

    const lookup = await findRegistrationsByAppAndPushkeys(db, [
      { appId: "org.example.ios", pushkey: "tok-a" },
      { appId: "org.example.ios", pushkey: "tok-b" }, // wrong app_id!
    ]);
    expect(lookup.ok).toBe(true);
    if (!lookup.ok) return;
    expect(lookup.data.map((r) => r.pushkey)).toEqual(["tok-a"]);

    const bulkDeleted = await deletePushRegistrationsForUser(db, USER_A);
    expect(bulkDeleted).toEqual({ ok: true, data: { deletedCount: 1 } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.user_id).toBe(USER_B);
  });
});

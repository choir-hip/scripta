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

function makePushDb(
  initial: MatrixPushRegistrationRow[] = [],
  options?: { onBeforeInsert?: (incoming: Row, rows: MatrixPushRegistrationRow[]) => void },
): {
  db: Db;
  rows: MatrixPushRegistrationRow[];
  audits: Row[];
} {
  const rows: MatrixPushRegistrationRow[] = initial.map((r) => ({ ...r }));
  const audits: Row[] = [];

  function query(table: string) {
    let op: "select" | "upsert" | "update" | "delete" | "insert" = "select";
    let upsertRows: Row[] = [];
    let insertRows: Row[] = [];
    let updateValues: Row = {};
    const predicates: Array<(r: Row) => boolean> = [];
    const orders: Array<{ col: string; ascending: boolean }> = [];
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
        if (orders.length > 0) {
          result.sort((a, b) => {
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
          options?.onBeforeInsert?.(incoming, rows);
          const conflict = rows.find(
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
          rows.push(created);
          result.push({ ...created });
        }
      } else if (op === "update") {
        for (const r of rows) {
          if (matches(r as unknown as Row)) {
            Object.assign(r, updateValues);
            result.push({ ...r });
          }
        }
      } else if (op === "upsert") {
        for (const incoming of upsertRows) {
          const existing = rows.find(
            (r) => r.app_id === incoming.app_id && r.pushkey === incoming.pushkey,
          );
          if (existing) {
            existing.device_id = String(incoming.device_id);
            existing.platform = incoming.platform as "ios" | "android";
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

    // Upsert same (app_id, pushkey) for same user updates deviceId/platform in place without duplicating row.
    const updated = await upsertPushRegistration(
      db,
      {
        userId: USER_A,
        deviceId: "DEV2",
        platform: "ios",
        appId: "org.example.app",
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

  it("replaces stale prior-user row with a fresh UUID on cross-platform or same-platform (app_id, pushkey) reassignment", async () => {
    const { db, rows } = makePushDb();
    const env = { MATRIX_PUSH_GATEWAY_URL: "https://push.example.test" };

    // Cross-platform transfer: User A iOS -> User B Android on shared (app_id, pushkey).
    const regA = await upsertPushRegistration(
      db,
      {
        userId: USER_A,
        deviceId: "PHONE-A",
        platform: "ios",
        appId: "com.example.mobile",
        pushkey: "shared-token-1",
      },
      { env, now: () => new Date("2026-12-13T10:00:00.000Z") },
    );
    expect(regA.ok).toBe(true);
    if (!regA.ok) return;

    const regB = await upsertPushRegistration(
      db,
      {
        userId: USER_B,
        deviceId: "PHONE-B",
        platform: "android",
        appId: "com.example.mobile",
        pushkey: "shared-token-1",
      },
      { env, now: () => new Date("2026-12-13T11:00:00.000Z") },
    );
    expect(regB.ok).toBe(true);
    if (!regB.ok) return;

    expect(regB.data.device.id).not.toBe(regA.data.device.id);
    expect(regB.data.device).toMatchObject({
      deviceId: "PHONE-B",
      platform: "android",
      appId: "com.example.mobile",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.user_id).toBe(USER_B);
    expect(rows[0]!.id).toBe(regB.data.device.id);

    const listA = await listPushRegistrationsForUser(db, { userId: USER_A });
    expect(listA).toEqual({ ok: true, data: [] });

    const crossDeleteByA = await deletePushRegistration(db, {
      userId: USER_A,
      registrationId: regB.data.device.id,
    });
    expect(crossDeleteByA).toMatchObject({ ok: false, kind: "not_found" });

    // Same-platform transfer: User B Android -> User A Android on shared (app_id, pushkey).
    const regA2 = await upsertPushRegistration(
      db,
      {
        userId: USER_A,
        deviceId: "PHONE-A2",
        platform: "android",
        appId: "com.example.mobile",
        pushkey: "shared-token-1",
      },
      { env, now: () => new Date("2026-12-13T12:00:00.000Z") },
    );
    expect(regA2.ok).toBe(true);
    if (!regA2.ok) return;

    expect(regA2.data.device.id).not.toBe(regB.data.device.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.user_id).toBe(USER_A);

    const listB = await listPushRegistrationsForUser(db, { userId: USER_B });
    expect(listB).toEqual({ ok: true, data: [] });
  });

  it("recovers gracefully from concurrent 23505 unique-constraint races", async () => {
    let injected = false;
    const racingRowId = crypto.randomUUID();
    const { db, rows } = makePushDb([], {
      onBeforeInsert(incoming, tableRows) {
        if (!injected) {
          injected = true;
          tableRows.push({
            id: racingRowId,
            user_id: String(incoming.user_id),
            device_id: "RACING-DEV",
            platform: "ios",
            app_id: String(incoming.app_id),
            pushkey: String(incoming.pushkey),
            created_at: "2026-12-13T09:59:00.000Z",
            updated_at: "2026-12-13T09:59:00.000Z",
          });
        }
      },
    });
    const env = { MATRIX_PUSH_GATEWAY_URL: "https://push.example.test" };

    const res = await upsertPushRegistration(
      db,
      {
        userId: USER_A,
        deviceId: "FINAL-DEV",
        platform: "ios",
        appId: "com.example.mobile",
        pushkey: "race-tok",
      },
      { env, now: () => new Date("2026-12-13T10:00:00.000Z") },
    );
    expect(injected).toBe(true);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.device.id).toBe(racingRowId);
    expect(res.data.device.deviceId).toBe("FINAL-DEV");
    expect(rows).toHaveLength(1);
  });
});

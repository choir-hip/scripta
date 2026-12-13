// Closing a person's chat account (the first step of account deletion):
// the order of the steps, what each one leaves behind, and what happens when
// the homeserver fails or the process dies between steps.
import { describe, expect, it } from "vitest";
import type { Db } from "../../../lib/db";
import { chatAccountsAwaitingBridge, closeMatrixAccountsForUser, describeCloseFailure } from "../matrixIdentity.deactivate";
import { memoryAccountStore } from "./fakes";
import { SERVER, testBridge, userIdOf } from "./bridge";

const db = {} as Db;
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

describe("closeMatrixAccountsForUser", () => {
  it("does nothing at all when the person has no chat account, with the bridge off", async () => {
    const memory = memoryAccountStore();
    const result = await closeMatrixAccountsForUser(db, OWNER, { config: null, store: memory.store });
    expect(result).toEqual({ ok: true, data: { closed: 0, alreadyClosed: 0 } });
  });

  it("does nothing on the homeserver when the person never opened chat, with the bridge on", async () => {
    const t = testBridge();
    await t.provision(OTHER);
    t.hs.calls.length = 0;
    expect(await closeMatrixAccountsForUser(db, OWNER, t.overrides)).toEqual({ ok: true, data: { closed: 0, alreadyClosed: 0 } });
    expect(t.hs.calls).toEqual([]);
  });

  it("deletes every device, deactivates with erase, then records the row closed without its secret", async () => {
    const t = testBridge();
    const row = await t.provision(OWNER);
    const other = await t.provision(OTHER);
    t.signIn(userIdOf(row), "LAPTOP");
    t.signIn(userIdOf(row), "PHONE");
    t.hs.calls.length = 0;
    const result = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
    expect(result).toEqual({ ok: true, data: { closed: 1, alreadyClosed: 0 } });
    const ops = t.hs.calls.map((c) => c.op);
    expect(ops.indexOf("deleteDevices")).toBeLessThan(ops.indexOf("deactivateUser"));
    expect(t.hs.calls.find((c) => c.op === "deleteDevices")!.args).toEqual({ userId: userIdOf(row), deviceIds: ["LAPTOP", "PHONE"] });
    expect(t.hs.calls.filter((c) => c.op === "deactivateUser").map((c) => c.args)).toEqual([{ userId: userIdOf(row) }]);
    const account = t.hs.accounts.get(userIdOf(row))!;
    expect(account).toMatchObject({ deactivated: true, erased: true, devices: [] });
    const closed = t.memory.rows().find((r) => r.id === row.id)!;
    expect(closed).toMatchObject({ state: "deactivated", reauth_secret_ciphertext: null, reauth_secret_iv: null, reauth_secret_tag: null });
    expect(closed.deactivated_at).toEqual(expect.any(String));
    expect(closed.deactivation_requested_at).toEqual(expect.any(String));
    // Nobody else's account was touched.
    expect(t.memory.rows().find((r) => r.id === other.id)!.state).toBe("active");
    expect(t.hs.accounts.get(userIdOf(other))!.deactivated).toBeFalsy();
  });

  it("is a no-op the second time", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    await closeMatrixAccountsForUser(db, OWNER, t.overrides);
    t.hs.calls.length = 0;
    expect(await closeMatrixAccountsForUser(db, OWNER, t.overrides)).toEqual({ ok: true, data: { closed: 0, alreadyClosed: 1 } });
    expect(t.hs.calls).toEqual([]);
  });

  it("fails without closing when the homeserver fails, leaves the row deactivating, and finishes on the retry", async () => {
    for (const step of ["listDevices", "deleteDevices", "deactivateUser"] as const) {
      const t = testBridge();
      const row = await t.provision(OWNER);
      t.signIn(userIdOf(row), "LAPTOP");
      t.hs.failNext(step, { kind: "unreachable", reason: "timeout" });
      const failed = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
      expect(failed.ok, step).toBe(false);
      if (failed.ok) continue;
      const line = describeCloseFailure(failed);
      expect(line).toMatch(/^chat account not closed: step=/);
      expect(line).toContain("kind=unreachable");
      expect(t.memory.rows()[0].state, step).toBe("deactivating");
      expect(t.logs.some((l) => l.message.includes("account deletion will retry"))).toBe(true);
      const retried = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
      expect(retried, step).toEqual({ ok: true, data: { closed: 1, alreadyClosed: 0 } });
      expect(t.memory.rows()[0].state).toBe("deactivated");
      expect(t.hs.accounts.get(userIdOf(row))).toMatchObject({ deactivated: true, devices: [] });
    }
  });

  it("resumes a row a crash left in deactivating after the homeserver already deactivated it", async () => {
    const t = testBridge();
    const row = await t.provision(OWNER);
    // The earlier run deactivated the account and died before recording it.
    t.memory.patch(row.id, { state: "deactivating", deactivation_requested_at: new Date().toISOString() });
    await t.hs.homeserver.deactivateUser(userIdOf(row));
    const result = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
    expect(result).toEqual({ ok: true, data: { closed: 1, alreadyClosed: 0 } });
    expect(t.memory.rows()[0].state).toBe("deactivated");
  });

  it("fails when the row cannot be recorded closed, so the deletion does not go ahead", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    t.memory.failNext("markDeactivated");
    const result = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
    expect(result.ok).toBe(false);
    expect(t.memory.rows()[0].state).toBe("deactivating");
  });

  it("waits for a provisioning attempt that still holds its lease", async () => {
    const t = testBridge();
    const row = await t.provision(OWNER);
    t.memory.patch(row.id, { state: "provisioning", provisioning_lease_until: new Date(Date.parse("2026-12-11T10:00:30.000Z")).toISOString() });
    const busy = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
    expect(busy).toMatchObject({ ok: false, code: "chat_identity_busy" });
    expect(t.memory.rows()[0].state).toBe("provisioning");
    t.advance(31_000);
    expect(await closeMatrixAccountsForUser(db, OWNER, t.overrides)).toEqual({ ok: true, data: { closed: 1, alreadyClosed: 0 } });
  });

  it("closes a provisioning row whose account never reached the homeserver", async () => {
    const t = testBridge();
    const memory = memoryAccountStore();
    await memory.store.insertProvisioning({ id: "33333333-3333-4333-8333-333333333333", ownerUserId: OWNER, serverName: SERVER, localpart: "pqqqqqqqqqqqqqqqqqqqq", sealed: null });
    const result = await closeMatrixAccountsForUser(db, OWNER, { ...t.overrides, store: memory.store });
    expect(result).toEqual({ ok: true, data: { closed: 1, alreadyClosed: 0 } });
    expect(memory.rows()[0].state).toBe("deactivated");
    expect(t.hs.calls.map((c) => c.op)).toEqual(["adminUserId", "listDevices", "deactivateUser"]);
  });

  it("does not believe a missing account for a row that was active, and keeps the deletion waiting", async () => {
    const t = testBridge();
    const row = await t.provision(OWNER);
    t.hs.accounts.delete(userIdOf(row));
    const result = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
    expect(result).toMatchObject({ ok: false, kind: "error" });
    if (!result.ok) expect(describeCloseFailure(result)).toBe("chat account not closed: step=list_devices kind=not_found");
    expect(t.memory.rows()[0].state).toBe("deactivating");
    expect(t.logs.some((l) => l.message.startsWith("ALERT a chat account that was active is missing"))).toBe(true);
  });

  it("fails, and believes nothing, when a bare 404 or another homeserver answers", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    // A proxy blocking the admin API answers a plain 404: the client reports it as a refusal.
    t.hs.failNext("listDevices", { kind: "rejected", status: 404, errcode: null });
    const blocked = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
    if (!blocked.ok) expect(describeCloseFailure(blocked)).toBe("chat account not closed: step=list_devices kind=rejected status=404");
    expect(blocked.ok).toBe(false);
    t.hs.failNext("adminUserId", { kind: "rejected", status: 404, errcode: null });
    expect((await closeMatrixAccountsForUser(db, OWNER, t.overrides)).ok).toBe(false);
    // An admin account on another server name: not the configured homeserver.
    const elsewhere = { ...t.hs.homeserver, adminUserId: async () => ({ ok: true as const, data: "@bridgeadmin:home-z.test" }) };
    const wrong = await closeMatrixAccountsForUser(db, OWNER, { ...t.overrides, homeserver: elsewhere });
    if (!wrong.ok) expect(describeCloseFailure(wrong)).toBe("chat account not closed: step=whoami kind=wrong_homeserver");
    expect(wrong.ok).toBe(false);
    expect(t.memory.rows()[0].state).toBe("deactivating");
    expect(t.hs.accounts.get(userIdOf(t.memory.rows()[0]))!.deactivated).toBeFalsy();
  });

  it("closes a conflict row without touching the foreign account at its localpart, and raises an alert", async () => {
    const t = testBridge();
    const row = await t.provision(OWNER);
    t.signIn(userIdOf(row), "INTRUDER");
    t.memory.patch(row.id, { state: "conflict", conflict_detected_at: new Date().toISOString() });
    t.hs.calls.length = 0;
    const result = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
    expect(result).toEqual({ ok: true, data: { closed: 1, alreadyClosed: 0 } });
    expect(t.hs.calls).toEqual([]);
    expect(t.hs.accounts.get(userIdOf(row))!.devices).toEqual(["INTRUDER"]);
    const closed = t.memory.rows()[0];
    expect(closed.state).toBe("deactivated");
    expect(closed.conflict_detected_at).toEqual(expect.any(String));
    expect(t.logs.some((l) => l.message.startsWith("ALERT closed a conflict row"))).toBe(true);
  });

  it("refuses, and so holds the deletion, when rows exist but the bridge is switched off", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const result = await closeMatrixAccountsForUser(db, OWNER, { ...t.overrides, config: null });
    expect(result).toMatchObject({ ok: false, kind: "unavailable", code: "chat_identity_unconfigured" });
    if (!result.ok) expect(describeCloseFailure(result)).toBe("chat account not closed: chat_identity_unconfigured");
    expect(t.memory.rows()[0].state).toBe("active");
  });

  it("refuses rows on a server this one is no longer configured for", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const result = await closeMatrixAccountsForUser(db, OWNER, { ...t.overrides, config: { ...t.config!, serverName: "home-z.test" } });
    expect(result).toMatchObject({ ok: false, code: "chat_identity_unconfigured" });
  });

  it("logs and reports no homeserver text and no secret", async () => {
    const t = testBridge();
    const row = await t.provision(OWNER);
    const password = t.passwordOf(row)!;
    t.hs.failNext("deactivateUser", { kind: "rejected", status: 403, errcode: "M_FORBIDDEN" });
    const result = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
    const text = JSON.stringify([t.logs, result.ok ? null : describeCloseFailure(result)]);
    expect(text).not.toContain(password);
    expect(text).not.toContain("syt_admin_token");
    expect(text).toContain("errcode=M_FORBIDDEN");
  });
});

describe("chatAccountsAwaitingBridge", () => {
  function makeAwaitingDb(
    rows: Array<{ id: string; kind: string; state: string; server_name: string }>,
    failRead = false,
  ): Db {
    const from = () => {
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      const builder = {
        select() {
          return builder;
        },
        in(col: string, vals: readonly unknown[]) {
          filters.push((r) => vals.includes(r[col]));
          return builder;
        },
        neq(col: string, val: unknown) {
          filters.push((r) => r[col] !== val);
          return builder;
        },
        then<T>(resolve: (val: { data: unknown; error: unknown }) => T) {
          if (failRead) return Promise.resolve({ data: null, error: { message: "unreadable" } }).then(resolve);
          const matched = rows.filter((r) => filters.every((f) => f(r)));
          return Promise.resolve({ data: matched.map((r) => ({ id: r.id })), error: null }).then(resolve);
        },
      };
      return builder;
    };
    return { from } as unknown as Db;
  }

  it("counts both open person and agent accounts (ignoring reset_sink and deactivated) on unconfigured homes", async () => {
    const t = testBridge();
    const awaitingDb = makeAwaitingDb([
      { id: "1", kind: "person", state: "active", server_name: SERVER },
      { id: "2", kind: "agent", state: "active", server_name: SERVER },
      { id: "3", kind: "agent", state: "deactivating", server_name: "home-b.test" },
      { id: "4", kind: "person", state: "deactivated", server_name: "home-b.test" },
      { id: "5", kind: "agent", state: "deactivated", server_name: "home-b.test" },
      { id: "6", kind: "reset_sink", state: "active", server_name: "home-b.test" },
    ]);

    expect(await chatAccountsAwaitingBridge(awaitingDb, null)).toEqual({ status: "waiting", open: 3 });
    expect(await chatAccountsAwaitingBridge(awaitingDb, t.config)).toEqual({ status: "waiting", open: 1 });

    const onlyLocalDb = makeAwaitingDb([
      { id: "1", kind: "person", state: "active", server_name: SERVER },
      { id: "2", kind: "agent", state: "active", server_name: SERVER },
      { id: "3", kind: "reset_sink", state: "active", server_name: "home-b.test" },
    ]);
    expect(await chatAccountsAwaitingBridge(onlyLocalDb, t.config)).toEqual({ status: "fine" });
    expect(await chatAccountsAwaitingBridge(makeAwaitingDb([], true), t.config)).toEqual({ status: "unreadable" });
  });
});

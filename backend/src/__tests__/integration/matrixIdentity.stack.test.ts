// public.matrix_accounts on a real Postgres (npm run test:stack): the unique
// keys and compare-and-set writes that make provisioning race-safe, the
// identity-column trigger, the format check, the deny-all grants, and the
// account-deletion order (20261211_02): an auth user cannot be deleted while
// their chat account is open, and a closed row stays as a tombstone. The
// homeserver is the in-memory fake; the database and GoTrue are real. The
// fresh-sign-in rule has its own suite (recentSignIn.stack.test.ts).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asRole, stackAuth, stackConfigured, stackDb, stackSql } from "./stackDb";
import { chatAccountsAwaitingBridge, closeMatrixAccountsForUser } from "../../modules/matrix-identity/matrixIdentity.deactivate";
import type { MatrixIdentityConfig } from "../../lib/matrixIdentityConfig";
import { generateKeyPairSync } from "node:crypto";
import { ensureAccount } from "../../modules/matrix-identity/matrixIdentity.provision";
import { dbAccountStore } from "../../modules/matrix-identity/matrixIdentity.store";
import { fakeHomeserver } from "../../modules/matrix-identity/__tests__/fakes";

const maybeDescribe = stackConfigured ? describe : describe.skip;
const db = stackDb()!;
const SERVER = `home-${randomUUID().slice(0, 8)}.test`;
const users: string[] = [];
const emails = new Map<string, string>();

async function newUser(): Promise<string> {
  const email = `matrix-${randomUUID()}@example.com`;
  const created = await stackAuth().admin.createUser({
    email,
    password: "StackTest1!",
    email_confirm: true,
  });
  if (created.error || !created.data.user) throw created.error ?? new Error("could not create a user");
  users.push(created.data.user.id);
  emails.set(created.data.user.id, email);
  return created.data.user.id;
}

/** Close every open row of these users directly, so the users can be deleted afterwards. */
async function closeDirectly(ids: string[]) {
  for (const id of ids) {
    await db
      .from("matrix_accounts")
      .update({ state: "deactivated", deactivated_at: new Date().toISOString(), reauth_secret_ciphertext: null, reauth_secret_iv: null, reauth_secret_tag: null })
      .eq("owner_user_id", id)
      .neq("state", "deactivated");
  }
}

const config = (): MatrixIdentityConfig => ({
  serverName: SERVER,
  homeserverUrl: "http://127.0.0.1:1",
  homeserverPublicUrl: "https://matrix.example.test",
  registrationSharedSecret: "s".repeat(40),
  adminAccessToken: "admin",
  loginSigningKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey,
  loginIssuer: "chat-identity/stack",
  identityReset: "allowed",
  reauthEncryptionSecret: "e".repeat(40),
  requestTimeoutMs: 1_000,
  credentialChangeCooldownHours: 24,
});

maybeDescribe("matrix_accounts on Postgres", () => {
  let owner = "";
  let other = "";
  beforeAll(async () => {
    owner = await newUser();
    other = await newUser();
  });
  afterAll(async () => {
    await closeDirectly(users);
    for (const id of users) await stackAuth().admin.deleteUser(id);
  });

  it("concurrent first calls end with exactly one row and one registration", async () => {
    const hs = fakeHomeserver(SERVER);
    const deps = {
      store: dbAccountStore(db),
      homeserver: hs.homeserver,
      serverName: SERVER,
      identityReset: "allowed" as const,
      reauthEncryptionSecret: "e".repeat(40),
      leaseMs: 30_000,
      waitMs: 10_000,
      log: () => undefined,
    };
    const results = await Promise.all(Array.from({ length: 8 }, () => ensureAccount(deps, owner)));
    const rows = await db.from("matrix_accounts").select("*").eq("owner_user_id", owner);
    expect(rows.error).toBeNull();
    expect(rows.data).toHaveLength(1);
    expect(rows.data![0]).toMatchObject({ state: "active", server_name: SERVER });
    expect(rows.data![0].reauth_secret_ciphertext).toEqual(expect.any(String));
    expect(hs.count("registerUser")).toBe(1);
    for (const result of results) {
      if (result.ok) expect(result.data.id).toBe(rows.data![0].id);
      else expect(result.failure.kind).toBe("busy");
    }
  });

  it("admits one person row per person per home, and one row per localpart per home", async () => {
    const store = dbAccountStore(db);
    const localpart = "pqqqqqqqqqqqqqqqqqqqq";
    const first = await store.insertProvisioning({ id: randomUUID(), ownerUserId: other, serverName: SERVER, localpart, sealed: null });
    expect(first.ok && first.data !== "duplicate").toBe(true);
    const sameOwner = await store.insertProvisioning({
      id: randomUUID(),
      ownerUserId: other,
      serverName: SERVER,
      localpart: "prrrrrrrrrrrrrrrrrrrr",
      sealed: null,
    });
    expect(sameOwner).toEqual({ ok: true, data: "duplicate" });
    const sameLocalpart = await store.insertProvisioning({
      id: randomUUID(),
      ownerUserId: owner,
      serverName: `x${SERVER}`,
      localpart,
      sealed: null,
    });
    expect(sameLocalpart.ok && sameLocalpart.data !== "duplicate").toBe(true);
    const clash = await store.insertProvisioning({
      id: randomUUID(),
      ownerUserId: await newUser(),
      serverName: SERVER,
      localpart,
      sealed: null,
    });
    expect(clash).toEqual({ ok: true, data: "duplicate" });
  });

  it("lets exactly one of two concurrent claims take the lease, and honours an unexpired one", async () => {
    const store = dbAccountStore(db);
    const user = await newUser();
    const inserted = await store.insertProvisioning({
      id: randomUUID(),
      ownerUserId: user,
      serverName: SERVER,
      localpart: `p${"s".repeat(20)}`,
      sealed: null,
    });
    if (!inserted.ok || inserted.data === "duplicate") throw new Error("insert failed");
    const row = inserted.data;
    const now = new Date();
    const later = new Date(now.getTime() + 30_000);
    const [a, b] = await Promise.all([store.claimLease(row, now, later), store.claimLease(row, now, later)]);
    const winners = [a, b].filter((r) => r.ok && r.data);
    expect(winners).toHaveLength(1);
    const held = winners[0].ok ? winners[0].data! : row;
    expect(held.provisioning_attempts).toBe(1);
    // An unexpired lease blocks even a caller that read the new counter.
    expect(await store.claimLease(held, new Date(now.getTime() + 1_000), later)).toEqual({ ok: true, data: null });
    // After it expires, the next attempt takes it.
    const expired = await store.claimLease(held, new Date(later.getTime() + 1), new Date(later.getTime() + 30_000));
    expect(expired.ok && expired.data?.provisioning_attempts).toBe(2);
    // A writer holding the stale counter can no longer activate.
    expect(await store.markActive(row.id, 1, false, new Date())).toEqual({ ok: true, data: null });
    const active = await store.markActive(row.id, 2, true, new Date());
    expect(active.ok && active.data?.state).toBe("active");
    expect(await store.markConflict(row.id, 2, new Date())).toEqual({ ok: true, data: null });
  });

  it("never lets a row's owner, home, kind or localpart change", async () => {
    const [row] = (await db.from("matrix_accounts").select("id").eq("owner_user_id", owner)).data!;
    for (const patch of [
      { localpart: "pzzzzzzzzzzzzzzzzzzzz" },
      { owner_user_id: other },
      { server_name: "elsewhere.test" },
    ]) {
      const result = await db.from("matrix_accounts").update(patch).eq("id", row.id);
      expect(result.error?.code).toBe("23514");
    }
  });

  it("refuses a localpart outside the person format", async () => {
    for (const localpart of ["admin", "Pabcdefghijklmnopqrst", "pabcdefghijklmnopqrs1", "pabc"]) {
      const result = await db
        .from("matrix_accounts")
        .insert({ owner_user_id: await newUser(), server_name: SERVER, localpart });
      expect(result.error?.code).toBe("23514");
    }
  });

  it("is invisible and unwritable to anon and authenticated", async () => {
    const [row] = (await db.from("matrix_accounts").select("id").eq("owner_user_id", owner)).data!;
    for (const [role, caller] of [
      ["anon", null],
      ["authenticated", owner],
    ] as const) {
      expect((await asRole(role, caller, "select * from public.matrix_accounts where id = $1", [row.id])).code).toBe("42501");
      expect(
        (await asRole(role, caller, "update public.matrix_accounts set state = 'active' where id = $1", [row.id])).code,
      ).toBe("42501");
    }
  });

  async function activeUser(reset: "allowed" | "off" = "allowed") {
    const user = await newUser();
    const hs = fakeHomeserver(SERVER);
    const result = await ensureAccount(
      {
        store: dbAccountStore(db),
        homeserver: hs.homeserver,
        serverName: SERVER,
        identityReset: reset,
        reauthEncryptionSecret: reset === "allowed" ? "e".repeat(40) : null,
        leaseMs: 30_000,
      },
      user,
    );
    if (!result.ok) throw new Error("provisioning failed");
    return { user, hs, row: result.data };
  }

  it("refuses to delete an auth user while their chat account is open, in every open state", async () => {
    for (const state of ["active", "provisioning", "conflict", "deactivating"]) {
      const { user, row } = await activeUser();
      if (state !== "active") {
        const forced = await db.from("matrix_accounts").update({ state }).eq("id", row.id);
        expect(forced.error, state).toBeNull();
      }
      const deleted = await stackAuth().admin.deleteUser(user);
      expect(deleted.error, state).not.toBeNull();
      const still = await db.from("matrix_accounts").select("owner_user_id, state").eq("id", row.id).single();
      expect(still.data, state).toEqual({ owner_user_id: user, state });
      expect((await stackAuth().admin.getUserById(user)).data.user?.id, state).toBe(user);
    }
  });

  it("closes through the bridge, then lets the auth user go and keeps a tombstone with nothing personal", async () => {
    const { user, hs, row } = await activeUser();
    const closed = await closeMatrixAccountsForUser(db, user, { config: config(), homeserver: hs.homeserver, log: () => undefined });
    expect(closed).toEqual({ ok: true, data: { closed: 1, alreadyClosed: 0 } });
    expect(hs.accounts.get(`@${row.localpart}:${SERVER}`)).toMatchObject({ deactivated: true, devices: [] });
    const deleted = await stackAuth().admin.deleteUser(user);
    expect(deleted.error).toBeNull();
    const tomb = await db.from("matrix_accounts").select("*").eq("id", row.id).single();
    expect(tomb.data).toMatchObject({
      owner_user_id: null,
      server_name: SERVER,
      localpart: row.localpart,
      state: "deactivated",
      reauth_secret_ciphertext: null,
      reauth_secret_iv: null,
      reauth_secret_tag: null,
    });
    expect(tomb.data!.deactivated_at).toEqual(expect.any(String));
    // The localpart stays reserved: nobody else's row can take it.
    const reuse = await dbAccountStore(db).insertProvisioning({
      id: randomUUID(),
      ownerUserId: await newUser(),
      serverName: SERVER,
      localpart: row.localpart,
      sealed: null,
    });
    expect(reuse).toEqual({ ok: true, data: "duplicate" });
    // The tombstone cannot be deleted, given an owner, or reopened.
    expect((await db.from("matrix_accounts").delete().eq("id", row.id)).error?.code).toBe("23514");
    expect((await db.from("matrix_accounts").update({ owner_user_id: owner }).eq("id", row.id)).error?.code).toBe("23514");
    expect((await db.from("matrix_accounts").update({ state: "active" }).eq("id", row.id)).error?.code).toBe("23514");
  });

  it("only clears an owner on a closed row, and a closed row holds no secret", async () => {
    const { row } = await activeUser();
    // Not even the service role can detach an open row from its owner.
    expect((await db.from("matrix_accounts").update({ owner_user_id: null }).eq("id", row.id)).error?.code).toBe("23514");
    // Closed with the secret still on it: the owner cannot be cleared.
    await db.from("matrix_accounts").update({ state: "deactivated", deactivated_at: new Date().toISOString() }).eq("id", row.id);
    expect((await db.from("matrix_accounts").update({ owner_user_id: null }).eq("id", row.id)).error?.code).toBe("23514");
    // A closed row needs its time.
    const { row: other } = await activeUser();
    expect((await db.from("matrix_accounts").update({ state: "deactivated" }).eq("id", other.id)).error?.code).toBe("23514");
  });

  it("never deletes an active or closing row, and still lets an operator delete a provisioning or conflict row", async () => {
    const { row } = await activeUser();
    expect((await db.from("matrix_accounts").delete().eq("id", row.id)).error?.code).toBe("23514");
    await db.from("matrix_accounts").update({ state: "deactivating" }).eq("id", row.id);
    expect((await db.from("matrix_accounts").delete().eq("id", row.id)).error?.code).toBe("23514");
    expect((await db.from("matrix_accounts").update({ state: "active" }).eq("id", row.id)).error?.code).toBe("23514");
    for (const state of ["provisioning", "conflict"]) {
      const { row: open } = await activeUser();
      await db.from("matrix_accounts").update({ state }).eq("id", open.id);
      expect((await db.from("matrix_accounts").delete().eq("id", open.id)).error, state).toBeNull();
    }
  });

  it("starts deactivation only by compare-and-set, and a provisioning row only once its lease is free", async () => {
    const store = dbAccountStore(db);
    const { row } = await activeUser();
    const [a, b] = await Promise.all([store.beginDeactivation(row, new Date()), store.beginDeactivation(row, new Date())]);
    expect([a, b].filter((r) => r.ok && r.data)).toHaveLength(1);
    const closed = await store.markDeactivated(row.id, new Date());
    expect(closed.ok && closed.data).toMatchObject({ state: "deactivated", reauth_secret_ciphertext: null });
    expect(await store.markDeactivated(row.id, new Date())).toEqual({ ok: true, data: null });

    const user = await newUser();
    const inserted = await store.insertProvisioning({ id: randomUUID(), ownerUserId: user, serverName: SERVER, localpart: `p${"t".repeat(20)}`, sealed: null });
    if (!inserted.ok || inserted.data === "duplicate") throw new Error("insert failed");
    const now = new Date();
    const leased = await store.claimLease(inserted.data, now, new Date(now.getTime() + 30_000));
    if (!leased.ok || !leased.data) throw new Error("lease failed");
    expect(await store.beginDeactivation(leased.data, new Date(now.getTime() + 1_000))).toEqual({ ok: true, data: null });
    const begun = await store.beginDeactivation(leased.data, new Date(now.getTime() + 31_000));
    expect(begun.ok && begun.data?.state).toBe("deactivating");
  });

  const sealedSession = (n: number) => ({
    identity_reset_session_ciphertext: `c${n}`,
    identity_reset_session_iv: `i${n}`,
    identity_reset_session_tag: `t${n}`,
  });
  const LIMITS = { max: 3, windowSeconds: 24 * 60 * 60, closeAfterSeconds: 120 };

  it("takes identity resets in database time: three in any rolling 24 hours, one open session at a time", async () => {
    const store = dbAccountStore(db);
    const { row } = await activeUser();
    for (let i = 1; i <= 3; i += 1) {
      expect(await store.takeResetSlot(row.id, sealedSession(i), LIMITS)).toEqual({ ok: true, data: "taken" });
      // The next one waits until this session is closed.
      expect(await store.takeResetSlot(row.id, sealedSession(9), LIMITS)).toEqual({ ok: true, data: "pending" });
      expect(await store.clearResetSession(row.id, "wrong")).toEqual({ ok: true, data: false });
      expect(await store.clearResetSession(row.id, `c${i}`)).toEqual({ ok: true, data: true });
    }
    expect(await store.takeResetSlot(row.id, sealedSession(4), LIMITS)).toEqual({ ok: true, data: "limited" });
    const [{ times, close_after_s }] = await stackSql(
      "select identity_reset_times as times, extract(epoch from identity_reset_session_close_after - now()) as close_after_s from public.matrix_accounts where id = $1",
      [row.id],
    );
    expect((times as unknown[]).length).toBe(3);
    expect(close_after_s).toBeNull();
    // Move only the oldest reset 25 hours back: exactly one slot frees (rolling, not a fixed window).
    await stackSql(
      "update public.matrix_accounts set identity_reset_times = array[now() - interval '25 hours'] || identity_reset_times[2:3] where id = $1",
      [row.id],
    );
    expect(await store.takeResetSlot(row.id, sealedSession(5), LIMITS)).toEqual({ ok: true, data: "taken" });
    const [after] = await stackSql(
      "select cardinality(identity_reset_times) as n, extract(epoch from identity_reset_session_close_after - now()) as close_after_s from public.matrix_accounts where id = $1",
      [row.id],
    );
    expect(after.n).toBe(3);
    expect(Number(after.close_after_s)).toBeGreaterThan(110);
    expect(Number(after.close_after_s)).toBeLessThanOrEqual(120);
    await store.clearResetSession(row.id, "c5");
    expect(await store.takeResetSlot(row.id, sealedSession(6), LIMITS)).toEqual({ ok: true, data: "limited" });
    // Two concurrent takes on a fresh row: one is taken, the other waits for its session.
    const { row: fresh } = await activeUser();
    const both = await Promise.all([store.takeResetSlot(fresh.id, sealedSession(7), LIMITS), store.takeResetSlot(fresh.id, sealedSession(8), LIMITS)]);
    expect(both.map((r) => r.ok && r.data).sort()).toEqual(["pending", "taken"]);
    // Not for a closed row, and not for the sink.
    expect(await store.takeResetSlot(randomUUID(), sealedSession(1), LIMITS)).toEqual({ ok: true, data: "not_active" });
  });

  it("drops the reset history and any open session when the row is closed, so the owner can go", async () => {
    const store = dbAccountStore(db);
    const { user, row } = await activeUser();
    await store.takeResetSlot(row.id, sealedSession(1), LIMITS);
    await stackSql("update public.matrix_accounts set state = 'deactivating' where id = $1", [row.id]);
    const closed = await store.markDeactivated(row.id, new Date());
    expect(closed.ok && closed.data).toMatchObject({ state: "deactivated", identity_reset_session_ciphertext: null, identity_reset_session_close_after: null });
    expect(closed.ok && closed.data && closed.data.identity_reset_times).toEqual([]);
    expect((await stackAuth().admin.deleteUser(user)).error).toBeNull();
  });

  it("keeps one reset sink per home, owned by no one, which can never become a person's", async () => {
    const store = dbAccountStore(db);
    const home = `sink-${randomUUID().slice(0, 8)}.test`;
    const sealed = { reauth_secret_ciphertext: "c", reauth_secret_iv: "i", reauth_secret_tag: "t" };
    const first = await store.insertSink({ id: randomUUID(), serverName: home, localpart: `p${"s".repeat(20)}`, sealed });
    if (!first.ok || first.data === "duplicate") throw new Error("sink insert failed");
    expect(first.data).toMatchObject({ kind: "reset_sink", owner_user_id: null, state: "provisioning" });
    expect(await store.insertSink({ id: randomUUID(), serverName: home, localpart: `p${"r".repeat(20)}`, sealed })).toEqual({ ok: true, data: "duplicate" });
    const active = await store.markSinkActive(first.data.id, new Date());
    expect(active.ok && active.data?.state).toBe("active");
    expect((await store.findSink(home)).ok).toBe(true);
    // No owner, no reset history or session, no change of kind, no deletion.
    expect((await db.from("matrix_accounts").update({ owner_user_id: owner }).eq("id", first.data.id)).error?.code).toBe("23514");
    expect((await db.from("matrix_accounts").update({ kind: "person" }).eq("id", first.data.id)).error?.code).toBe("23514");
    expect((await db.from("matrix_accounts").update({ ...sealedSession(1), identity_reset_session_close_after: new Date().toISOString() }).eq("id", first.data.id)).error?.code).toBe("23514");
    expect(await store.takeResetSlot(first.data.id, sealedSession(1), LIMITS)).toEqual({ ok: true, data: "not_active" });
    expect((await db.from("matrix_accounts").delete().eq("id", first.data.id)).error?.code).toBe("23514");
    // A person row cannot be inserted without an owner either.
    const ownerless = await db.from("matrix_accounts").insert({ kind: "person", owner_user_id: null, server_name: home, localpart: `p${"q".repeat(20)}`, state: "active" });
    expect(ownerless.error?.code).toBe("23514");
  });

  /** The operator SQL in docs/matrix-identity.md, exactly as written there, with its placeholder bound. */
  function operatorSql(name: string): string {
    const doc = readFileSync(path.resolve(__dirname, "../../../../docs/matrix-identity.md"), "utf8");
    const marker = `<!-- operator-sql: ${name} -->`;
    const at = doc.indexOf(marker);
    expect(at, name).toBeGreaterThan(-1);
    const block = /```sql\n([\s\S]*?)```/.exec(doc.slice(at))!;
    return block[1].replace(/^ +/gm, "").replace(/'<(row id|job id|server name)>'/g, () => "$1");
  }

  it("runs the documented operator SQL as written: delete a conflict row (never a closed one), close a row by hand", async () => {
    const { row: conflicted } = await activeUser();
    await stackSql("update public.matrix_accounts set state = 'conflict', conflict_detected_at = now() where id = $1", [conflicted.id]);
    await stackSql(operatorSql("delete-conflict-row"), [conflicted.id]);
    expect(await stackSql("select id from public.matrix_accounts where id = $1", [conflicted.id])).toEqual([]);

    // Closed by hand, with a reset session open: the owner can then be deleted, leaving a tombstone.
    const { user, row } = await activeUser();
    await dbAccountStore(db).takeResetSlot(row.id, sealedSession(1), LIMITS);
    expect((await stackAuth().admin.deleteUser(user)).error).not.toBeNull();
    await stackSql(operatorSql("close-row-by-hand"), [row.id]);
    expect((await stackAuth().admin.deleteUser(user)).error).toBeNull();
    const [tomb] = await stackSql("select owner_user_id, state, reauth_secret_ciphertext, identity_reset_session_ciphertext from public.matrix_accounts where id = $1", [row.id]);
    expect(tomb).toEqual({ owner_user_id: null, state: "deactivated", reauth_secret_ciphertext: null, identity_reset_session_ciphertext: null });
    // The conflict-row delete does nothing to a closed row.
    await stackSql(operatorSql("delete-conflict-row"), [row.id]);
    expect(await stackSql("select id from public.matrix_accounts where id = $1", [row.id])).toHaveLength(1);
  });

  it("runs the documented SQL that purges stored passwords (never the sink's), counts open resets, and retires a reset sink", async () => {
    const store = dbAccountStore(db);
    const home = `retire-${randomUUID().slice(0, 8)}.test`;
    const sealed = { reauth_secret_ciphertext: "c", reauth_secret_iv: "i", reauth_secret_tag: "t" };
    const sink = await store.insertSink({ id: randomUUID(), serverName: home, localpart: `p${"u".repeat(20)}`, sealed });
    if (!sink.ok || sink.data === "duplicate") throw new Error("sink insert failed");
    await store.markSinkActive(sink.data.id, new Date());
    const { row } = await activeUser();
    expect(row.reauth_secret_ciphertext).not.toBeNull();
    // The purge is written for the whole table; run it inside a transaction scoped to these two rows' view.
    await stackSql(operatorSql("purge-stored-passwords").replace(/;\s*$/, ` and id in ('${row.id}', '${sink.data.id}');`));
    const [person] = await stackSql("select reauth_secret_ciphertext from public.matrix_accounts where id = $1", [row.id]);
    const [kept] = await stackSql("select reauth_secret_ciphertext from public.matrix_accounts where id = $1", [sink.data.id]);
    expect(person.reauth_secret_ciphertext).toBeNull();
    expect(kept.reauth_secret_ciphertext).toBe("c");

    // Before rotating the secret: the open-reset check counts a recorded session.
    const openResets = async () => Number((await stackSql(operatorSql("open-reset-sessions")))[0].open_resets);
    const before = await openResets();
    expect(await store.takeResetSlot(row.id, sealedSession(1), LIMITS)).toEqual({ ok: true, data: "taken" });
    expect(await openResets()).toBe(before + 1);

    await stackSql(operatorSql("retire-reset-sink"), [home]);
    const [retired] = await stackSql("select state, reauth_secret_ciphertext from public.matrix_accounts where id = $1", [sink.data.id]);
    expect(retired).toEqual({ state: "deactivated", reauth_secret_ciphertext: null });
    expect(await store.findSink(home)).toEqual({ ok: true, data: null });
    // A new sink may now be made for the home; the retired one stays.
    const again = await store.insertSink({ id: randomUUID(), serverName: home, localpart: `p${"v".repeat(20)}`, sealed });
    expect(again.ok && again.data !== "duplicate").toBe(true);
  });

  it("runs the documented SQL that finds and requeues a failed account deletion", async () => {
    const [job] = await stackSql(
      "insert into public.db_jobs (kind, payload, status, attempts, max_attempts, finished_at, last_error) values ('account.delete', $1, 'failed', 20, 20, now(), 'chat account not closed: step=deactivate kind=server_error status=502') returning id",
      [{ userId: randomUUID() }],
    );
    const found = await stackSql(operatorSql("find-failed-deletions"));
    expect(found.map((r) => r.id)).toContain(job.id);
    await stackSql(operatorSql("requeue-failed-deletion"), [job.id]);
    const [requeued] = await stackSql("select status, attempts, finished_at from public.db_jobs where id = $1", [job.id]);
    expect(requeued).toEqual({ status: "pending", attempts: 0, finished_at: null });
    await stackSql("delete from public.db_jobs where id = $1", [job.id]);
  });

  it("counts, for the startup check, the person accounts chat as configured cannot close", async () => {
    await activeUser();
    const count = async (sql: string, params: unknown[] = []) => Number((await stackSql(sql, params))[0].n);
    const open = "select count(*) as n from public.matrix_accounts where kind in ('person', 'agent') and state <> 'deactivated'";
    // Switched off: every open person account waits.
    expect(await chatAccountsAwaitingBridge(db, null)).toEqual({ status: "waiting", open: await count(open) });
    // Configured for this home: only those on other homes wait.
    const others = await count(`${open} and server_name <> $1`, [SERVER]);
    expect(await chatAccountsAwaitingBridge(db, config())).toEqual(others === 0 ? { status: "fine" } : { status: "waiting", open: others });
  });

  it("finds active accounts among a list of owners on one home only", async () => {
    const { user: a } = await activeUser();
    const { user: b, row: rowB } = await activeUser();
    await db.from("matrix_accounts").update({ state: "deactivated", deactivated_at: new Date().toISOString(), reauth_secret_ciphertext: null, reauth_secret_iv: null, reauth_secret_tag: null }).eq("id", rowB.id);
    const found = await dbAccountStore(db).findActiveForOwners([a, b, randomUUID()], SERVER);
    expect(found.ok && found.data.map((r) => r.owner_user_id)).toEqual([a]);
    expect(await dbAccountStore(db).findActiveForOwners([a], `x${SERVER}`)).toEqual({ ok: true, data: [] });
  });
});

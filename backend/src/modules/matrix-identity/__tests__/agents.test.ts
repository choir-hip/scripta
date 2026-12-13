import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { BRAND } from "../../../lib/brand";
import type { Db } from "../../../lib/db";
import {
  AGENT_DISPLAY_NAME,
  closeMatrixAccountsForUser,
  createMatrixSession,
  deactivateAgentPrincipal,
  deactivateAgentPrincipalsForOwner,
  getMatrixAccount,
  getOrCreateAgentPrincipal,
  listMatrixDevices,
  mintAgentLoginToken,
  provisionAgentPrincipal,
  removeAllMatrixDevices,
  removeMatrixDevice,
  resolveColleagues,
} from "../matrixIdentity.service";
import { dbAccountStore } from "../matrixIdentity.store";
import { tablesDb, testBridge, userIdOf } from "./bridge";

const db = {} as Db;
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function decodeJwtPayload(token: string) {
  const [headerB64, payloadB64, sigB64] = token.split(".");
  return {
    header: JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Record<string, unknown>,
    signingInput: Buffer.from(`${headerB64}.${payloadB64}`),
    signature: Buffer.from(sigB64, "base64url"),
  };
}

describe("provisionAgentPrincipal & getOrCreateAgentPrincipal", () => {
  it("provisions kind='agent' with ^a[a-z2-7]{20}$, neutral displayname, paired agent_principals row, and audit", async () => {
    const t = testBridge();
    const ownerPerson = await t.provision(OWNER);
    t.hs.calls.length = 0;

    const res = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.data.created).toBe(true);
    expect(res.data.localpart).toMatch(/^a[a-z2-7]{20}$/);
    expect(res.data.homeserver).toBe("home-a.test");
    expect(res.data.userId).toBe(`@${res.data.localpart}:home-a.test`);
    expect(res.data.account).toMatchObject({
      kind: "agent",
      state: "active",
      owner_user_id: OWNER,
      server_name: "home-a.test",
      localpart: res.data.localpart,
      reauth_secret_ciphertext: null,
    });
    expect(res.data.account.id).not.toBe(ownerPerson.id);
    expect(res.data.principal).toMatchObject({
      matrix_account_id: res.data.account.id,
      owner_user_id: OWNER,
      runtime: "private-agent",
      device_id: null,
      state: "active",
      revoked_at: null,
      revoked_reason: null,
    });

    // Homeserver registration uses fixed neutral displayname (no product name, no owner name),
    // non-admin flag, and logs out the temporary registration device.
    expect(t.hs.calls.map((c) => c.op)).toEqual(["registerUser", "logout"]);
    const hsAccount = t.hs.accounts.get(res.data.userId)!;
    expect(hsAccount.admin).toBe(false);
    expect(hsAccount.displayname).toBe(AGENT_DISPLAY_NAME);
    expect(hsAccount.displayname).toBe("Agent");
    expect((hsAccount.displayname ?? "").toLowerCase()).not.toContain(BRAND.name.toLowerCase());
    expect(hsAccount.devices).toEqual([]);

    expect(t.audits).toEqual([
      {
        userId: OWNER,
        action: "agent.principal.created",
        surface: "agent-threads",
        detail: {
          principalId: res.data.principal.id,
          matrixAccountId: res.data.account.id,
          runtime: "private-agent",
        },
      },
    ]);
  });

  it("is idempotent for private-agent and creates separate principals for computer", async () => {
    const t = testBridge();
    await t.provision(OWNER);

    const first = await getOrCreateAgentPrincipal(db, { ownerUserId: OWNER }, t.overrides);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.created).toBe(true);

    t.hs.calls.length = 0;
    const second = await getOrCreateAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.created).toBe(false);
    expect(second.data.principal.id).toBe(first.data.principal.id);
    expect(second.data.userId).toBe(first.data.userId);
    expect(t.hs.calls).toEqual([]);
    expect(t.audits).toHaveLength(1);

    const comp1 = await getOrCreateAgentPrincipal(db, { ownerUserId: OWNER, runtime: "computer" }, t.overrides);
    const comp2 = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "computer" }, t.overrides);
    expect(comp1.ok && comp2.ok).toBe(true);
    if (!comp1.ok || !comp2.ok) return;
    expect(comp1.data.principal.id).not.toBe(first.data.principal.id);
    expect(comp2.data.principal.id).not.toBe(comp1.data.principal.id);
    expect(comp2.data.localpart).not.toBe(comp1.data.localpart);
    expect(t.audits).toHaveLength(3);
  });

  it("retries when a generated agent localpart collides in the store", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const firstDraw = "aaaaaaaaaaaaaaaaaaaaa";
    const secondDraw = "abbbbbbbbbbbbbbbbbbbb";
    const first = await provisionAgentPrincipal(
      db,
      { ownerUserId: OWNER, runtime: "computer" },
      { ...t.overrides, newLocalpart: () => firstDraw },
    );
    expect(first.ok).toBe(true);

    const draws = [firstDraw, secondDraw];
    const second = await provisionAgentPrincipal(
      db,
      { ownerUserId: OWNER, runtime: "computer" },
      { ...t.overrides, newLocalpart: () => draws.shift()! },
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.localpart).toBe(secondDraw);
  });

  it("refuses invalid runtime, unconfigured bridge, or missing/inactive owner person account", async () => {
    const t = testBridge();
    expect(
      await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "invalid" as never }, t.overrides),
    ).toMatchObject({ ok: false, kind: "validation", code: "invalid_runtime" });

    expect(
      await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, { ...t.overrides, config: null }),
    ).toMatchObject({ ok: false, kind: "not_found", code: "chat_identity_unavailable" });

    // Owner has no person Matrix account yet
    expect(
      await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides),
    ).toMatchObject({ ok: false, kind: "forbidden", code: "chat_account_not_active" });

    // Owner's person Matrix account is deactivated
    const person = await t.provision(OWNER);
    t.memory.patch(person.id, { state: "deactivated", deactivated_at: new Date().toISOString() });
    expect(
      await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides),
    ).toMatchObject({ ok: false, kind: "forbidden", code: "chat_account_closed" });

    // Never leaves an agent principal or homeserver user on refusal
    expect(t.memory.principals()).toEqual([]);
  });

  it("marks conflict and refuses when the homeserver already holds an account at the agent localpart", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const takenLocalpart = "acccccccccccccccccccc";
    t.hs.accounts.set(`@${takenLocalpart}:home-a.test`, {
      password: "x",
      admin: false,
      creationTimeMs: Date.now(),
      devices: ["OTHER"],
    });
    const res = await provisionAgentPrincipal(
      db,
      { ownerUserId: OWNER, runtime: "private-agent" },
      { ...t.overrides, newLocalpart: () => takenLocalpart },
    );
    expect(res).toMatchObject({ ok: false, kind: "conflict", code: "chat_identity_blocked" });
    expect(t.memory.rows().find((r) => r.localpart === takenLocalpart)?.state).toBe("conflict");
    expect(t.memory.principals()).toEqual([]);
    expect(t.logs.some((l) => l.message.includes("ALERT localpart collision"))).toBe(true);
  });

  it("refuses if an injected localpart generator produces a person localpart", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const res = await provisionAgentPrincipal(
      db,
      { ownerUserId: OWNER, runtime: "private-agent" },
      { ...t.overrides, newLocalpart: () => "pabcdefghijklmnopqrst" },
    );
    expect(res).toMatchObject({ ok: false, kind: "error" });
    expect(t.memory.principals()).toEqual([]);
  });

  it("handles concurrent private-agent provisioning without duplicates and cleans up the race loser", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    t.hs.calls.length = 0;

    // Hold both registerUser calls until both callers have passed the initial
    // findActivePrivateAgent check so both attempt to insertAgentPrincipal.
    let arrived = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const gatedOverrides = {
      ...t.overrides,
      homeserver: {
        ...t.hs.homeserver,
        async registerUser(args: { localpart: string; password: string; displayname?: string }) {
          arrived += 1;
          if (arrived === 2) releaseGate();
          await gate;
          return t.hs.homeserver.registerUser(args);
        },
      },
    };

    const [first, second] = await Promise.all([
      getOrCreateAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, gatedOverrides),
      getOrCreateAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, gatedOverrides),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.data.principal.id).toBe(second.data.principal.id);
    expect(first.data.userId).toBe(second.data.userId);
    expect([first.data.created, second.data.created].sort()).toEqual([false, true]);

    const activePrivate = t.memory
      .principals()
      .filter((p) => p.owner_user_id === OWNER && p.runtime === "private-agent" && p.state === "active");
    expect(activePrivate).toHaveLength(1);
    expect(activePrivate[0]!.id).toBe(first.data.principal.id);

    const agentRows = t.memory.rows().filter((r) => r.kind === "agent" && r.owner_user_id === OWNER);
    expect(agentRows).toHaveLength(2);
    const winningRow = agentRows.find((r) => r.state === "active");
    const losingRow = agentRows.find((r) => r.state === "deactivated");
    expect(winningRow?.id).toBe(first.data.account.id);
    expect(losingRow).toBeDefined();
    expect(losingRow?.deactivated_at).not.toBeNull();

    const losingUserId = `@${losingRow!.localpart}:${losingRow!.server_name}`;
    expect(t.hs.accounts.get(first.data.userId)?.deactivated).toBeFalsy();
    expect(t.hs.accounts.get(first.data.userId)?.devices).toEqual([]);
    expect(t.hs.accounts.get(losingUserId)).toMatchObject({ deactivated: true, erased: true, devices: [] });
    expect(t.audits).toHaveLength(1);
  });

  it("allows provisioning a new private-agent after the previous one is revoked", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const first = await getOrCreateAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    if (!first.ok) throw new Error("setup failed");
    await deactivateAgentPrincipal(db, { principalId: first.data.principal.id, reason: "owner" }, t.overrides);

    const second = await getOrCreateAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.created).toBe(true);
    expect(second.data.principal.id).not.toBe(first.data.principal.id);
    expect(t.memory.principals().filter((p) => p.state === "active")).toHaveLength(1);
  });

  it("cleans up homeserver user and matrix_accounts row when logout + deleteDevices fail", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const localpart = "acccccccccccccccccccd";
    t.hs.failNext("logout", { kind: "server_error", status: 500 });
    t.hs.failNext("deleteDevices", { kind: "unreachable", reason: "timeout" });

    const res = await provisionAgentPrincipal(
      db,
      { ownerUserId: OWNER, runtime: "private-agent" },
      { ...t.overrides, newLocalpart: () => localpart },
    );
    expect(res).toMatchObject({ ok: false, kind: "error" });
    expect(t.hs.accounts.get(`@${localpart}:home-a.test`)).toMatchObject({
      deactivated: true,
      erased: true,
      devices: [],
    });
    const row = t.memory.rows().find((r) => r.localpart === localpart);
    expect(row?.state).toBe("deactivated");
    expect(row?.deactivated_at).not.toBeNull();
    expect(t.memory.principals()).toEqual([]);
  });

  it("cleans up homeserver user and matrix_accounts row when markActive fails", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const localpart = "addddddddddddddddddde";
    t.memory.failNext("markActive");

    const res = await provisionAgentPrincipal(
      db,
      { ownerUserId: OWNER, runtime: "private-agent" },
      { ...t.overrides, newLocalpart: () => localpart },
    );
    expect(res).toMatchObject({ ok: false, kind: "error" });
    expect(t.hs.accounts.get(`@${localpart}:home-a.test`)).toMatchObject({
      deactivated: true,
      erased: true,
      devices: [],
    });
    const row = t.memory.rows().find((r) => r.localpart === localpart);
    expect(row?.state).toBe("deactivated");
    expect(row?.deactivated_at).not.toBeNull();
    expect(t.memory.principals()).toEqual([]);
  });

  it("cleans up homeserver user and matrix_accounts row when insertAgentPrincipal fails", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const localpart = "aeeeeeeeeeeeeeeeeeeef";
    t.memory.failNext("insertAgentPrincipal");

    const res = await provisionAgentPrincipal(
      db,
      { ownerUserId: OWNER, runtime: "private-agent" },
      { ...t.overrides, newLocalpart: () => localpart },
    );
    expect(res).toMatchObject({ ok: false, kind: "error" });
    expect(t.hs.accounts.get(`@${localpart}:home-a.test`)).toMatchObject({
      deactivated: true,
      erased: true,
      devices: [],
    });
    const row = t.memory.rows().find((r) => r.localpart === localpart);
    expect(row?.state).toBe("deactivated");
    expect(row?.deactivated_at).not.toBeNull();
    expect(t.memory.principals()).toEqual([]);
  });

  it("cleans up homeserver user and matrix_accounts row when registerUser returns a mismatched userId", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const localpart = "afffffffffffffffffffg";
    const res = await provisionAgentPrincipal(
      db,
      { ownerUserId: OWNER, runtime: "private-agent" },
      {
        ...t.overrides,
        newLocalpart: () => localpart,
        homeserver: {
          ...t.hs.homeserver,
          async registerUser(args) {
            const inner = await t.hs.homeserver.registerUser(args);
            if (!inner.ok) return inner;
            return { ok: true, data: { ...inner.data, userId: "@amismatcheduseraaaaaa:home-a.test" } };
          },
        },
      },
    );
    expect(res).toMatchObject({ ok: false, kind: "error" });
    expect(t.hs.accounts.get(`@${localpart}:home-a.test`)).toMatchObject({
      deactivated: true,
      erased: true,
      devices: [],
    });
    const row = t.memory.rows().find((r) => r.localpart === localpart);
    expect(row?.state).toBe("deactivated");
    expect(row?.deactivated_at).not.toBeNull();
    expect(t.memory.principals()).toEqual([]);
  });
});

describe("mintAgentLoginToken", () => {
  it("mints an ES256 login token strictly for the agent's @a…:home account, never the owner's", async () => {
    const t = testBridge();
    const ownerRow = await t.provision(OWNER);
    const provisioned = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    expect(provisioned.ok).toBe(true);
    if (!provisioned.ok) return;

    const minted = await mintAgentLoginToken(
      db,
      { principalId: provisioned.data.principal.id, ownerUserId: OWNER },
      t.overrides,
    );
    expect(minted.ok).toBe(true);
    if (!minted.ok) return;

    expect(minted.data).toMatchObject({
      userId: provisioned.data.userId,
      localpart: provisioned.data.localpart,
      homeserver: "home-a.test",
      principalId: provisioned.data.principal.id,
      expiresAt: new Date(t.now().getTime() + 60_000).toISOString(),
    });
    expect(minted.data.localpart).not.toBe(ownerRow.localpart);
    expect(minted.data.userId).toMatch(/^@a[a-z2-7]{20}:home-a\.test$/);

    const { header, payload, signingInput, signature } = decodeJwtPayload(minted.data.loginToken);
    expect(header).toEqual({ alg: "ES256", typ: "JWT" });
    expect(payload).toMatchObject({
      sub: provisioned.data.localpart,
      iss: t.config!.loginIssuer,
      aud: "home-a.test",
    });
    expect(payload.sub).not.toBe(ownerRow.localpart);
    const pub = crypto.createPublicKey(t.config!.loginSigningKey);
    expect(crypto.verify("sha256", signingInput, { key: pub, dsaEncoding: "ieee-p1363" }, signature)).toBe(true);
  });

  it("refuses another owner when ownerUserId is provided, a revoked principal, or inactive agent account", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    await t.provision(OTHER);
    const provisioned = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    if (!provisioned.ok) throw new Error("setup failed");
    const principalId = provisioned.data.principal.id;

    expect(await mintAgentLoginToken(db, { principalId, ownerUserId: OTHER }, t.overrides)).toMatchObject({
      ok: false,
      kind: "not_found",
      code: "agent_principal_not_found",
    });

    t.memory.patch(provisioned.data.account.id, { state: "deactivated", deactivated_at: t.now().toISOString() });
    expect(await mintAgentLoginToken(db, { principalId }, t.overrides)).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "chat_account_closed",
    });

    t.memory.patch(provisioned.data.account.id, { state: "active", deactivated_at: null });
    t.memory.patchPrincipal(principalId, { state: "revoked", revoked_at: t.now().toISOString(), revoked_reason: "owner" });
    expect(await mintAgentLoginToken(db, { principalId }, t.overrides)).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "agent_principal_revoked",
    });
  });

  it("refuses to mint for a person or reset_sink account or a p… localpart", async () => {
    const t = testBridge();
    const personRow = await t.provision(OWNER);
    const sinkLocalpart = "psinkkkkkkkkkkkkkkkkk";
    const forgedPrincipalId = crypto.randomUUID();
    const custom = {
      ...t.overrides,
      store: {
        ...t.memory.store,
        async findAgentPrincipalById(id: string) {
          if (id === forgedPrincipalId) {
            return {
              ok: true as const,
              data: {
                id: forgedPrincipalId,
                matrix_account_id: personRow.id,
                owner_user_id: OWNER,
                runtime: "private-agent" as const,
                device_id: null,
                state: "active" as const,
                created_at: t.now().toISOString(),
                revoked_at: null,
                revoked_reason: null,
              },
            };
          }
          return t.memory.store.findAgentPrincipalById(id);
        },
      },
    };
    expect(await mintAgentLoginToken(db, { principalId: forgedPrincipalId }, custom)).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "invalid_agent_account",
    });

    // Also test kind='agent' row tampered with a p… localpart, and reset_sink row.
    const provisioned = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    if (!provisioned.ok) throw new Error("setup failed");
    t.memory.patch(provisioned.data.account.id, { localpart: "pbadagentlocalpartaaa" });
    expect(await mintAgentLoginToken(db, { principalId: provisioned.data.principal.id }, t.overrides)).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "invalid_agent_account",
    });
    t.memory.patch(provisioned.data.account.id, { kind: "reset_sink", owner_user_id: null, localpart: sinkLocalpart });
    expect(await mintAgentLoginToken(db, { principalId: provisioned.data.principal.id }, t.overrides)).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "invalid_agent_account",
    });
  });

  it("refuses to mint when the owner's person account is deactivated, missing, or belongs to another owner", async () => {
    const t = testBridge();
    const ownerRow = await t.provision(OWNER);
    const otherRow = await t.provision(OTHER);
    const provisioned = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    if (!provisioned.ok) throw new Error("setup failed");

    // Defense-in-depth: even if findPerson returned another user's person row, refuse.
    expect(
      await mintAgentLoginToken(
        db,
        { principalId: provisioned.data.principal.id },
        {
          ...t.overrides,
          store: {
            ...t.memory.store,
            async findPerson() {
              return { ok: true as const, data: otherRow };
            },
          },
        },
      ),
    ).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "owner_chat_account_inactive",
    });

    t.memory.patch(ownerRow.id, { state: "deactivated", deactivated_at: t.now().toISOString() });
    expect(await mintAgentLoginToken(db, { principalId: provisioned.data.principal.id }, t.overrides)).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "owner_chat_account_inactive",
    });
  });
});

describe("strict p… vs a… namespace isolation across human surfaces", () => {
  it("keeps agent accounts out of getMatrixAccount, createMatrixSession, resolveColleagues, and device management", async () => {
    const t = testBridge();
    const ownerPerson = await t.provision(OWNER);
    await t.provision(OTHER);
    const agent = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    if (!agent.ok) throw new Error("setup failed");

    // 1. resolveColleagues never includes agent accounts (even when owner has both person and agent,
    //    and even if a broken store returned an agent row from findActiveForOwners).
    const { db: orgDb } = tablesDb({
      org_members: [
        { org_id: ORG, user_id: OWNER, role: "member" },
        { org_id: ORG, user_id: OTHER, role: "member" },
      ],
      user_profiles: [
        { user_id: OWNER, email: "owner@firm.test", display_name: "Owner Person" },
        { user_id: OTHER, email: "other@firm.test", display_name: "Other Person" },
      ],
    });
    const contacts = await resolveColleagues(orgDb, { userId: OTHER, emailConfirmed: true, body: { org_id: ORG } }, t.overrides);
    expect(contacts).toEqual({
      ok: true,
      data: { contacts: [{ display_name: "Owner Person", user_id: userIdOf(ownerPerson) }], next_cursor: null },
    });
    expect(JSON.stringify(contacts)).not.toContain(agent.data.localpart);

    const leakyContactsStore = {
      ...t.memory.store,
      async findActiveForOwners() {
        return { ok: true as const, data: [agent.data.account, ownerPerson] };
      },
    };
    const filteredContacts = await resolveColleagues(
      orgDb,
      { userId: OTHER, emailConfirmed: true, body: { org_id: ORG } },
      { ...t.overrides, store: leakyContactsStore },
    );
    expect(filteredContacts).toEqual({
      ok: true,
      data: { contacts: [{ display_name: "Owner Person", user_id: userIdOf(ownerPerson) }], next_cursor: null },
    });

    // 2. getMatrixAccount, createMatrixSession, and device listing/removal refuse agent rows even if leaked by findPerson.
    const leakyPersonStore = {
      ...t.memory.store,
      async findPerson() {
        return { ok: true as const, data: agent.data.account };
      },
    };
    const leakyOverrides = { ...t.overrides, store: leakyPersonStore };
    expect(await getMatrixAccount(db, { userId: OWNER }, leakyOverrides)).toMatchObject({ ok: false, kind: "error" });
    expect(await createMatrixSession(db, { userId: OWNER, emailConfirmed: true }, leakyOverrides)).toMatchObject({
      ok: false,
      kind: "error",
    });
    expect(await listMatrixDevices(db, { userId: OWNER }, leakyOverrides)).toMatchObject({ ok: false, kind: "error" });
    expect(await removeMatrixDevice(db, { userId: OWNER, deviceId: "DEV1", network: null }, leakyOverrides)).toMatchObject({
      ok: false,
      kind: "error",
    });
    expect(await removeAllMatrixDevices(db, { userId: OWNER, network: null }, leakyOverrides)).toMatchObject({
      ok: false,
      kind: "error",
    });
  });
});

describe("agent principal deactivation & owner deletion cascade", () => {
  it("deactivateAgentPrincipal revokes principal, grants, and credentials, and deactivates the agent Matrix account", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const agent = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    if (!agent.ok) throw new Error("setup failed");
    const principalId = agent.data.principal.id;

    t.signIn(agent.data.userId, "AGENT_DEV_1");
    t.memory.seedAgentGrant({
      id: "77777777-7777-4777-8777-777777777771",
      principal_id: principalId,
      owner_user_id: OWNER,
      room_id: "!room:home-a.test",
      state: "active",
      revoke_reason: null,
      revoked_at: null,
    });
    t.memory.seedAgentCredential({
      id: "88888888-8888-4888-8888-888888888881",
      principal_id: principalId,
      revoked_at: null,
    });
    t.audits.length = 0;

    const res = await deactivateAgentPrincipal(db, { principalId, reason: "owner" }, t.overrides);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({
      revokedGrants: 1,
      revokedCredentials: 1,
      accountDeactivated: true,
      principal: { id: principalId, state: "revoked", revoked_reason: "owner" },
    });
    expect(t.memory.grants()[0]).toMatchObject({ state: "revoked", revoke_reason: "owner" });
    expect(t.memory.credentials()[0].revoked_at).not.toBeNull();
    expect(t.memory.rows().find((r) => r.id === agent.data.account.id)?.state).toBe("deactivated");
    expect(t.hs.accounts.get(agent.data.userId)).toMatchObject({ deactivated: true, erased: true, devices: [] });
    expect(t.audits.map((a) => a.action)).toEqual(["agent.grant.revoked", "agent.principal.revoked"]);

    expect(await mintAgentLoginToken(db, { principalId }, t.overrides)).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "agent_principal_revoked",
    });
  });

  it("deactivateAgentPrincipal revokes DB state even when homeserver deactivation fails (best-effort lifecycle)", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const agent = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    if (!agent.ok) throw new Error("setup failed");
    const principalId = agent.data.principal.id;
    t.memory.seedAgentCredential({
      id: "88888888-8888-4888-8888-888888888882",
      principal_id: principalId,
      revoked_at: null,
    });

    t.hs.failNext("deactivateUser", { kind: "unreachable", reason: "timeout" });
    const res = await deactivateAgentPrincipal(db, { principalId, reason: "offboarding" }, t.overrides);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.accountDeactivated).toBe(false);
    expect(res.data.principal.state).toBe("revoked");
    expect(res.data.principal.revoked_reason).toBe("offboarding");
    expect(t.memory.credentials()[0].revoked_at).not.toBeNull();
    // Account stays `deactivating` so closeMatrixAccountsForUser / retry can complete homeserver erasure later.
    expect(t.memory.rows().find((r) => r.id === agent.data.account.id)?.state).toBe("deactivating");

    expect(await mintAgentLoginToken(db, { principalId }, t.overrides)).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "agent_principal_revoked",
    });
  });

  it("deactivateAgentPrincipalsForOwner revokes all principals, grants, and credentials for one owner only", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    await t.provision(OTHER);
    const a1 = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    const a2 = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "computer" }, t.overrides);
    const b1 = await provisionAgentPrincipal(db, { ownerUserId: OTHER, runtime: "private-agent" }, t.overrides);
    if (!a1.ok || !a2.ok || !b1.ok) throw new Error("setup failed");

    t.memory.seedAgentGrant({
      id: "77777777-7777-4777-8777-777777777771",
      principal_id: a1.data.principal.id,
      owner_user_id: OWNER,
      room_id: "!r1:home-a.test",
      state: "active",
      revoke_reason: null,
      revoked_at: null,
    });
    t.memory.seedAgentGrant({
      id: "77777777-7777-4777-8777-777777777772",
      principal_id: b1.data.principal.id,
      owner_user_id: OTHER,
      room_id: "!r1:home-a.test",
      state: "active",
      revoke_reason: null,
      revoked_at: null,
    });
    t.memory.seedAgentCredential({
      id: "88888888-8888-4888-8888-888888888881",
      principal_id: a2.data.principal.id,
      revoked_at: null,
    });

    const res = await deactivateAgentPrincipalsForOwner(db, { ownerUserId: OWNER, reason: "offboarding" }, t.overrides);
    expect(res).toEqual({
      ok: true,
      data: { deactivatedPrincipals: 2, revokedGrants: 1, revokedCredentials: 1, closedAccounts: 2 },
    });
    expect(t.memory.principals().filter((p) => p.owner_user_id === OWNER).every((p) => p.state === "revoked")).toBe(true);
    expect(t.memory.principals().find((p) => p.owner_user_id === OTHER)?.state).toBe("active");
    expect(t.memory.grants().find((g) => g.owner_user_id === OTHER)?.state).toBe("active");
    expect(t.hs.accounts.get(b1.data.userId)?.deactivated).toBeFalsy();
  });

  it("deactivateAgentPrincipalsForOwner also closes unpaired active agent accounts for the owner", async () => {
    const t = testBridge();
    await t.provision(OWNER);
    const orphanLocalpart = "aorphanagentaaaaaaaaa";
    const orphanUserId = `@${orphanLocalpart}:home-a.test`;
    const inserted = await t.memory.store.insertAgentProvisioning({
      id: "99999999-9999-4999-8999-999999999991",
      ownerUserId: OWNER,
      serverName: "home-a.test",
      localpart: orphanLocalpart,
    });
    if (!inserted.ok || inserted.data === "duplicate") throw new Error("setup failed");
    const leased = await t.memory.store.claimLease(inserted.data, t.now(), new Date(t.now().getTime() + 10_000));
    if (!leased.ok || !leased.data) throw new Error("setup failed");
    await t.hs.homeserver.registerUser({ localpart: orphanLocalpart, password: "pw", displayname: AGENT_DISPLAY_NAME });
    await t.memory.store.markActive(leased.data.id, leased.data.provisioning_attempts, true, t.now());

    const res = await deactivateAgentPrincipalsForOwner(db, { ownerUserId: OWNER, reason: "offboarding" }, t.overrides);
    expect(res).toEqual({
      ok: true,
      data: { deactivatedPrincipals: 0, revokedGrants: 0, revokedCredentials: 0, closedAccounts: 1 },
    });
    expect(t.memory.rows().find((r) => r.id === leased.data!.id)?.state).toBe("deactivated");
    expect(t.hs.accounts.get(orphanUserId)).toMatchObject({ deactivated: true, erased: true, devices: [] });
  });

  it("closeMatrixAccountsForUser cascades owner account deletion to grants, principals, credentials, and agent Matrix accounts", async () => {
    const t = testBridge();
    const ownerPerson = await t.provision(OWNER);
    await t.provision(OTHER);
    const agent = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    const comp = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "computer" }, t.overrides);
    const otherAgent = await provisionAgentPrincipal(db, { ownerUserId: OTHER, runtime: "private-agent" }, t.overrides);
    if (!agent.ok || !comp.ok || !otherAgent.ok) throw new Error("setup failed");

    t.signIn(agent.data.userId, "AGENT_DEV");
    t.memory.seedAgentGrant({
      id: "77777777-7777-4777-8777-777777777771",
      principal_id: agent.data.principal.id,
      owner_user_id: OWNER,
      room_id: "!room:home-a.test",
      state: "active",
      revoke_reason: null,
      revoked_at: null,
    });
    t.memory.seedAgentGrant({
      id: "77777777-7777-4777-8777-777777777772",
      principal_id: comp.data.principal.id,
      owner_user_id: OWNER,
      room_id: "!room2:home-a.test",
      state: "pending",
      revoke_reason: null,
      revoked_at: null,
    });
    t.memory.seedAgentCredential({
      id: "88888888-8888-4888-8888-888888888881",
      principal_id: comp.data.principal.id,
      revoked_at: null,
    });

    const closed = await closeMatrixAccountsForUser(db, OWNER, t.overrides);
    expect(closed).toEqual({ ok: true, data: { closed: 3, alreadyClosed: 0 } });

    expect(t.memory.rows().find((r) => r.id === ownerPerson.id)?.state).toBe("deactivated");
    expect(t.memory.rows().find((r) => r.id === agent.data.account.id)?.state).toBe("deactivated");
    expect(t.memory.rows().find((r) => r.id === comp.data.account.id)?.state).toBe("deactivated");
    expect(t.hs.accounts.get(agent.data.userId)).toMatchObject({ deactivated: true, erased: true, devices: [] });
    expect(t.hs.accounts.get(comp.data.userId)).toMatchObject({ deactivated: true, erased: true, devices: [] });

    for (const p of t.memory.principals().filter((p) => p.owner_user_id === OWNER)) {
      expect(p.state).toBe("revoked");
      expect(p.revoked_reason).toBe("account-deleted");
    }
    for (const g of t.memory.grants().filter((g) => g.owner_user_id === OWNER)) {
      expect(g.state).toBe("revoked");
      expect(g.revoke_reason).toBe("account-deleted");
    }
    expect(t.memory.credentials()[0].revoked_at).not.toBeNull();

    // Other user's agent is untouched.
    expect(t.memory.principals().find((p) => p.id === otherAgent.data.principal.id)?.state).toBe("active");
    expect(t.memory.rows().find((r) => r.id === otherAgent.data.account.id)?.state).toBe("active");

    // Subsequent mintAgentLoginToken refuses.
    expect(
      await mintAgentLoginToken(db, { principalId: agent.data.principal.id }, t.overrides),
    ).toMatchObject({ ok: false, kind: "forbidden" });
  });
});

describe("dbAccountStore agent principal queries", () => {
  type Row = Record<string, unknown>;

  function makeStoreDb(tables: Record<string, Row[]>): Db {
    class Query {
      private op: "select" | "insert" | "update" = "select";
      private selectCols: string[] | null = null;
      private insertRows: Row[] = [];
      private patch: Row = {};
      private predicates: Array<(r: Row) => boolean> = [];
      private orderCol: string | null = null;
      private ascending = true;
      private mode: "many" | "single" | "maybeSingle" = "many";

      constructor(private readonly table: string) {}

      select(cols?: string) {
        if (cols && cols.trim() !== "*") {
          this.selectCols = cols.split(",").map((c) => c.trim()).filter(Boolean);
        }
        return this;
      }
      insert(rows: Row | Row[]) {
        this.op = "insert";
        this.insertRows = Array.isArray(rows) ? rows : [rows];
        return this;
      }
      update(patch: Row) {
        this.op = "update";
        this.patch = patch;
        return this;
      }
      eq(col: string, val: unknown) {
        this.predicates.push((r) => r[col] === val);
        return this;
      }
      in(col: string, vals: unknown[]) {
        const set = new Set(vals);
        this.predicates.push((r) => set.has(r[col]));
        return this;
      }
      is(col: string, val: null | boolean) {
        this.predicates.push((r) => r[col] === val);
        return this;
      }
      order(col: string, opts?: { ascending?: boolean }) {
        this.orderCol = col;
        this.ascending = opts?.ascending ?? true;
        return this;
      }
      single() {
        this.mode = "single";
        return this.exec();
      }
      maybeSingle() {
        this.mode = "maybeSingle";
        return this.exec();
      }
      then<T1 = unknown, T2 = never>(
        onfulfilled?: ((value: unknown) => T1 | PromiseLike<T1>) | null,
        onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
      ) {
        return this.exec().then(onfulfilled, onrejected);
      }
      private async exec() {
        const list = (tables[this.table] ??= []);
        const matches = (r: Row) => this.predicates.every((fn) => fn(r));
        let out: Row[] = [];
        if (this.op === "select") {
          out = list.filter(matches).map((r) => ({ ...r }));
          if (this.orderCol) {
            const col = this.orderCol;
            const dir = this.ascending ? 1 : -1;
            out.sort((a, b) => String(a[col] ?? "").localeCompare(String(b[col] ?? "")) * dir);
          }
        } else if (this.op === "insert") {
          for (const raw of this.insertRows) {
            if (
              this.table === "matrix_accounts" &&
              list.some((r) => r.server_name === raw.server_name && r.localpart === raw.localpart)
            ) {
              return { data: null, error: { code: "23505", message: "duplicate" } };
            }
            if (
              this.table === "agent_principals" &&
              list.some(
                (r) =>
                  r.matrix_account_id === raw.matrix_account_id ||
                  (raw.runtime === "private-agent" &&
                    raw.state === "active" &&
                    r.owner_user_id === raw.owner_user_id &&
                    r.runtime === "private-agent" &&
                    r.state === "active"),
              )
            ) {
              return { data: null, error: { code: "23505", message: "duplicate" } };
            }
            const row = {
              created_at: "2026-12-13T10:00:00.000Z",
              updated_at: "2026-12-13T10:00:00.000Z",
              provisioning_attempts: 0,
              provisioning_lease_until: null,
              revoked_at: null,
              revoked_reason: null,
              ...raw,
            };
            list.push(row);
            out.push({ ...row });
          }
        } else {
          for (const row of list) {
            if (matches(row)) {
              Object.assign(row, this.patch);
              out.push({ ...row });
            }
          }
        }
        if (this.selectCols) {
          const cols = this.selectCols;
          out = out.map((r) => {
            const projected: Row = {};
            for (const c of cols) projected[c] = r[c];
            return projected;
          });
        }
        if (this.mode === "single") return { data: out[0] ?? null, error: null };
        if (this.mode === "maybeSingle") return { data: out[0] ?? null, error: null };
        return { data: out, error: null };
      }
    }
    return { from: (table: string) => new Query(table) } as unknown as Db;
  }

  it("reads and writes agent_principals, matrix_accounts, grants, and credentials via dbAccountStore", async () => {
    const tables: Record<string, Row[]> = {
      matrix_accounts: [],
      agent_principals: [],
      agent_thread_grants: [
        {
          id: "g1",
          principal_id: "p1",
          owner_user_id: OWNER,
          room_id: "!r:home-a.test",
          state: "active",
          revoke_reason: null,
          revoked_at: null,
        },
      ],
      agent_delivery_credentials: [
        { id: "c1", principal_id: "p1", revoked_at: null },
      ],
    };
    const store = dbAccountStore(makeStoreDb(tables));
    const now = new Date("2026-12-13T12:00:00.000Z");

    const acct = await store.insertAgentProvisioning({
      id: "a1",
      ownerUserId: OWNER,
      serverName: "home-a.test",
      localpart: "aaaaaaaaaaaaaaaaaaaaa",
    });
    expect(acct.ok && acct.data !== "duplicate" && acct.data.kind).toBe("agent");
    expect(
      await store.insertAgentProvisioning({
        id: "a2",
        ownerUserId: OWNER,
        serverName: "home-a.test",
        localpart: "aaaaaaaaaaaaaaaaaaaaa",
      }),
    ).toEqual({ ok: true, data: "duplicate" });

    const principal = await store.insertAgentPrincipal({
      id: "p1",
      matrixAccountId: "a1",
      ownerUserId: OWNER,
      runtime: "private-agent",
    });
    expect(principal.ok && principal.data !== "duplicate" && principal.data.state).toBe("active");
    expect(
      await store.insertAgentPrincipal({
        id: "p2",
        matrixAccountId: "a1",
        ownerUserId: OWNER,
        runtime: "private-agent",
      }),
    ).toEqual({ ok: true, data: "duplicate" });

    expect((await store.findAgentPrincipalById("p1")).ok).toBe(true);
    expect((await store.findAgentPrincipalByAccountId("a1")).ok).toBe(true);
    const listed = await store.findAgentPrincipalsForOwner(OWNER, { runtime: "private-agent", state: "active" });
    expect(listed.ok && listed.data).toHaveLength(1);

    const revokedGrants = await store.revokeAgentGrants({ principalIds: ["p1"] }, "owner", now);
    expect(revokedGrants).toEqual({
      ok: true,
      data: [{ id: "g1", principal_id: "p1", owner_user_id: OWNER, room_id: "!r:home-a.test" }],
    });
    expect(await store.revokeAgentDeliveryCredentials(["p1"], now)).toEqual({ ok: true, data: 1 });
    const revokedP = await store.revokeAgentPrincipal("p1", "owner", now);
    expect(revokedP.ok && revokedP.data?.state).toBe("revoked");
    expect(await store.revokeAgentPrincipalsForOwner(OWNER, "offboarding", now)).toEqual({ ok: true, data: [] });

    // Partial unique index allows a new active private-agent once the previous one is revoked,
    // and rejects a second active private-agent for the same owner.
    const a2 = await store.insertAgentProvisioning({
      id: "a2",
      ownerUserId: OWNER,
      serverName: "home-a.test",
      localpart: "abbbbbbbbbbbbbbbbbbbb",
    });
    expect(a2.ok && a2.data !== "duplicate").toBe(true);
    const p2 = await store.insertAgentPrincipal({
      id: "p2",
      matrixAccountId: "a2",
      ownerUserId: OWNER,
      runtime: "private-agent",
    });
    expect(p2.ok && p2.data !== "duplicate" && p2.data.state).toBe("active");
    const a3 = await store.insertAgentProvisioning({
      id: "a3",
      ownerUserId: OWNER,
      serverName: "home-a.test",
      localpart: "acccccccccccccccccccc",
    });
    expect(a3.ok && a3.data !== "duplicate").toBe(true);
    expect(
      await store.insertAgentPrincipal({
        id: "p3",
        matrixAccountId: "a3",
        ownerUserId: OWNER,
        runtime: "private-agent",
      }),
    ).toEqual({ ok: true, data: "duplicate" });
  });
});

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
  searchChatContacts,
} from "../matrixIdentity.service";
import { dbAccountStore } from "../matrixIdentity.store";
import { memoryHandleStore, tablesDb, testBridge, userIdOf } from "./bridge";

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
  it("mints an EdDSA login token strictly for the agent's @a…:home account, never the owner's", async () => {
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
    expect(header).toEqual({ alg: "EdDSA", typ: "JWT" });
    expect(payload).toMatchObject({
      sub: provisioned.data.localpart,
      iss: t.config!.loginIssuer,
      aud: "home-a.test",
    });
    expect(payload.sub).not.toBe(ownerRow.localpart);
    const pub = crypto.createPublicKey(t.config!.loginSigningKey);
    expect(crypto.verify(null, signingInput, pub, signature)).toBe(true);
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
  it("keeps agent accounts out of getMatrixAccount, createMatrixSession, searchChatContacts, and device management", async () => {
    const t = testBridge();
    const ownerPerson = await t.provision(OWNER);
    await t.provision(OTHER);
    const agent = await provisionAgentPrincipal(db, { ownerUserId: OWNER, runtime: "private-agent" }, t.overrides);
    if (!agent.ok) throw new Error("setup failed");

    // 1. searchChatContacts never includes agent accounts (even when the store leaks
    //    an agent row from findActiveForOwners).
    const handles = memoryHandleStore([
      {
        id: "handle-owner",
        owner_user_id: OWNER,
        server_name: "home-a.test",
        handle: "owner",
        state: "active",
        created_at: t.now().toISOString(),
        updated_at: t.now().toISOString(),
        retired_at: null,
      },
    ]).store;
    const { db: directoryDb } = tablesDb({
      user_profiles: [
        { user_id: OWNER, email: "owner@firm.test", display_name: "Owner Person" },
        { user_id: OTHER, email: "other@firm.test", display_name: "Other Person" },
      ],
    });
    const contacts = await searchChatContacts(
      directoryDb,
      { userId: OTHER, emailConfirmed: true, body: { query: "own" } },
      { ...t.overrides, handles },
    );
    expect(contacts).toEqual({
      ok: true,
      data: { contacts: [{ handle: "owner", display_name: "Owner Person", user_id: userIdOf(ownerPerson) }] },
    });
    expect(JSON.stringify(contacts)).not.toContain(agent.data.localpart);

    const leakyContactsStore = {
      ...t.memory.store,
      async findActiveForOwners() {
        return { ok: true as const, data: [agent.data.account, ownerPerson] };
      },
    };
    const filteredContacts = await searchChatContacts(
      directoryDb,
      { userId: OTHER, emailConfirmed: true, body: { query: "own" } },
      { ...t.overrides, store: leakyContactsStore, handles },
    );
    expect(filteredContacts).toEqual({
      ok: true,
      data: { contacts: [{ handle: "owner", display_name: "Owner Person", user_id: userIdOf(ownerPerson) }] },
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
  });
});

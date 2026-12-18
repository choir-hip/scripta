// Server-local handles and directory: unique per home, reserved tombstones,
// local-only active-account lookup, exact email, and no organisation input.
import { describe, expect, it } from "vitest";
import type { Db } from "../../../lib/db";
import { getChatHandle, searchChatContacts, setChatHandle, type HandleOverrides } from "../matrixIdentity.handles";
import { memoryHandleStore, tablesDb, testBridge, userIdOf } from "./bridge";

const ME = "30000000-0000-4000-8000-000000000001";
const ALICE = "30000000-0000-4000-8000-000000000002";
const BOB = "30000000-0000-4000-8000-000000000003";
const DAVE = "30000000-0000-4000-8000-000000000004";
const db = {} as Db;

function client(handles = memoryHandleStore(), profiles: Array<Record<string, unknown>> = []) {
  const t = testBridge();
  const { db: profileDb } = tablesDb({ user_profiles: profiles });
  const overrides: HandleOverrides = { ...t.overrides, handles: handles.store };
  return { t, handles, profileDb, overrides };
}

describe("chat handle", () => {
  it("claims a lowercase handle, is idempotent, and returns null before one exists", async () => {
    const { overrides, t } = client();
    const me = await t.provision(ME);
    expect(await getChatHandle(db, { userId: ME }, overrides)).toEqual({
      ok: true,
      data: { handle: null, server_name: "home-a.test" },
    });
    const saved = await setChatHandle(db, { userId: ME, emailConfirmed: true, handle: "@Yusef" }, overrides);
    expect(saved).toEqual({ ok: true, data: { handle: "yusef", server_name: "home-a.test" } });
    expect(t.hs.accounts.get(userIdOf(me))?.displayname).toBe("yusef");
    expect(await getChatHandle(db, { userId: ME }, overrides)).toEqual(saved);
    expect(await setChatHandle(db, { userId: ME, emailConfirmed: true, handle: "yusef" }, overrides)).toEqual(saved);
  });

  it("rejects invalid, reserved, unconfirmed, and taken handles", async () => {
    const { overrides, t } = client();
    await t.provision(ME);
    await t.provision(ALICE);
    for (const handle of ["ab", "bad!", "a..", "-name", "x".repeat(33), "admin", "support", ".u", "u."]) {
      const res = await setChatHandle(db, { userId: ME, emailConfirmed: true, handle }, overrides);
      expect(res, handle).toMatchObject({ ok: false, kind: "validation", code: "invalid_chat_handle" });
    }
    expect(await setChatHandle(db, { userId: ME, emailConfirmed: false, handle: "me" }, overrides)).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "email_unconfirmed",
    });
    expect(await setChatHandle(db, { userId: ME, emailConfirmed: true, handle: "alice" }, overrides)).toMatchObject({ ok: true });
    expect(await setChatHandle(db, { userId: ALICE, emailConfirmed: true, handle: "alice" }, overrides)).toMatchObject({
      ok: false,
      kind: "conflict",
      code: "chat_handle_taken",
    });
  });

  it("renames to a new handle but keeps the old handle reserved as a tombstone", async () => {
    const handles = memoryHandleStore();
    const { overrides, t } = client(handles);
    const me = await t.provision(ME);
    await t.provision(ALICE);
    expect(await setChatHandle(db, { userId: ME, emailConfirmed: true, handle: "first" }, overrides)).toMatchObject({ ok: true });
    expect(await setChatHandle(db, { userId: ME, emailConfirmed: true, handle: "second" }, overrides)).toEqual({
      ok: true,
      data: { handle: "second", server_name: "home-a.test" },
    });
    expect(t.hs.accounts.get(userIdOf(me))?.displayname).toBe("second");
    expect(handles.rows().map((row) => [row.handle, row.state])).toEqual([
      ["first", "retired"],
      ["second", "active"],
    ]);
    expect(await setChatHandle(db, { userId: ALICE, emailConfirmed: true, handle: "first" }, overrides)).toMatchObject({
      ok: false,
      kind: "conflict",
      code: "chat_handle_taken",
    });
    expect(await getChatHandle(db, { userId: ME }, overrides)).toMatchObject({ ok: true, data: { handle: "second" } });
  });

  it("is inert when the bridge is off", async () => {
    const { overrides } = client();
    expect(await getChatHandle(db, { userId: ME }, { ...overrides, config: null })).toMatchObject({
      ok: false,
      code: "chat_identity_unavailable",
    });
    expect(await setChatHandle(db, { userId: ME, emailConfirmed: true, handle: "me" }, { ...overrides, config: null })).toMatchObject({
      ok: false,
      code: "chat_identity_unavailable",
    });
  });
});

describe("local chat directory", () => {
  async function world() {
    const handles = memoryHandleStore();
    const t = testBridge();
    const alice = await t.provision(ALICE);
    const bob = await t.provision(BOB);
    const dave = await t.provision(DAVE);
    await t.provision(ME);
    const { db: profileDb } = tablesDb({
      user_profiles: [
        { user_id: ME, email: "me@example.test", display_name: "Me Myself" },
        { user_id: ALICE, email: "alice@example.test", display_name: "Alice Archer" },
        { user_id: BOB, email: "bob@example.test", display_name: "Bob Baker" },
        { user_id: DAVE, email: "dave@example.test", display_name: "Alice Hidden" },
      ],
    });
    const overrides: HandleOverrides = { ...t.overrides, handles: handles.store };
    await setChatHandle(db, { userId: ALICE, emailConfirmed: true, handle: "alice" }, overrides);
    await setChatHandle(db, { userId: BOB, emailConfirmed: true, handle: "bob" }, overrides);
    const search = (query: string, extra: Record<string, unknown> = {}) =>
      searchChatContacts(profileDb, { userId: ME, emailConfirmed: true, body: { query, ...extra } }, overrides);
    return { t, handles, profileDb, overrides, alice, bob, dave, search };
  }

  it("searches handles and display names by prefix, sorted, excluding self and no-handle accounts", async () => {
    const { alice, bob, search } = await world();
    expect(await search("AL")).toEqual({
      ok: true,
      data: {
        contacts: [
          { handle: "alice", display_name: "Alice Archer", user_id: userIdOf(alice) },
        ],
      },
    });
    expect(await search("bob")).toEqual({
      ok: true,
      data: { contacts: [{ handle: "bob", display_name: "Bob Baker", user_id: userIdOf(bob) }] },
    });
    expect(await search("me")).toEqual({ ok: true, data: { contacts: [] } });
  });

  it("resolves an exact full email address even if the active account has no handle yet, but not prefixes", async () => {
    const { dave, alice, search } = await world();
    expect(await search("dave@example.test")).toEqual({
      ok: true,
      data: { contacts: [{ handle: null, display_name: "Alice Hidden", user_id: userIdOf(dave) }] },
    });
    expect(await search("alice@example.test")).toMatchObject({
      ok: true,
      data: { contacts: [{ handle: "alice", user_id: userIdOf(alice) }] },
    });
    expect(await search("alice@")).toEqual({ ok: true, data: { contacts: [] } });
    expect(await search("me@example.test")).toEqual({ ok: true, data: { contacts: [] } });
  });

  it("excludes inactive accounts and returns no inactive or no-chat matches", async () => {
    const { t, bob, search } = await world();
    expect(await search("bob@example.test")).toMatchObject({ ok: true, data: { contacts: [{ user_id: userIdOf(bob) }] } });
    t.memory.patch(bob.id, { state: "deactivated", deactivated_at: t.now().toISOString() });
    expect(await search("bob@example.test")).toEqual({ ok: true, data: { contacts: [] } });
    expect(await search("bob")).toEqual({ ok: true, data: { contacts: [] } });
  });

  it("validates the query/limit, requires a confirmed email, and is inert while off", async () => {
    const { overrides, profileDb } = await world();
    const call = (body: unknown, emailConfirmed = true, ov: HandleOverrides = overrides) =>
      searchChatContacts(profileDb, { userId: ME, emailConfirmed, body }, ov);
    for (const body of [null, [], {}, { query: "a" }, { query: "a".repeat(255) }, { query: 5 }, { query: "ab", limit: 0 }, { query: "ab", limit: 51 }, { query: "ab", limit: 1.5 }]) {
      expect(await call(body), JSON.stringify(body)).toMatchObject({ ok: false, kind: "validation" });
    }
    expect(await call({ query: "al" }, false)).toMatchObject({ ok: false, kind: "forbidden", code: "email_unconfirmed" });
    expect(await call({ query: "al" }, true, { ...overrides, config: null })).toMatchObject({ ok: false, code: "chat_identity_unavailable" });
  });
});

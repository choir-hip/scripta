import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Db } from "../../../lib/db";
import type { MatrixIdentityConfig } from "../../../lib/matrixIdentityConfig";
import { createMatrixSession, getMatrixAccount } from "../matrixIdentity.session";
import type { MatrixAccountRow } from "../matrixIdentity.shared";
import { fakeHomeserver, memoryAccountStore } from "./fakes";
import { memoryHandleStore, userIdOf } from "./bridge";

const db = {} as Db;
const OWNER = "11111111-1111-4111-8111-111111111111";
const { privateKey } = crypto.generateKeyPairSync("ed25519");
const config: MatrixIdentityConfig = {
  serverName: "home-a.test",
  homeserverUrl: "http://synapse.internal:8008",
  homeserverPublicUrl: "https://matrix.example.test",
  registrationSharedSecret: "r".repeat(40),
  adminAccessToken: "admin",
  loginSigningKey: privateKey,
  loginIssuer: "chat-identity/home-a",
  identityReset: "allowed",
  reauthEncryptionSecret: "e".repeat(40),
  requestTimeoutMs: 1_000,
  credentialChangeCooldownHours: 24,
};

function row(patch: Partial<MatrixAccountRow>): MatrixAccountRow {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    kind: "person",
    owner_user_id: OWNER,
    server_name: "home-a.test",
    localpart: "pabcdefghijklmnopqrst",
    state: "active",
    reauth_secret_ciphertext: null,
    reauth_secret_iv: null,
    reauth_secret_tag: null,
    provisioning_attempts: 1,
    provisioning_lease_until: null,
    created_at: "2026-12-11T10:00:00.000Z",
    updated_at: "2026-12-11T10:00:00.000Z",
    provisioned_at: "2026-12-11T10:00:00.000Z",
    identity_reset_times: [],
    identity_reset_session_ciphertext: null,
    identity_reset_session_iv: null,
    identity_reset_session_tag: null,
    identity_reset_session_close_after: null,
    conflict_detected_at: null,
    deactivation_requested_at: null,
    deactivated_at: null,
    ...patch,
  };
}

const run = (
  store: ReturnType<typeof memoryAccountStore>,
  hs = fakeHomeserver("home-a.test"),
  emailConfirmed = true,
  handles?: ReturnType<typeof memoryHandleStore>["store"],
) =>
  createMatrixSession(db, { userId: OWNER, emailConfirmed }, {
    config,
    store: store.store,
    homeserver: hs.homeserver,
    ...(handles ? { handles } : {}),
    provision: { waitMs: 0, log: () => undefined },
  });

describe("createMatrixSession", () => {
  it("is unavailable when the bridge is not configured", async () => {
    const result = await createMatrixSession(db, { userId: OWNER, emailConfirmed: true }, { config: null });
    expect(result).toEqual({ ok: false, kind: "not_found", detail: "Chat sign-in is not available on this server.", code: "chat_identity_unavailable" });
  });

  it("returns the session for the caller's own row", async () => {
    const result = await run(memoryAccountStore([row({})]));
    expect(result.ok && result.data).toMatchObject({ user_id: "@pabcdefghijklmnopqrst:home-a.test", expires_in: 60 });
  });

  it("syncs a pre-chosen handle as the display name only while first activating an account", async () => {
    const handles = memoryHandleStore([
      {
        id: "44444444-4444-4444-8444-444444444444",
        owner_user_id: OWNER,
        server_name: "home-a.test",
        handle: "alice",
        state: "active",
        created_at: "2026-12-11T10:00:00.000Z",
        updated_at: "2026-12-11T10:00:00.000Z",
        retired_at: null,
      },
    ]);
    const freshStore = memoryAccountStore();
    const freshHs = fakeHomeserver("home-a.test");
    const fresh = await run(freshStore, freshHs, true, handles.store);
    expect(fresh.ok).toBe(true);
    expect(freshHs.accounts.get(userIdOf(freshStore.rows()[0]!))?.displayname).toBe("alice");

    const activeHs = fakeHomeserver("home-a.test");
    activeHs.accounts.set("@pabcdefghijklmnopqrst:home-a.test", {
      password: "x",
      admin: false,
      displayname: "Alice Custom",
      creationTimeMs: 0,
      devices: ["DEV1"],
    });
    const existing = await run(memoryAccountStore([row({})]), activeHs, true, handles.store);
    expect(existing.ok).toBe(true);
    expect(activeHs.accounts.get("@pabcdefghijklmnopqrst:home-a.test")?.displayname).toBe("Alice Custom");
    expect(activeHs.count("setDisplayName")).toBe(0);
  });

  it("answers busy as a 409 the client can retry", async () => {
    const result = await run(memoryAccountStore([row({ state: "provisioning", provisioning_lease_until: "2999-01-01T00:00:00.000Z" })]));
    expect(result).toMatchObject({ ok: false, kind: "conflict", code: "chat_identity_busy" });
  });

  it("answers closed for a deactivated account", async () => {
    const result = await run(memoryAccountStore([row({ state: "deactivated" })]));
    expect(result).toMatchObject({ ok: false, kind: "forbidden", code: "chat_account_closed" });
  });

  it("answers blocked for a conflict", async () => {
    const result = await run(memoryAccountStore([row({ state: "conflict" })]));
    expect(result).toMatchObject({ ok: false, kind: "conflict", code: "chat_identity_blocked" });
  });

  it("turns a homeserver failure into an internal error naming only its kind", async () => {
    const hs = fakeHomeserver("home-a.test");
    hs.failNext("registerUser", { kind: "rejected", status: 403, errcode: "M_FORBIDDEN" });
    const result = await run(memoryAccountStore(), hs);
    expect(result.ok).toBe(false);
    if (result.ok || result.kind !== "error") throw new Error("expected an internal failure");
    expect((result.error as Error).message).toBe("homeserver call failed: kind=rejected status=403 errcode=M_FORBIDDEN");
  });

  it("turns a database failure into an internal error", async () => {
    const store = memoryAccountStore();
    store.failNext("findPerson");
    const result = await run(store);
    expect(result).toMatchObject({ ok: false, kind: "error" });
  });


  it("refuses to mint for a row that is not the caller's", async () => {
    const store = memoryAccountStore([row({})]);
    const original = store.store.findPerson;
    store.store.findPerson = async (...args) => {
      const found = await original(...args);
      return found.ok && found.data ? { ok: true, data: { ...found.data, owner_user_id: "someone-else" } } : found;
    };
    const result = await run(store);
    expect(result).toMatchObject({ ok: false, kind: "error" });
  });

  it("never mints for the reset sink, even if a lookup returned its row", async () => {
    const store = memoryAccountStore([row({})]);
    const original = store.store.findPerson;
    store.store.findPerson = async (...args) => {
      const found = await original(...args);
      return found.ok && found.data ? { ok: true, data: { ...found.data, kind: "reset_sink" } } : found;
    };
    const result = await run(store);
    expect(result).toMatchObject({ ok: false, kind: "error" });
    expect(JSON.stringify(result)).not.toContain("login_token");
  });

  it("refuses an unconfirmed email", async () => {
    const result = await run(memoryAccountStore(), undefined, false);
    expect(result).toMatchObject({ ok: false, kind: "forbidden", code: "email_unconfirmed" });
  });
});

describe("getMatrixAccount", () => {
  const view = (rows: MatrixAccountRow[]) =>
    getMatrixAccount(db, { userId: OWNER }, { config, store: memoryAccountStore(rows).store });

  it.each([
    [[], "none", null],
    [[row({ state: "provisioning" })], "provisioning", null],
    [[row({ state: "active" })], "active", "@pabcdefghijklmnopqrst:home-a.test"],
    [[row({ state: "conflict" })], "unavailable", null],
    [[row({ state: "deactivated" })], "unavailable", null],
  ] as const)("maps %j to %s", async (rows, state, userId) => {
    const result = await view([...rows]);
    expect(result.ok && result.data).toEqual({
      enabled: true,
      server_name: "home-a.test",
      homeserver_base_url: "https://matrix.example.test",
      user_id: userId,
      state,
    });
  });

  it("passes a database failure on", async () => {
    const store = memoryAccountStore();
    store.failNext("findPerson");
    expect(await getMatrixAccount(db, { userId: OWNER }, { config, store: store.store })).toMatchObject({ ok: false, kind: "error" });
  });
});

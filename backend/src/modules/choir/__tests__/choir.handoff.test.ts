import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import {
  completeChoirHandoff,
  sealChoirCredential,
  startChoirHandoff,
  type ChoirHandoffSettings,
} from "../choir.service";

const handoffMaterial = "mission22-handoff-envelope-material-0123456789";
const settings: ChoirHandoffSettings = {
  choirHost: "https://choir.example",
  clientId: "scripta",
  redirectUri: "https://scripta.example/auth/choir/callback",
};

function digest(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function callbackRow(overrides: Record<string, unknown> = {}) {
  const verifier = "v".repeat(64);
  const sealed = sealChoirCredential(verifier);
  return {
    row: {
      intent: "link",
      scripta_user_id: "scripta-u1",
      scripta_email: "me@example.com",
      choir_host: settings.choirHost,
      client_id: settings.clientId,
      redirect_uri: settings.redirectUri,
      code_verifier_ciphertext: sealed.choir_credential_ciphertext,
      code_verifier_iv: sealed.choir_credential_iv,
      code_verifier_tag: sealed.choir_credential_tag,
      next_path: "/assistant",
      ...overrides,
    },
    verifier,
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("startChoirHandoff", () => {
  it("stores a hashed state and sealed verifier and returns the Choir authorize URL", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", handoffMaterial);
    const fake = scriptedDb([{ table: "choir_handoff_states", op: "insert", data: { id: "state-row" } }]);
    const before = Date.now();
    const result = await startChoirHandoff(
      fake.db,
      { scriptaUserId: "scripta-u1", scriptaEmail: "Me@Example.com", nextPath: "/projects?x=1" },
      { ...settings, now: () => new Date(before) },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.kind === "error" ? "chunk error" : result.detail);
    const url = new URL(result.data.url);
    expect(url.origin + url.pathname).toBe("https://choir.example/auth/client/authorize");
    expect(url.searchParams.get("client_id")).toBe("scripta");
    expect(url.searchParams.get("redirect_uri")).toBe(settings.redirectUri);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const state = url.searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThanOrEqual(32);
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const call = fake.calls[0]!;
    const payload = call.payload as Record<string, unknown>;
    expect(payload.scripta_user_id).toBe("scripta-u1");
    expect(payload.scripta_email).toBe("me@example.com");
    expect(payload.state_hash).toBe(digest(state));
    expect(payload.choir_host).toBe(settings.choirHost);
    expect(payload.client_id).toBe(settings.clientId);
    expect(payload.redirect_uri).toBe(settings.redirectUri);
    expect(payload.next_path).toBe("/projects?x=1");
    expect(payload.intent).toBe("link");
    expect(payload.code_verifier_ciphertext).toBeTruthy();
    expect(payload.code_verifier_ciphertext).not.toContain("v".repeat(64));
    fake.done();
  });

  it("refuses missing configuration, unverified Scripta email, and unsafe return paths", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", handoffMaterial);
    expect(
      await startChoirHandoff({} as never, { scriptaUserId: "u", scriptaEmail: "a@b.com" }, null),
    ).toMatchObject({ ok: false, kind: "unavailable" });
    expect(
      await startChoirHandoff({} as never, { scriptaUserId: "u", scriptaEmail: "" }, settings),
    ).toMatchObject({ ok: false, kind: "forbidden" });
    expect(
      await startChoirHandoff(
        {} as never,
        { scriptaUserId: "u", scriptaEmail: "a@b.com", nextPath: "//evil.example" },
        settings,
      ),
    ).toMatchObject({ ok: false, kind: "validation" });
  });
});

describe("completeChoirHandoff", () => {
  it("consumes state, redeems with PKCE, and inserts a verified-email link", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", handoffMaterial);
    const { row, verifier } = callbackRow();
    const fake = scriptedDb([
      { table: "choir_handoff_states", op: "update", data: row },
      { table: "choir_identity_links", op: "insert", data: { id: "link-1", scripta_user_id: "scripta-u1", choir_user_id: "choir-u1", state: "linked" } },
    ]);
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
      expect(body).toMatchObject({
        client_id: "scripta",
        redirect_uri: settings.redirectUri,
        code: "choir-code",
        code_verifier: verifier,
      });
      return new Response(
        JSON.stringify({
          authenticated: true,
          choir_user_id: "choir-u1",
          email: "ME@example.com",
          email_verified: true,
          auth_method: "passkey",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    const result = await completeChoirHandoff(
      fake.db,
      { state: "state-1", code: "choir-code" },
      { ...settings, fetch: fetchMock as unknown as typeof fetch },
    );
    expect(result).toEqual({
      ok: true,
      data: {
        linked: true,
        intent: "link",
        choir_user_id: "choir-u1",
        choir_email: "me@example.com",
        scripta_user_id: "scripta-u1",
        next_path: "/assistant",
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://choir.example/auth/client/redeem",
      expect.objectContaining({ method: "POST" }),
    );
    const insert = fake.calls[1]!.payload as Record<string, unknown>;
    expect(insert).toMatchObject({
      scripta_user_id: "scripta-u1",
      choir_host: settings.choirHost,
      choir_user_id: "choir-u1",
      state: "linked",
      proof: "verified_email",
    });
    expect(insert.choir_credential_ciphertext).toBeUndefined();
    fake.done();
  });

  it("refuses an email mismatch before inserting a link", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", handoffMaterial);
    const { row } = callbackRow();
    const fake = scriptedDb([{ table: "choir_handoff_states", op: "update", data: row }]);
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ authenticated: true, choir_user_id: "choir-u1", email: "other@example.com", email_verified: true }),
        { status: 200 },
      ),
    );
    const result = await completeChoirHandoff(
      fake.db,
      { state: "state-1", code: "choir-code" },
      { ...settings, fetch: fetchMock as unknown as typeof fetch },
    );
    expect(result).toMatchObject({ ok: false, kind: "forbidden", code: "choir_email_mismatch" });
    fake.done();
  });

  it("refuses expired/unknown state without calling Choir or linking", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", handoffMaterial);
    const fake = scriptedDb([{ table: "choir_handoff_states", op: "update", data: null }]);
    const fetchMock = vi.fn();
    const result = await completeChoirHandoff(
      fake.db,
      { state: "missing-state", code: "code" },
      { ...settings, fetch: fetchMock as unknown as typeof fetch },
    );
    expect(result).toMatchObject({ ok: false, kind: "validation", code: "choir_state_invalid" });
    expect(fetchMock).not.toHaveBeenCalled();
    fake.done();
  });

  it("converts a logged-out Choir email to a linked Scripta account and returns sign_in intent", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", handoffMaterial);
    const { row, verifier } = callbackRow({
      intent: "sign_in",
      scripta_user_id: null,
      scripta_email: null,
    });
    const fake = scriptedDb([
      { table: "choir_handoff_states", op: "update", data: row },
      { table: "choir_identity_links", op: "insert", data: { id: "link-2", scripta_user_id: "scripta-u2", choir_user_id: "choir-u2", state: "linked" } },
    ]);
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
      expect(body.code_verifier).toBe(verifier);
      return new Response(
        JSON.stringify({ authenticated: true, choir_user_id: "choir-u2", email: "new@example.com", email_verified: true }),
        { status: 200 },
      );
    });
    const findAccount = vi.fn(async () => ({
      ok: true as const,
      data: { userId: "scripta-u2", email: "new@example.com", mfaOnLogin: false },
    }));
    const result = await completeChoirHandoff(
      fake.db,
      { state: "state-1", code: "code-2" },
      { ...settings, fetch: fetchMock as unknown as typeof fetch },
      { findScriptaAccount: findAccount as never },
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        linked: true,
        intent: "sign_in",
        choir_user_id: "choir-u2",
        choir_email: "new@example.com",
        scripta_user_id: "scripta-u2",
        next_path: "/assistant",
      },
    });
    expect(findAccount).toHaveBeenCalledWith(fake.db, "new@example.com");
    const insert = fake.calls[1]!.payload as Record<string, unknown>;
    expect(insert.scripta_user_id).toBe("scripta-u2");
    fake.done();
  });

  it("refuses conversion for an MFA-enrolled Scripta account or a missing account before linking", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", handoffMaterial);
    const { row } = callbackRow({ intent: "sign_in", scripta_user_id: null, scripta_email: null });
    const okFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ authenticated: true, choir_user_id: "choir-u2", email: "new@example.com", email_verified: true }),
        { status: 200 },
      ),
    );
    const mfa = scriptedDb([{ table: "choir_handoff_states", op: "update", data: row }]);
    expect(
      await completeChoirHandoff(
        mfa.db,
        { state: "state-1", code: "c" },
        { ...settings, fetch: okFetch as unknown as typeof fetch },
        {
          findScriptaAccount: (async () => ({
            ok: true as const,
            data: { userId: "scripta-u2", email: "new@example.com", mfaOnLogin: true },
          })) as never,
        },
      ),
    ).toMatchObject({ ok: false, kind: "conflict", code: "choir_mfa_required" });
    mfa.done();

    const missing = scriptedDb([{ table: "choir_handoff_states", op: "update", data: row }]);
    expect(
      await completeChoirHandoff(
        missing.db,
        { state: "state-1", code: "c" },
        { ...settings, fetch: okFetch as unknown as typeof fetch },
        {
          findScriptaAccount: (async () => ({
            ok: false as const,
            kind: "forbidden" as const,
            detail: "No Scripta account matches this Choir account.",
            code: "choir_no_scripta_account",
          })) as never,
        },
      ),
    ).toMatchObject({ ok: false, kind: "forbidden", code: "choir_no_scripta_account" });
    missing.done();
  });

  it("maps a duplicate link to conflict and a failed redeem to forbidden", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", handoffMaterial);
    const { row } = callbackRow();
    const dup = scriptedDb([
      { table: "choir_handoff_states", op: "update", data: row },
      { table: "choir_identity_links", op: "insert", error: { code: "23505", message: "duplicate" } },
    ]);
    const okFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ authenticated: true, choir_user_id: "choir-u1", email: "me@example.com", email_verified: true }),
        { status: 200 },
      ),
    );
    expect(
      await completeChoirHandoff(
        dup.db,
        { state: "state-1", code: "c" },
        { ...settings, fetch: okFetch as unknown as typeof fetch },
      ),
    ).toMatchObject({ ok: false, kind: "conflict", code: "choir_link_conflict" });
    dup.done();

    const denied = scriptedDb([{ table: "choir_handoff_states", op: "update", data: row }]);
    const deniedFetch = vi.fn(async () => new Response(JSON.stringify({ error: "no" }), { status: 400 }));
    expect(
      await completeChoirHandoff(
        denied.db,
        { state: "state-1", code: "c" },
        { ...settings, fetch: deniedFetch as unknown as typeof fetch },
      ),
    ).toMatchObject({ ok: false, kind: "forbidden", code: "choir_redeem_failed" });
    denied.done();
  });
});

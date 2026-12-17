import { describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import {
  findScriptaAccountForChoirEmail,
  issueConvertedChoirSession,
} from "../auth.service";

const confirmedUser = {
  id: "user-1",
  email: "me@example.com",
  email_confirmed_at: "2026-01-01T00:00:00Z",
};
const session = { access_token: "a", refresh_token: "r" };

describe("findScriptaAccountForChoirEmail", () => {
  it("looks up the Scripta profile by verified email case-insensitively", async () => {
    const fake = scriptedDb([
      { table: "user_profiles", data: { user_id: "user-1", email: "Me@Example.com", mfa_on_login: false } },
    ]);
    const result = await findScriptaAccountForChoirEmail(fake.db, "ME@example.com");
    expect(result).toEqual({ ok: true, data: { userId: "user-1", email: "Me@Example.com", mfaOnLogin: false } });
    expect(fake.calls[0]!.filters).toContainEqual(["ilike", "email", "me@example.com"]);
    fake.done();
  });

  it("returns forbidden when no profile matches and maps words MFA", async () => {
    const missing = scriptedDb([{ table: "user_profiles", data: null }]);
    expect(await findScriptaAccountForChoirEmail(missing.db, "none@example.com")).toMatchObject({
      ok: false,
      kind: "forbidden",
      code: "choir_no_scripta_account",
    });
    missing.done();
    const mfa = scriptedDb([{ table: "user_profiles", data: { user_id: "u", email: "a@b.com", mfa_on_login: true } }]);
    expect(await findScriptaAccountForChoirEmail(mfa.db, "a@b.com")).toMatchObject({
      ok: true,
      data: { mfaOnLogin: true },
    });
    mfa.done();
  });
});

describe("issueConvertedChoirSession", () => {
  function fakes(overrides: { user?: unknown; link?: unknown; verify?: unknown } = {}) {
    const client = { verifyOtp: vi.fn(async () => overrides.verify ?? ({ data: { user: confirmedUser, session }, error: null })) };
    const admin = {
      admin: {
        getUserById: vi.fn(async () => overrides.user ?? ({ data: { user: confirmedUser }, error: null })),
        generateLink: vi.fn(async () => overrides.link ?? ({ data: { properties: { hashed_token: "hash-1" } }, error: null })),
      },
    };
    return { client, admin };
  }

  it("mints a session through GoTrue magic-link verification on the cookie client", async () => {
    const { client, admin } = fakes();
    const result = await issueConvertedChoirSession(client as never, admin as never, {
      userId: "user-1",
      verifiedEmail: "ME@example.com",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.id).toBe("user-1");
    expect(result.session).toBe(session);
    expect(admin.admin.generateLink).toHaveBeenCalledWith({ type: "magiclink", email: "me@example.com" });
    expect(client.verifyOtp).toHaveBeenCalledWith({ type: "magiclink", token_hash: "hash-1" });
  });

  it("refuses unconfirmed users, email mismatches, and token/session failures", async () => {
    const unconfirmed = fakes({ user: { data: { user: { ...confirmedUser, email_confirmed_at: null } }, error: null } });
    expect(
      await issueConvertedChoirSession(unconfirmed.client as never, unconfirmed.admin as never, {
        userId: "user-1",
        verifiedEmail: "me@example.com",
      }),
    ).toEqual({ ok: false, error: "account_unavailable" });
    expect(unconfirmed.admin.admin.generateLink).not.toHaveBeenCalled();

    const mismatch = fakes({ user: { data: { user: { ...confirmedUser, email: "other@example.com" } }, error: null } });
    expect(
      await issueConvertedChoirSession(mismatch.client as never, mismatch.admin as never, {
        userId: "user-1",
        verifiedEmail: "me@example.com",
      }),
    ).toEqual({ ok: false, error: "account_unavailable" });
    expect(mismatch.admin.admin.generateLink).not.toHaveBeenCalled();

    const noToken = fakes({ link: { data: { properties: {} }, error: null } });
    expect(
      await issueConvertedChoirSession(noToken.client as never, noToken.admin as never, {
        userId: "user-1",
        verifiedEmail: "me@example.com",
      }),
    ).toEqual({ ok: false, error: "session_mint_failed" });

    const badVerify = fakes({ verify: { data: { user: null, session: null }, error: new Error("bad") } });
    expect(
      await issueConvertedChoirSession(badVerify.client as never, badVerify.admin as never, {
        userId: "user-1",
        verifiedEmail: "me@example.com",
      }),
    ).toEqual({ ok: false, error: "session_mint_failed" });
  });
});

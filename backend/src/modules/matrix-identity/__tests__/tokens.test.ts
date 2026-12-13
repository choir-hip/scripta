import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { LOGIN_TOKEN_TTL_SECONDS, mintAgentJwtToken, mintLoginToken } from "../matrixIdentity.tokens";

const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const LOCALPART = "pabcdefghijklmnopqrst";
const AGENT_LOCALPART = "aabcdefghijklmnopqrst";
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

function mint(now = 1_800_000_000) {
  return mintLoginToken({ localpart: LOCALPART, serverName: "home-a.test", issuer: "chat-identity/home-a", signingKey: privateKey, now });
}

describe("mintLoginToken", () => {
  it("signs an ES256 compact JWS whose signature verifies with the public key", () => {
    const { token } = mint();
    const [header, payload, signature] = token.split(".");
    expect(decode(header)).toEqual({ alg: "ES256", typ: "JWT" });
    const raw = Buffer.from(signature, "base64url");
    expect(raw).toHaveLength(64); // r||s, not DER
    expect(
      crypto.verify("sha256", Buffer.from(`${header}.${payload}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, raw),
    ).toBe(true);
    // A changed claim no longer verifies.
    const forged = Buffer.from(JSON.stringify({ ...decode(payload), sub: "admin" })).toString("base64url");
    expect(
      crypto.verify("sha256", Buffer.from(`${header}.${forged}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, raw),
    ).toBe(false);
  });

  it("carries sub, iss, aud, iat, a 60 s exp and a random jti, and nothing else", () => {
    const { token, claims } = mint(1_800_000_000);
    const payload = decode(token.split(".")[1]);
    expect(payload).toEqual(claims);
    expect(Object.keys(payload).sort()).toEqual(["aud", "exp", "iat", "iss", "jti", "sub"]);
    expect(payload).toMatchObject({ sub: LOCALPART, iss: "chat-identity/home-a", aud: "home-a.test", iat: 1_800_000_000 });
    expect(payload.exp - payload.iat).toBe(60);
    expect(LOGIN_TOKEN_TTL_SECONDS).toBe(60);
    expect(payload.jti).toMatch(/^[0-9a-f]{32}$/);
  });

  it("always sets exp, from the clock when no time is given", () => {
    const before = Math.floor(Date.now() / 1000);
    const { claims } = mintLoginToken({ localpart: LOCALPART, serverName: "home-a.test", issuer: "i", signingKey: privateKey });
    expect(claims.iat).toBeGreaterThanOrEqual(before);
    expect(claims.exp).toBe(claims.iat + 60);
  });

  it("gives every token its own jti", () => {
    const jtis = new Set(Array.from({ length: 50 }, () => mint().claims.jti));
    expect(jtis.size).toBe(50);
  });

  it.each(["admin", "@pabcdefghijklmnopqrst:home-a.test", "pABCDEFGHIJKLMNOPQRST", "pabc", "aabcdefghijklmnopqrst", ""])(
    "refuses to mint for %j, which is not a person localpart",
    (localpart) => {
      expect(() => mintLoginToken({ localpart, serverName: "home-a.test", issuer: "i", signingKey: privateKey })).toThrow(
        /person localparts/,
      );
    },
  );

  it("refuses to mint without an audience or an issuer", () => {
    expect(() => mintLoginToken({ localpart: LOCALPART, serverName: "", issuer: "i", signingKey: privateKey })).toThrow();
    expect(() => mintLoginToken({ localpart: LOCALPART, serverName: "home-a.test", issuer: "", signingKey: privateKey })).toThrow();
  });
});

describe("mintAgentJwtToken", () => {
  it("signs an ES256 compact JWS strictly for an agent localpart", () => {
    const { token, claims } = mintAgentJwtToken({
      localpart: AGENT_LOCALPART,
      serverName: "home-a.test",
      issuer: "chat-identity/home-a",
      signingKey: privateKey,
      now: 1_800_000_000,
    });
    const [header, payload, signature] = token.split(".");
    expect(decode(header)).toEqual({ alg: "ES256", typ: "JWT" });
    expect(decode(payload)).toEqual(claims);
    expect(claims).toMatchObject({
      sub: AGENT_LOCALPART,
      iss: "chat-identity/home-a",
      aud: "home-a.test",
      iat: 1_800_000_000,
      exp: 1_800_000_060,
    });
    expect(
      crypto.verify(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
  });

  it.each(["admin", "@aabcdefghijklmnopqrst:home-a.test", "aABCDEFGHIJKLMNOPQRST", "aabc", "pabcdefghijklmnopqrst", ""])(
    "refuses to mint for %j, which is not an agent localpart",
    (localpart) => {
      expect(() =>
        mintAgentJwtToken({ localpart, serverName: "home-a.test", issuer: "i", signingKey: privateKey }),
      ).toThrow(/agent localparts/);
    },
  );
});

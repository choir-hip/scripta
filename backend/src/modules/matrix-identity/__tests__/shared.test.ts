import { describe, expect, it } from "vitest";
import { BRAND } from "../../../lib/brand";
import {
  isAgentLocalpart,
  isPersonLocalpart,
  matrixUserId,
  newAgentLocalpart,
  newPersonLocalpart,
  newReauthPassword,
} from "../matrixIdentity.shared";

describe("person localparts", () => {
  it("are p and 20 characters of lower-case base32", () => {
    for (let i = 0; i < 500; i += 1) {
      const localpart = newPersonLocalpart();
      expect(localpart).toMatch(/^p[a-z2-7]{20}$/);
      expect(isPersonLocalpart(localpart)).toBe(true);
    }
  });

  it("use the whole base32 alphabet and nothing else", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 400; i += 1) for (const char of newPersonLocalpart().slice(1)) seen.add(char);
    expect([...seen].sort().join("")).toBe("234567abcdefghijklmnopqrstuvwxyz");
  });

  it("are not repeated", () => {
    const drawn = new Set(Array.from({ length: 2_000 }, () => newPersonLocalpart()));
    expect(drawn.size).toBe(2_000);
  });

  it("never carry the product name, even when the random draw spells it", () => {
    // A draw that spells "acme" first, then one that does not.
    const spelled = "acmeaaaaaaaaaaaaaaaa";
    const plain = "bbbbbbbbbbbbbbbbbbbb";
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const sequence = [...spelled, ...plain].map((c) => alphabet.indexOf(c));
    const localpart = newPersonLocalpart(() => sequence.shift()!, "Acme");
    expect(localpart).toBe(`p${plain}`);
    const squashed = BRAND.name.toLowerCase().replace(/[^a-z0-9]/g, "");
    for (let i = 0; i < 200; i += 1) expect(newPersonLocalpart()).not.toContain(squashed);
  });

  it("are recognised strictly", () => {
    for (const value of ["", "p", "padmin", "@pabcdefghijklmnopqrst:home", "pabcdefghijklmnopqrst1", "Pabcdefghijklmnopqrst", "aabcdefghijklmnopqrst", 7, null]) {
      expect(isPersonLocalpart(value)).toBe(false);
    }
  });

  it("form a user id with the server name", () => {
    expect(matrixUserId("pabcdefghijklmnopqrst", "home-a.test")).toBe("@pabcdefghijklmnopqrst:home-a.test");
  });
});

describe("agent localparts", () => {
  it("are a and 20 characters of lower-case base32, disjoint from person localparts", () => {
    for (let i = 0; i < 500; i += 1) {
      const localpart = newAgentLocalpart();
      expect(localpart).toMatch(/^a[a-z2-7]{20}$/);
      expect(isAgentLocalpart(localpart)).toBe(true);
      expect(isPersonLocalpart(localpart)).toBe(false);
    }
    expect(isAgentLocalpart(newPersonLocalpart())).toBe(false);
  });

  it("never carry the product name, even when the random draw spells it", () => {
    const spelled = "acmeaaaaaaaaaaaaaaaa";
    const plain = "bbbbbbbbbbbbbbbbbbbb";
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const sequence = [...spelled, ...plain].map((c) => alphabet.indexOf(c));
    const localpart = newAgentLocalpart(() => sequence.shift()!, "Acme");
    expect(localpart).toBe(`a${plain}`);
    const squashed = BRAND.name.toLowerCase().replace(/[^a-z0-9]/g, "");
    for (let i = 0; i < 200; i += 1) expect(newAgentLocalpart()).not.toContain(squashed);
  });

  it("are recognised strictly", () => {
    for (const value of ["", "a", "aadmin", "@aabcdefghijklmnopqrst:home", "aabcdefghijklmnopqrst1", "Aabcdefghijklmnopqrst", "pabcdefghijklmnopqrst", 7, null]) {
      expect(isAgentLocalpart(value)).toBe(false);
    }
  });
});

describe("re-authentication passwords", () => {
  it("are 256 random bits, base64url", () => {
    const a = newReauthPassword();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newReauthPassword()).not.toBe(a);
  });
});

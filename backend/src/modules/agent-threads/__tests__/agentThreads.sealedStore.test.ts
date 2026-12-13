import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BRAND } from "../../../lib/brand";
import {
  MIN_AGENT_SEAL_SECRET_BYTES,
  agentGatewayEnabled,
  readAgentSealSecret,
  sealAgentState,
  unsealAgentState,
} from "../agentThreads.service";

const PRINCIPAL_A = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL_B = "22222222-2222-4222-8222-222222222222";
const VALID_SECRET = "a".repeat(32); // 32 ASCII bytes
const OTHER_SECRET = "b".repeat(32);

describe("agentThreads.sealedStore", () => {
  it("fails closed when AGENT_DEVICE_SEAL_SECRET is missing or shorter than 32 bytes", () => {
    expect(MIN_AGENT_SEAL_SECRET_BYTES).toBe(32);
    expect(readAgentSealSecret({})).toBeNull();
    expect(readAgentSealSecret({ AGENT_DEVICE_SEAL_SECRET: "   " })).toBeNull();
    expect(readAgentSealSecret({ AGENT_DEVICE_SEAL_SECRET: "x".repeat(31) })).toBeNull();
    expect(readAgentSealSecret({ AGENT_DEVICE_SEAL_SECRET: VALID_SECRET })).toBe(VALID_SECRET);

    expect(
      sealAgentState({
        principalId: PRINCIPAL_A,
        plaintext: "secret-bytes",
        env: {},
      }),
    ).toEqual({ ok: false, reason: "unconfigured" });

    expect(
      sealAgentState({
        principalId: PRINCIPAL_A,
        plaintext: "secret-bytes",
        secret: "short-secret",
      }),
    ).toEqual({ ok: false, reason: "invalid-secret" });

    expect(
      unsealAgentState({
        principalId: PRINCIPAL_A,
        sealed: { v: 1, iv: "a", tag: "b", ciphertext: "c" },
        env: {},
      }),
    ).toEqual({ ok: false, reason: "unconfigured" });

    expect(
      unsealAgentState({
        principalId: PRINCIPAL_A,
        sealed: { v: 1, iv: "a", tag: "b", ciphertext: "c" },
        secret: "short",
      }),
    ).toEqual({ ok: false, reason: "invalid-secret" });
  });

  it("gates agentGatewayEnabled behind both agentThreadsEnabled and a valid seal secret", () => {
    expect(agentGatewayEnabled({})).toBe(false);
    expect(
      agentGatewayEnabled({
        CHAT_AGENTS_ENABLED: "true",
        MATRIX_IDENTITY_ENABLED: "true",
      }),
    ).toBe(false);
    expect(
      agentGatewayEnabled({
        CHAT_AGENTS_ENABLED: "true",
        MATRIX_IDENTITY_ENABLED: "true",
        AGENT_DEVICE_SEAL_SECRET: "too-short",
      }),
    ).toBe(false);
    expect(
      agentGatewayEnabled({
        CHAT_AGENTS_ENABLED: "false",
        MATRIX_IDENTITY_ENABLED: "true",
        AGENT_DEVICE_SEAL_SECRET: VALID_SECRET,
      }),
    ).toBe(false);
    expect(
      agentGatewayEnabled({
        CHAT_AGENTS_ENABLED: "true",
        MATRIX_IDENTITY_ENABLED: "true",
        AGENT_DEVICE_SEAL_SECRET: VALID_SECRET,
      }),
    ).toBe(true);
  });

  it("round-trips UTF-8 and binary payloads with fresh IVs per seal", () => {
    const payload = Buffer.from([0, 1, 2, 255, 254, 42]);
    const sealed1 = sealAgentState({
      principalId: PRINCIPAL_A,
      plaintext: payload,
      secret: VALID_SECRET,
    });
    const sealed2 = sealAgentState({
      principalId: PRINCIPAL_A,
      plaintext: payload,
      secret: VALID_SECRET,
    });

    expect(sealed1.ok).toBe(true);
    expect(sealed2.ok).toBe(true);
    if (!sealed1.ok || !sealed2.ok) return;

    expect(sealed1.sealed.iv).not.toBe(sealed2.sealed.iv);
    expect(sealed1.sealed.ciphertext).not.toBe(sealed2.sealed.ciphertext);

    const unsealed = unsealAgentState({
      principalId: PRINCIPAL_A,
      sealed: sealed1.sealed,
      secret: VALID_SECRET,
    });
    expect(unsealed).toEqual({ ok: true, plaintext: payload });
  });

  it("normalizes UUID casing in HKDF info and AAD across seal and unseal", () => {
    const mixedCasePrincipal = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE";
    const sealed = sealAgentState({
      principalId: mixedCasePrincipal,
      plaintext: "case-normalized",
      secret: VALID_SECRET,
    });
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) return;

    const unsealed = unsealAgentState({
      principalId: mixedCasePrincipal.toLowerCase(),
      sealed: sealed.sealed,
      secret: VALID_SECRET,
    });
    expect(unsealed).toEqual({ ok: true, plaintext: Buffer.from("case-normalized", "utf8") });
  });

  it("rejects wrong principalId AAD, wrong secret, tampered ciphertext, tampered tag, and malformed payloads", () => {
    const sealedRes = sealAgentState({
      principalId: PRINCIPAL_A,
      plaintext: "device-key-material",
      secret: VALID_SECRET,
    });
    expect(sealedRes.ok).toBe(true);
    if (!sealedRes.ok) return;
    const sealed = sealedRes.sealed;

    // Cross-principal replay fails AAD + HKDF check.
    expect(
      unsealAgentState({
        principalId: PRINCIPAL_B,
        sealed,
        secret: VALID_SECRET,
      }),
    ).toEqual({ ok: false, reason: "decryption-failed" });

    // Wrong secret fails.
    expect(
      unsealAgentState({
        principalId: PRINCIPAL_A,
        sealed,
        secret: OTHER_SECRET,
      }),
    ).toEqual({ ok: false, reason: "decryption-failed" });

    // Tampered ciphertext fails tag verification.
    const ctBuf = Buffer.from(sealed.ciphertext, "base64");
    ctBuf[0] ^= 0xff;
    expect(
      unsealAgentState({
        principalId: PRINCIPAL_A,
        sealed: { ...sealed, ciphertext: ctBuf.toString("base64") },
        secret: VALID_SECRET,
      }),
    ).toEqual({ ok: false, reason: "decryption-failed" });

    // Tampered tag fails.
    const tagBuf = Buffer.from(sealed.tag, "base64");
    tagBuf[0] ^= 0x01;
    expect(
      unsealAgentState({
        principalId: PRINCIPAL_A,
        sealed: { ...sealed, tag: tagBuf.toString("base64") },
        secret: VALID_SECRET,
      }),
    ).toEqual({ ok: false, reason: "decryption-failed" });

    // Truncated tag rejected before decipher.
    expect(
      unsealAgentState({
        principalId: PRINCIPAL_A,
        sealed: { ...sealed, tag: tagBuf.subarray(0, 8).toString("base64") },
        secret: VALID_SECRET,
      }),
    ).toEqual({ ok: false, reason: "invalid-payload" });

    // Malformed payloads & invalid principal IDs rejected.
    expect(
      unsealAgentState({
        principalId: "not-a-uuid",
        sealed,
        secret: VALID_SECRET,
      }),
    ).toEqual({ ok: false, reason: "invalid-principal" });

    expect(
      unsealAgentState({
        principalId: PRINCIPAL_A,
        sealed: { ...sealed, v: 2 },
        secret: VALID_SECRET,
      }),
    ).toEqual({ ok: false, reason: "invalid-payload" });
  });

  it("contains zero product names in sealedStore source code", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../agentThreads.sealedStore.ts"),
      "utf8",
    ).toLowerCase();
    const forbidden = [BRAND.name, BRAND.slug, "mike", "scripta"].map((s) => s.toLowerCase());
    for (const word of forbidden) {
      expect(source).not.toContain(word);
    }
  });
});

import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  carriesProductName,
  matrixIdentityConfiguration,
  matrixIdentityStartupWarning,
} from "../matrixIdentityConfig";
import { BRAND } from "../brand";
import { validateRuntimeConfiguration } from "../runtimeConfig";

const ED25519 = crypto.generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const P256 = crypto
  .generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();

const complete = {
  MATRIX_IDENTITY_ENABLED: "true",
  MATRIX_SERVER_NAME: "home-a.test",
  MATRIX_HOMESERVER_URL: "http://synapse:8008/",
  MATRIX_HOMESERVER_PUBLIC_URL: "https://matrix.example.test",
  MATRIX_REGISTRATION_SHARED_SECRET: "r".repeat(40),
  MATRIX_ADMIN_ACCESS_TOKEN: "syt_admin",
  MATRIX_LOGIN_JWT_PRIVATE_KEY: ED25519,
  MATRIX_LOGIN_JWT_ISSUER: "chat-identity/home-a",
  MATRIX_REAUTH_ENCRYPTION_SECRET: "e".repeat(40),
} as NodeJS.ProcessEnv;

describe("matrixIdentityConfiguration", () => {
  it("is disabled unless switched on, whatever else is set", () => {
    expect(matrixIdentityConfiguration({})).toEqual({ status: "disabled" });
    expect(matrixIdentityConfiguration({ ...complete, MATRIX_IDENTITY_ENABLED: "yes" })).toEqual({ status: "disabled" });
  });

  it("reads a complete configuration", () => {
    const result = matrixIdentityConfiguration(complete);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.config).toMatchObject({
      serverName: "home-a.test",
      homeserverUrl: "http://synapse:8008",
      homeserverPublicUrl: "https://matrix.example.test",
      loginIssuer: "chat-identity/home-a",
      identityReset: "allowed",
      reauthEncryptionSecret: "e".repeat(40),
      requestTimeoutMs: 10_000,
      credentialChangeCooldownHours: 24,
    });
    expect(result.config.loginSigningKey.asymmetricKeyType).toBe("ed25519");
  });

  it("accepts a PEM written on one line with \\n escapes", () => {
    const oneLine = ED25519.replace(/\n/g, "\\n");
    expect(matrixIdentityConfiguration({ ...complete, MATRIX_LOGIN_JWT_PRIVATE_KEY: oneLine }).status).toBe("ready");
  });

  it("names every missing setting", () => {
    const result = matrixIdentityConfiguration({ MATRIX_IDENTITY_ENABLED: "true" });
    expect(result.status).toBe("invalid");
    const errors = result.status === "invalid" ? result.errors.join("\n") : "";
    for (const name of [
      "MATRIX_SERVER_NAME",
      "MATRIX_HOMESERVER_URL",
      "MATRIX_HOMESERVER_PUBLIC_URL",
      "MATRIX_REGISTRATION_SHARED_SECRET",
      "MATRIX_ADMIN_ACCESS_TOKEN",
      "MATRIX_LOGIN_JWT_PRIVATE_KEY",
      "MATRIX_LOGIN_JWT_ISSUER",
      "MATRIX_REAUTH_ENCRYPTION_SECRET",
    ]) {
      expect(errors).toContain(name);
    }
  });

  it.each([
    ["a server name that is not a host", { MATRIX_SERVER_NAME: "home a" }, "MATRIX_SERVER_NAME"],
    ["a non-http homeserver URL", { MATRIX_HOMESERVER_URL: "ftp://synapse" }, "MATRIX_HOMESERVER_URL"],
    ["a relative URL", { MATRIX_HOMESERVER_URL: "synapse:8008" }, "MATRIX_HOMESERVER_URL"],
    ["a URL with credentials", { MATRIX_HOMESERVER_PUBLIC_URL: "https://u:p@matrix.example.test" }, "MATRIX_HOMESERVER_PUBLIC_URL"],
    ["a short shared secret", { MATRIX_REGISTRATION_SHARED_SECRET: "short" }, "MATRIX_REGISTRATION_SHARED_SECRET"],
    ["a non-Ed25519 key (P-256)", { MATRIX_LOGIN_JWT_PRIVATE_KEY: P256 }, "MATRIX_LOGIN_JWT_PRIVATE_KEY"],
    ["text that is not a key", { MATRIX_LOGIN_JWT_PRIVATE_KEY: "not a key" }, "MATRIX_LOGIN_JWT_PRIVATE_KEY"],
    ["an issuer with spaces", { MATRIX_LOGIN_JWT_ISSUER: "my issuer" }, "MATRIX_LOGIN_JWT_ISSUER"],
    ["an issuer carrying the product name", { MATRIX_LOGIN_JWT_ISSUER: `${BRAND.name}-chat` }, "product name"],
    ["an unknown reset mode", { MATRIX_IDENTITY_RESET: "sometimes" }, "MATRIX_IDENTITY_RESET"],
    ["a short encryption secret", { MATRIX_REAUTH_ENCRYPTION_SECRET: "short" }, "MATRIX_REAUTH_ENCRYPTION_SECRET"],
  ])("refuses %s", (_name, patch, message) => {
    const result = matrixIdentityConfiguration({ ...complete, ...patch });
    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" ? result.errors.join("\n") : "").toContain(message);
  });

  it("needs no encryption secret in no-reset mode, and keeps none", () => {
    const result = matrixIdentityConfiguration({
      ...complete,
      MATRIX_IDENTITY_RESET: "off",
      MATRIX_REAUTH_ENCRYPTION_SECRET: "",
    });
    expect(result.status === "ready" && result.config).toMatchObject({ identityReset: "off", reauthEncryptionSecret: null });
    const withSecret = matrixIdentityConfiguration({ ...complete, MATRIX_IDENTITY_RESET: "off" });
    expect(withSecret.status === "ready" && withSecret.config.reauthEncryptionSecret).toBeNull();
  });

  it("requires https for the browser-facing URL in production, not for the internal one", () => {
    const production = { ...complete, NODE_ENV: "production", MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL: "true" };
    expect(matrixIdentityConfiguration(production).status).toBe("ready");
    const result = matrixIdentityConfiguration({ ...production, MATRIX_HOMESERVER_PUBLIC_URL: "http://matrix.example.test" });
    expect(result.status === "invalid" && result.errors).toEqual(["MATRIX_HOMESERVER_PUBLIC_URL must use https in production"]);
  });

  it("in production refuses a plain-http internal URL unless it is loopback or explicitly allowed", () => {
    const production = { ...complete, NODE_ENV: "production" };
    const insecure = matrixIdentityConfiguration(production);
    expect(insecure.status === "invalid" && insecure.errors).toEqual([
      "MATRIX_HOMESERVER_URL must use https in production unless it is a loopback address or MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL=true",
    ]);
    expect(matrixIdentityConfiguration({ ...production, MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL: "true" }).status).toBe("ready");
    expect(matrixIdentityConfiguration({ ...production, MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL: "yes" }).status).toBe("invalid");
    for (const url of ["http://127.0.0.1:8008", "http://127.8.9.10:8008", "http://localhost:8008", "http://[::1]:8008"]) {
      expect(matrixIdentityConfiguration({ ...production, MATRIX_HOMESERVER_URL: url }).status, url).toBe("ready");
    }
    for (const url of ["http://10.0.0.5:8008", "http://127.0.0.1.example.test", "http://localhost.example.test"]) {
      expect(matrixIdentityConfiguration({ ...production, MATRIX_HOMESERVER_URL: url }).status, url).toBe("invalid");
    }
    expect(matrixIdentityConfiguration({ ...production, MATRIX_HOMESERVER_URL: "https://synapse.internal" }).status).toBe("ready");
    // Outside production plain http is accepted (the local harness).
    expect(matrixIdentityConfiguration(complete).status).toBe("ready");
  });

  it("warns once at startup, without values, only when the bridge is on and reset is allowed", () => {
    expect(matrixIdentityStartupWarning({})).toBeNull();
    expect(matrixIdentityStartupWarning({ ...complete, MATRIX_IDENTITY_RESET: "off" })).toBeNull();
    const warning = matrixIdentityStartupWarning(complete);
    expect(warning).toMatch(/no email sender for reset notices is configured/);
    expect(warning).not.toMatch(/deleting an account/);
    for (const secret of Object.values(complete)) {
      if (secret && secret.length > 8) expect(warning).not.toContain(secret);
    }
  });

  it("clamps the request deadline", () => {
    const at = (value: string) => {
      const result = matrixIdentityConfiguration({ ...complete, MATRIX_HOMESERVER_TIMEOUT_MS: value });
      return result.status === "ready" ? result.config.requestTimeoutMs : null;
    };
    expect(at("5")).toBe(1_000);
    expect(at("999999")).toBe(60_000);
    expect(at("2500")).toBe(2_500);
    expect(at("soon")).toBe(10_000);
  });

  it("reads the credential-change cooling-off period, 24 hours by default, clamped to 1-720", () => {
    const at = (value: string | undefined) => {
      const result = matrixIdentityConfiguration({ ...complete, MATRIX_CREDENTIAL_CHANGE_COOLDOWN_HOURS: value });
      return result.status === "ready" ? result.config.credentialChangeCooldownHours : null;
    };
    expect(at(undefined)).toBe(24);
    expect(at("soon")).toBe(24);
    expect(at("0")).toBe(1);
    expect(at("48")).toBe(48);
    expect(at("100000")).toBe(720);
  });

  it("stops startup when switched on but incomplete, and only then", () => {
    const base = {
      AUTH_URL: "http://auth.test",
      AUTH_SERVICE_KEY: "service-role-key",
      DATABASE_URL: "postgres://db.test/x",
    } as NodeJS.ProcessEnv;
    expect(() => validateRuntimeConfiguration(base)).not.toThrow();
    expect(() => validateRuntimeConfiguration({ ...base, ...complete })).not.toThrow();
    expect(() => validateRuntimeConfiguration({ ...base, MATRIX_IDENTITY_ENABLED: "true" })).toThrow(
      /MATRIX_SERVER_NAME is required/,
    );
  });
});

describe("carriesProductName", () => {
  it("matches the name in any case or punctuation, and ignores names under three letters", () => {
    expect(carriesProductName("x-ACME_law", "Acme Law")).toBe(true);
    expect(carriesProductName("chat-identity", "Acme")).toBe(false);
    expect(carriesProductName("pabc", "ab")).toBe(false);
  });
});

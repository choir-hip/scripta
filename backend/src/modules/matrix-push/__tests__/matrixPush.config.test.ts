import { describe, expect, it } from "vitest";
import {
  MIN_SHARED_SECRET_BYTES,
  matrixPushEnabled,
  readApnsConfig,
  readFcmConfig,
  readMatrixPushConfig,
  readMatrixPushSharedSecret,
  resolveMatrixPushGatewayUrl,
  verifyMatrixPushSecret,
} from "../matrixPush.service";

describe("matrixPush.config", () => {
  it("is off by default unless MATRIX_PUSH_ENABLED=true", () => {
    expect(matrixPushEnabled({})).toBe(false);
    expect(matrixPushEnabled({ MATRIX_PUSH_ENABLED: "false" })).toBe(false);
    expect(matrixPushEnabled({ MATRIX_PUSH_ENABLED: "1" })).toBe(false);
    expect(matrixPushEnabled({ MATRIX_PUSH_ENABLED: "true" })).toBe(true);
    expect(matrixPushEnabled({ MATRIX_PUSH_ENABLED: " TRUE " })).toBe(true);
  });

  it("enforces >= 32-byte shared secret and constant-time comparison", () => {
    expect(MIN_SHARED_SECRET_BYTES).toBe(32);
    expect(readMatrixPushSharedSecret({})).toEqual({ secret: null, valid: false });
    expect(
      readMatrixPushSharedSecret({ MATRIX_PUSH_SHARED_SECRET: "p".repeat(31) }),
    ).toEqual({ secret: null, valid: false });

    const validSecret = "p".repeat(32);
    expect(
      readMatrixPushSharedSecret({ MATRIX_PUSH_SHARED_SECRET: validSecret }),
    ).toEqual({ secret: validSecret, valid: true });

    expect(verifyMatrixPushSecret(validSecret, validSecret)).toBe(true);
    expect(verifyMatrixPushSecret("q".repeat(32), validSecret)).toBe(false);
    expect(verifyMatrixPushSecret("p".repeat(31), validSecret)).toBe(false);
    expect(verifyMatrixPushSecret("p".repeat(33), validSecret)).toBe(false);
    expect(verifyMatrixPushSecret("", validSecret)).toBe(false);
    expect(verifyMatrixPushSecret(null, validSecret)).toBe(false);
  });

  it("resolves and validates MATRIX_PUSH_GATEWAY_URL with /_matrix/push/v1/notify", () => {
    expect(resolveMatrixPushGatewayUrl({})).toBeNull();
    expect(
      resolveMatrixPushGatewayUrl({
        MATRIX_PUSH_GATEWAY_URL: "https://push.example.test",
      }),
    ).toBe("https://push.example.test/_matrix/push/v1/notify");
    expect(
      resolveMatrixPushGatewayUrl({
        MATRIX_PUSH_GATEWAY_URL: "https://push.example.test/_matrix/push/v1/notify/",
      }),
    ).toBe("https://push.example.test/_matrix/push/v1/notify");
    expect(
      resolveMatrixPushGatewayUrl({
        API_PUBLIC_URL: "https://api.example.test",
      }),
    ).toBe("https://api.example.test/_matrix/push/v1/notify");

    // Reject invalid schemes, credentials, queries, and non-HTTPS in production.
    expect(
      resolveMatrixPushGatewayUrl({ MATRIX_PUSH_GATEWAY_URL: "ftp://push.example.test" }),
    ).toBeNull();
    expect(
      resolveMatrixPushGatewayUrl({
        MATRIX_PUSH_GATEWAY_URL: "https://user:pass@push.example.test",
      }),
    ).toBeNull();
    expect(
      resolveMatrixPushGatewayUrl({
        MATRIX_PUSH_GATEWAY_URL: "https://push.example.test?a=1",
      }),
    ).toBeNull();
    expect(
      resolveMatrixPushGatewayUrl({
        NODE_ENV: "production",
        MATRIX_PUSH_GATEWAY_URL: "http://push.example.test",
      }),
    ).toBeNull();
    expect(
      resolveMatrixPushGatewayUrl({
        NODE_ENV: "production",
        MATRIX_PUSH_GATEWAY_URL: "http://127.0.0.1:4000",
      }),
    ).toBe("http://127.0.0.1:4000/_matrix/push/v1/notify");
  });

  it("reads optional APNs and FCM configs only when complete and fails closed otherwise", () => {
    expect(readApnsConfig({})).toBeNull();
    expect(
      readApnsConfig({
        MATRIX_PUSH_APNS_KEY_ID: "KEY1234567",
        MATRIX_PUSH_APNS_TEAM_ID: "TEAM123456",
      }),
    ).toBeNull();
    expect(
      readApnsConfig({
        MATRIX_PUSH_APNS_KEY_ID: "KEY1234567",
        MATRIX_PUSH_APNS_TEAM_ID: "TEAM123456",
        MATRIX_PUSH_APNS_PRIVATE_KEY: "test-apns-key-placeholder",
        MATRIX_PUSH_APNS_TOPIC: "org.example.push.test",
        MATRIX_PUSH_APNS_ENVIRONMENT: "sandbox",
      }),
    ).toEqual({
      keyId: "KEY1234567",
      teamId: "TEAM123456",
      privateKeyPem: "test-apns-key-placeholder",
      topic: "org.example.push.test",
      environment: "sandbox",
    });

    expect(readFcmConfig({})).toBeNull();
    expect(
      readFcmConfig({
        MATRIX_PUSH_FCM_PROJECT_ID: "test-project-id",
        MATRIX_PUSH_FCM_CLIENT_EMAIL: "push@example.test",
        MATRIX_PUSH_FCM_PRIVATE_KEY: "test-fcm-key-placeholder",
      }),
    ).toEqual({
      projectId: "test-project-id",
      clientEmail: "push@example.test",
      privateKeyPem: "test-fcm-key-placeholder",
    });

    const full = readMatrixPushConfig({
      MATRIX_PUSH_ENABLED: "true",
      MATRIX_PUSH_SHARED_SECRET: "p".repeat(32),
      MATRIX_PUSH_GATEWAY_URL: "https://push.example.test",
    });
    expect(full).toEqual({
      enabled: true,
      sharedSecret: "p".repeat(32),
      sharedSecretValid: true,
      gatewayUrl: "https://push.example.test/_matrix/push/v1/notify",
      apns: null,
      fcm: null,
    });
  });
});

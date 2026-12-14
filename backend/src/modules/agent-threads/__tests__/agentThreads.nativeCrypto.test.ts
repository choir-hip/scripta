import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAgentMatrixClient,
  createNativeAgentCryptoPort,
  deriveAgentPrincipalStorePassphrase,
  readNativeCryptoConfig,
} from "../agentThreads.service";

const REPO_ROOT = path.resolve(__dirname, "../../../../..");
const PRINCIPAL_ID = "22222222-2222-4222-8222-222222222222";
const AGENT_ID = "@aaaaaaaaaaaaaaaaaaaa2:home.test";
const VALID_SECRET = "s".repeat(32);

const VALID_ENV: NodeJS.ProcessEnv = {
  CHAT_AGENTS_ENABLED: "true",
  MATRIX_IDENTITY_ENABLED: "true",
  AGENT_DEVICE_SEAL_SECRET: VALID_SECRET,
};

function resolveBuiltHostBinary(): string | null {
  if (process.env.HYBRID_CRYPTO_HOST_BIN && existsSync(process.env.HYBRID_CRYPTO_HOST_BIN)) {
    return process.env.HYBRID_CRYPTO_HOST_BIN;
  }
  const libSh = path.join(REPO_ROOT, "packages/matrix-crypto/lib.sh");
  const res = spawnSync("bash", ["-c", '. "$1" >/dev/null && printf %s "$build_root"', "_", libSh], {
    encoding: "utf8",
  });
  const root = res.stdout.trim();
  if (!root) return null;
  for (const profile of ["debug", "release"]) {
    const candidate = path.join(root, profile, "hybrid-crypto-host");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("agentThreads.nativeCrypto", () => {
  it("fails closed when gateway is disabled, principal is invalid, or native config is missing", async () => {
    const client = createAgentMatrixClient({
      homeserverUrl: "https://hs.test",
      agentUserId: AGENT_ID,
      fetch: async () => new Response("{}", { status: 200 }),
    });

    const disabled = await createNativeAgentCryptoPort({
      principalId: PRINCIPAL_ID,
      client,
      env: {},
    });
    expect(disabled).toEqual({ ok: false, reason: "gateway-disabled" });

    const badPrincipal = await createNativeAgentCryptoPort({
      principalId: "not-a-uuid",
      client,
      env: VALID_ENV,
    });
    expect(badPrincipal).toEqual({ ok: false, reason: "invalid-principal" });

    const unconfigured = await createNativeAgentCryptoPort({
      principalId: PRINCIPAL_ID,
      client,
      env: VALID_ENV,
    });
    expect(unconfigured).toEqual({ ok: false, reason: "native-not-configured" });
    expect(readNativeCryptoConfig(VALID_ENV)).toBeNull();
  });

  it("derives deterministic per-principal passphrases bound to principalId", () => {
    const p1 = deriveAgentPrincipalStorePassphrase(PRINCIPAL_ID, VALID_ENV);
    const p1Again = deriveAgentPrincipalStorePassphrase(PRINCIPAL_ID.toUpperCase(), VALID_ENV);
    const p2 = deriveAgentPrincipalStorePassphrase(
      "33333333-3333-4333-8333-333333333333",
      VALID_ENV,
    );
    expect(p1).toBeTruthy();
    expect(p1).toBe(p1Again);
    expect(p1).not.toBe(p2);
    expect(deriveAgentPrincipalStorePassphrase(PRINCIPAL_ID, {})).toBeNull();
  });

  it("constructs a working NativeCrypto AgentCryptoPort when built native host and dist exist", async () => {
    const hostBinaryPath = resolveBuiltHostBinary();
    const modulePath = path.join(REPO_ROOT, "packages/chat-crypto/dist/native/index.js");
    if (!hostBinaryPath || !existsSync(modulePath)) {
      return;
    }

    const storeRoot = mkdtempSync(path.join(tmpdir(), "agent-native-adapter-"));
    tempDirs.push(storeRoot);

    const client = createAgentMatrixClient({
      homeserverUrl: "https://hs.test",
      agentUserId: AGENT_ID,
      fetch: async () => new Response("{}", { status: 200 }),
    });

    const created = await createNativeAgentCryptoPort({
      principalId: PRINCIPAL_ID,
      client,
      env: VALID_ENV,
      config: { storeRoot, hostBinaryPath, modulePath },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const opened = await created.port.open({
      userId: AGENT_ID,
      deviceId: "AGENT1",
      storeName: created.storeName,
      passphrase: created.passphrase,
      mode: "full",
    });
    expect(opened.ok).toBe(true);

    // Agent recipient refusal rule must reject any @a... user before any claim/share.
    const refused = await created.port.prepareRoom("!room:hs.test", [AGENT_ID]);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe("recipient-refused");
    }

    await created.port.close();
  });
});

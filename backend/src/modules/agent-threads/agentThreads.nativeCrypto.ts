// Optional production native SQLite crypto factory adapter for agent principals
// (Mission 21 S6 Package N1).
//
// Adapts `packages/chat-crypto` (`./native` subpath) to `AgentCryptoPort` for
// `agentThreads.gateway.ts` / `agentThreads.jobs.ts`, deriving per-principal
// SQLite store passphrases from `AGENT_DEVICE_SEAL_SECRET` and enforcing the
// agent-user recipient refusal rule (`^a[a-z2-7]{20}$`).

import crypto from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AgentCryptoPort,
  AgentCryptoResult,
} from "./agentThreads.gateway";
import type { AgentMatrixClient } from "./agentThreads.matrixClient";
import { agentGatewayEnabled, readAgentSealSecret } from "./agentThreads.sealedStore";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_REFUSE_LOCALPART_PATTERN = "^a[a-z2-7]{20}$";
const STORE_HKDF_SALT = Buffer.from("agent-device-native-store-salt-v1", "utf8");
const STORE_HKDF_INFO_PREFIX = "agent-device-native-store-v1";

export interface NativeAgentCryptoConfig {
  readonly storeRoot: string;
  readonly hostBinaryPath: string;
  readonly modulePath: string;
}

export type CreateNativeAgentCryptoPortResult =
  | {
      readonly ok: true;
      readonly port: AgentCryptoPort;
      readonly storeName: string;
      readonly passphrase: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "gateway-disabled"
        | "native-not-configured"
        | "native-unavailable"
        | "invalid-principal";
    };

interface NativeCryptoModule {
  NativeCrypto: new (options: {
    transport: {
      send(
        request: {
          readonly kind: string;
          readonly id: string | null;
          readonly body: string;
          readonly eventType?: string;
          readonly txnId?: string;
        },
        options?: { readonly signal?: AbortSignal },
      ): Promise<
        | { readonly ok: true; readonly body: string }
        | { readonly ok: false; readonly retryable: boolean; readonly message: string }
      >;
    };
    storeRoot: string;
    hostBinaryPath: string;
    refuseUsers?: (userId: string) => boolean;
  }) => AgentCryptoPort & {
    open(params: Record<string, unknown>): Promise<AgentCryptoResult<unknown>>;
    discardRoomKey(roomId: string): Promise<AgentCryptoResult<null>>;
  };
}

/**
 * Resolves native crypto configuration from environment variables or explicit overrides.
 * Returns `null` (fail closed) unless `storeRoot` and `hostBinaryPath` are configured.
 */
export function readNativeCryptoConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<NativeAgentCryptoConfig> = {},
): NativeAgentCryptoConfig | null {
  const storeRoot = (overrides.storeRoot ?? env.AGENT_NATIVE_CRYPTO_STORE_ROOT ?? "").trim();
  const hostBinaryPath = (
    overrides.hostBinaryPath ??
    env.AGENT_NATIVE_CRYPTO_HOST_BIN ??
    env.HYBRID_CRYPTO_HOST_BIN ??
    ""
  ).trim();
  if (!storeRoot || !hostBinaryPath) {
    return null;
  }
  const modulePath =
    overrides.modulePath ??
    env.AGENT_NATIVE_CRYPTO_MODULE?.trim() ??
    path.resolve(__dirname, "../../../../packages/chat-crypto/dist/native/index.js");
  return { storeRoot, hostBinaryPath, modulePath };
}

/**
 * Derives a high-entropy per-principal store passphrase from `AGENT_DEVICE_SEAL_SECRET`.
 * Fails closed when `principalId` is not a UUID or the seal secret is missing/short.
 */
export function deriveAgentPrincipalStorePassphrase(
  principalId: string,
  env: NodeJS.ProcessEnv = process.env,
  explicitSecret?: string,
): string | null {
  if (!UUID_PATTERN.test(principalId)) {
    return null;
  }
  const secret = explicitSecret?.trim() || readAgentSealSecret(env);
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    return null;
  }
  const derived = crypto.hkdfSync(
    "sha256",
    Buffer.from(secret, "utf8"),
    STORE_HKDF_SALT,
    Buffer.from(`${STORE_HKDF_INFO_PREFIX}\0${principalId.toLowerCase()}`, "utf8"),
    32,
  );
  return Buffer.from(derived).toString("base64url");
}

/**
 * Creates a native SQLite-backed `AgentCryptoPort` for one agent principal,
 * enforcing `agentGatewayEnabled()`, per-principal store naming, HKDF-derived
 * passphrase sealing, and the agent recipient refusal rule.
 */
export async function createNativeAgentCryptoPort(input: {
  readonly principalId: string;
  readonly client: AgentMatrixClient;
  readonly env?: NodeJS.ProcessEnv;
  readonly config?: Partial<NativeAgentCryptoConfig>;
  readonly refuseLocalpartPattern?: string;
}): Promise<CreateNativeAgentCryptoPortResult> {
  const env = input.env ?? process.env;
  if (!agentGatewayEnabled(env)) {
    return { ok: false, reason: "gateway-disabled" };
  }
  if (!UUID_PATTERN.test(input.principalId)) {
    return { ok: false, reason: "invalid-principal" };
  }
  const passphrase = deriveAgentPrincipalStorePassphrase(input.principalId, env);
  if (!passphrase) {
    return { ok: false, reason: "gateway-disabled" };
  }

  const cfg = readNativeCryptoConfig(env, input.config);
  if (!cfg) {
    return { ok: false, reason: "native-not-configured" };
  }
  if (!existsSync(cfg.hostBinaryPath) || !existsSync(cfg.modulePath)) {
    return { ok: false, reason: "native-unavailable" };
  }

  // Runtime dynamic import keeps CommonJS backend compilation decoupled from
  // `packages/chat-crypto` (matching agentThreads.realBinding.test.ts).
  const mod = (await import(pathToFileURL(cfg.modulePath).href)) as NativeCryptoModule;
  if (!mod || typeof mod.NativeCrypto !== "function") {
    return { ok: false, reason: "native-unavailable" };
  }

  const transport = input.client.createCryptoTransport();
  const refuseLocalpartPattern =
    input.refuseLocalpartPattern ?? AGENT_REFUSE_LOCALPART_PATTERN;
  const localpartRegex = new RegExp(refuseLocalpartPattern);
  const driver = new mod.NativeCrypto({
    transport: {
      send: (req, options) => transport.send(req, options),
    },
    storeRoot: cfg.storeRoot,
    hostBinaryPath: cfg.hostBinaryPath,
    refuseUsers: (userId: string) => {
      const colon = userId.indexOf(":");
      const localpart = colon > 1 ? userId.slice(1, colon) : "";
      return localpartRegex.test(localpart);
    },
  });

  const port: AgentCryptoPort = {
    open(params) {
      return driver.open({
        ...params,
        refuseUsers: { localpartPattern: refuseLocalpartPattern },
      }) as ReturnType<AgentCryptoPort["open"]>;
    },
    close: () => driver.close(),
    receiveSync: (sync) => driver.receiveSync(sync),
    flushRequests: () => driver.flushRequests(),
    setRoomEncryption: (roomId, content) => driver.setRoomEncryption(roomId, content),
    roomSupport: (roomId) => driver.roomSupport(roomId),
    prepareRoom: (roomId, members) => driver.prepareRoom(roomId, members),
    encryptRoomEvent: (arg) => driver.encryptRoomEvent(arg),
    identityState: (userId) => driver.identityState(userId),
    acknowledgeIdentityChange: (userId) => driver.acknowledgeIdentityChange(userId),
    crossSigningStatus: () => driver.crossSigningStatus(),
    bootstrapCrossSigning: () => driver.bootstrapCrossSigning(),
    async discardRoomKey(roomId: string) {
      const res = await driver.discardRoomKey(roomId);
      if (!res.ok) return res;
      return { ok: true, value: true };
    },
  };

  return {
    ok: true,
    port,
    storeName: `agent-${input.principalId.toLowerCase()}`,
    passphrase,
  };
}

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "@playwright/test";
import { requiredEnv, rootDir } from "./helpers";

const requireFromHere = createRequire(__filename);

export interface CapturedInboundSession {
    readonly roomId: string;
    readonly senderKey: string;
    readonly sessionId: string;
}

export interface CapturedOlmMachine {
    readonly identityKeys: {
        readonly curve25519: { toBase64(): string };
        readonly ed25519: { toBase64(): string };
    };
    roomKeyCounts(): Promise<{ total: number; backedUp: number }>;
    exportRoomKeys(predicate: (session: {
        readonly roomId: { toString(): string };
        readonly senderKey: { toBase64(): string };
        readonly sessionId: string;
    }) => boolean): Promise<string>;
}

export interface AgentCryptoPortLike {
    open(params: {
        userId: string;
        deviceId: string;
        storeName: string | null;
        passphrase: string | null;
        mode?: "full" | "decrypt-only" | null;
    }): Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string } }>;
    close(): Promise<{ ok: boolean }>;
    receiveSync(sync: unknown): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
    flushRequests(): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
    setRoomEncryption(roomId: string, content: { algorithm: string }): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
    roomSupport(roomId: string): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
    prepareRoom(roomId: string, members: readonly string[]): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
    encryptRoomEvent(input: {
        roomId: string;
        members: readonly string[];
        type: string;
        content: Readonly<Record<string, unknown>>;
    }): Promise<
        | { ok: true; value: { type: "m.room.encrypted"; content: Record<string, unknown> } }
        | { ok: false; error: { code: string; message: string } }
    >;
    decryptRoomEvent(input: {
        roomId: string;
        event: Record<string, unknown>;
    }): Promise<
        | {
              ok: true;
              value:
                  | { kind: "decrypted"; sender: string; type: string; content: Record<string, unknown>; trust: string }
                  | { kind: "undecryptable"; eventId: string; reason: string; withheldCode: string | null }
                  | { kind: "replay" };
          }
        | { ok: false; error: { code: string; message: string } }
    >;
    identityState(userId: string): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
    acknowledgeIdentityChange(userId: string): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
    crossSigningStatus(): Promise<{ ok: boolean; value?: { status: string }; error?: { code: string } }>;
    bootstrapCrossSigning(): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
    discardRoomKey?(roomId: string): Promise<{ ok: boolean; value?: boolean; error?: { code: string } }>;
}

export interface AgentMatrixClientLike {
    readonly userId: string;
    readonly deviceId: string | null;
    login(input: { loginToken: string; deviceId?: string | null }): Promise<{ ok: boolean; value?: { userId: string; deviceId: string } }>;
    sendEncryptedEmbed(input: {
        roomId: string;
        txnId: string;
        content: Readonly<Record<string, unknown>>;
    }): Promise<
        | { ok: true; value: { eventId: string } }
        | { ok: false; code: string; retryable: boolean; status: number | null; retryAfterMs: number | null }
    >;
    createCryptoTransport(): {
        send(req: { kind: string; id: string | null; body: string; eventType?: string; txnId?: string }): Promise<
            { ok: true; body: string } | { ok: false; retryable: boolean; message: string }
        >;
    };
}

export interface AgentGatewayLike {
    readonly principalId: string;
    readonly agentUserId: string;
    bootstrap(input: {
        loginToken: string;
        storeName: string | null;
        passphrase: string | null;
    }): Promise<{ ok: boolean; deviceId?: string; reason?: string }>;
    sync(options?: { timeoutMs?: number }): Promise<
        | {
              ok: true;
              summary: {
                  nextBatch: string;
                  toDeviceDroppedCount: number;
                  declinedInvites: Array<{ roomId: string; reason: string }>;
                  joinedRoomIds: string[];
                  activatedRoomIds: string[];
                  revokedRooms: Array<{ roomId: string; reason: string }>;
                  rejectedRooms: Array<{ roomId: string; reason: string }>;
              };
          }
        | { ok: false; reason: string }
    >;
    deliverEncryptedEmbed(input: {
        grantId: string;
        roomId?: string;
        txnId: string;
        embed: unknown;
    }): Promise<{ ok: true; eventId: string; txnId: string; recipients: string[] } | { ok: false; reason: string }>;
    close(): Promise<void>;
}

export interface BackendRuntime {
    readonly db: unknown;
    readonly pool: {
        query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
        connect(): Promise<{
            query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
            release(destroy?: boolean): void;
        }>;
    };
    readonly agentUserIdRegex: RegExp;
    readonly provisionAgentPrincipal: (
        db: unknown,
        args: { ownerUserId: string; runtime: "private-agent" | "computer" },
    ) => Promise<
        | { ok: true; data: { principal: { id: string; owner_user_id: string; runtime: string; state: string }; userId: string } }
        | { ok: false; code?: string; detail?: string }
    >;
    readonly mintAgentLoginToken: (
        db: unknown,
        args: { principalId: string; ownerUserId?: string },
    ) => Promise<
        | { ok: true; data: { loginToken: string; userId: string } }
        | { ok: false; code?: string; detail?: string }
    >;
    readonly deactivateAgentPrincipalsForOwner: (
        db: unknown,
        args: { ownerUserId: string; reason?: string },
    ) => Promise<{ ok: boolean; data?: unknown }>;
    readonly createAgentMatrixClient: (opts: { homeserverUrl: string; agentUserId: string }) => AgentMatrixClientLike;
    readonly createAgentGateway: (opts: {
        db: unknown;
        principalId: string;
        agentUserId: string;
        ownerUserId: string;
        ownerMatrixUserId: string;
        runtime: "private-agent" | "computer";
        client: AgentMatrixClientLike;
        port: AgentCryptoPortLike;
        pool: unknown;
        ownOrigin?: string | null;
    }) => AgentGatewayLike;
    readonly createGatewayDeliveryRunner: (resolveGateway: (principalId: string) => AgentGatewayLike | null) => unknown;
    readonly handleAgentEmbedDelivery: (
        db: unknown,
        job: { id: string; kind: string; payload: Record<string, unknown>; attempts: number; max_attempts: number },
        deps: { deliver: unknown },
    ) => Promise<Record<string, unknown>>;
    readonly revokeGrantsForOwner: (
        db: unknown,
        input: { ownerUserId: string; orgId?: string; reason?: string },
    ) => Promise<{ ok: boolean; data?: { revokedGrants: number; deactivatedPrincipals: number } }>;
    readonly createPublication: (
        db: unknown,
        input: {
            userId: string;
            documentId: string;
            audience: "public" | "password";
            followDocument?: boolean;
            expiresInDays?: number | null;
            requireSignIn?: boolean;
        },
    ) => Promise<
        | { ok: true; publication: { id: string; url: string | null; title: string } }
        | { ok: false; code: string }
    >;
    readonly homeA: {
        readonly serverName: string;
        readonly url: string;
        readonly sharedSecret: string;
        readonly adminAccessToken: string;
        readonly loginKey: string;
        readonly issuer: string;
    };
}

let cachedRuntime: BackendRuntime | null = null;

export function loadBackendRuntime(): BackendRuntime {
    if (cachedRuntime) return cachedRuntime;

    const workDir = requiredEnv("CHAT_E2E_WORK_DIR");
    const dbUrl = requiredEnv("CHAT_E2E_DATABASE_URL");
    const webUrl = requiredEnv("CHAT_E2E_HOME_A_URL");
    const sealSecret = requiredEnv("CHAT_E2E_AGENT_SEAL_SECRET");
    const pubBaseUrl = requiredEnv("CHAT_E2E_PUBLICATION_BASE_URL");
    const pubSecret = requiredEnv("CHAT_E2E_PUBLICATION_SECRET");

    const admins = JSON.parse(fs.readFileSync(path.join(workDir, "matrix-admins.json"), "utf8")) as {
        reauthSecret: string;
        homeA: {
            serverName: string;
            url: string;
            sharedSecret: string;
            adminAccessToken: string;
            loginKey: string;
            issuer: string;
        };
    };

    process.env.DATABASE_URL = dbUrl;
    process.env.FRONTEND_URL = webUrl;
    process.env.MATRIX_IDENTITY_ENABLED = "true";
    process.env.MATRIX_SERVER_NAME = admins.homeA.serverName;
    process.env.MATRIX_HOMESERVER_URL = admins.homeA.url;
    process.env.MATRIX_HOMESERVER_PUBLIC_URL = admins.homeA.url;
    process.env.MATRIX_REGISTRATION_SHARED_SECRET = admins.homeA.sharedSecret;
    process.env.MATRIX_ADMIN_ACCESS_TOKEN = admins.homeA.adminAccessToken;
    process.env.MATRIX_LOGIN_JWT_PRIVATE_KEY = admins.homeA.loginKey;
    process.env.MATRIX_LOGIN_JWT_ISSUER = admins.homeA.issuer;
    process.env.MATRIX_REAUTH_ENCRYPTION_SECRET = admins.reauthSecret;
    process.env.CHAT_AGENTS_ENABLED = "true";
    process.env.AGENT_DEVICE_SEAL_SECRET = sealSecret;
    process.env.PUBLISHING = "open";
    process.env.PUBLICATION_BASE_URL = pubBaseUrl;
    process.env.PUBLICATION_URL_STYLE = "subdomain";
    process.env.PUBLICATION_SECRET = pubSecret;

    const distDir = path.join(rootDir(), "backend/dist");
    const dbMod = requireFromHere(path.join(distDir, "lib/db/index.js")) as {
        createDb: () => unknown;
        databasePool: () => BackendRuntime["pool"];
    };
    const matrixMod = requireFromHere(path.join(distDir, "modules/matrix-identity/matrixIdentity.service.js")) as {
        provisionAgentPrincipal: BackendRuntime["provisionAgentPrincipal"];
        mintAgentLoginToken: BackendRuntime["mintAgentLoginToken"];
        deactivateAgentPrincipalsForOwner: BackendRuntime["deactivateAgentPrincipalsForOwner"];
    };
    const agentMod = requireFromHere(path.join(distDir, "modules/agent-threads/agentThreads.service.js")) as {
        createAgentMatrixClient: BackendRuntime["createAgentMatrixClient"];
        createAgentGateway: BackendRuntime["createAgentGateway"];
        createGatewayDeliveryRunner: BackendRuntime["createGatewayDeliveryRunner"];
        handleAgentEmbedDelivery: BackendRuntime["handleAgentEmbedDelivery"];
        revokeGrantsForOwner: BackendRuntime["revokeGrantsForOwner"];
    };
    const pubMod = requireFromHere(path.join(distDir, "modules/publications/publications.service.js")) as {
        createPublication: BackendRuntime["createPublication"];
    };

    cachedRuntime = {
        db: dbMod.createDb(),
        pool: dbMod.databasePool(),
        agentUserIdRegex: /^@a[a-z2-7]{20}:home-a\.test$/,
        provisionAgentPrincipal: matrixMod.provisionAgentPrincipal,
        mintAgentLoginToken: matrixMod.mintAgentLoginToken,
        deactivateAgentPrincipalsForOwner: matrixMod.deactivateAgentPrincipalsForOwner,
        createAgentMatrixClient: agentMod.createAgentMatrixClient,
        createAgentGateway: agentMod.createAgentGateway,
        createGatewayDeliveryRunner: agentMod.createGatewayDeliveryRunner,
        handleAgentEmbedDelivery: agentMod.handleAgentEmbedDelivery,
        revokeGrantsForOwner: agentMod.revokeGrantsForOwner,
        createPublication: pubMod.createPublication,
        homeA: admins.homeA,
    };
    return cachedRuntime;
}

export async function createAgentWasmCryptoPort(client: AgentMatrixClientLike): Promise<{
    port: AgentCryptoPortLike;
    getMachine: () => CapturedOlmMachine;
}> {
    const bindingPath = path.join(rootDir(), "packages/chat-crypto/release/binding/node.mjs");
    const wasmCryptoPath = path.join(rootDir(), "packages/chat-crypto/release/js/wasm/index.js");

    const rawBinding = (await import(pathToFileURL(bindingPath).href)) as Record<string, unknown> & {
        OlmMachine: { initialize(...args: unknown[]): Promise<CapturedOlmMachine> };
    };
    const wasmMod = (await import(pathToFileURL(wasmCryptoPath).href)) as {
        WasmCrypto: new (opts: {
            binding: unknown;
            transport: ReturnType<AgentMatrixClientLike["createCryptoTransport"]>;
        }) => AgentCryptoPortLike;
    };

    let capturedMachine: CapturedOlmMachine | null = null;
    const wrappedBinding = {
        ...rawBinding,
        OlmMachine: new Proxy(rawBinding.OlmMachine, {
            get(target, prop, receiver) {
                if (prop === "initialize") {
                    return async (...args: unknown[]) => {
                        const machine = await target.initialize(...args);
                        capturedMachine = machine;
                        return machine;
                    };
                }
                return Reflect.get(target, prop, receiver);
            },
        }),
    };

    const port = new wasmMod.WasmCrypto({
        binding: wrappedBinding,
        transport: client.createCryptoTransport(),
    });

    return {
        port,
        getMachine: () => {
            if (!capturedMachine) {
                throw new Error("Agent OlmMachine has not been initialized yet");
            }
            return capturedMachine;
        },
    };
}

export async function listAgentInboundSessions(machine: CapturedOlmMachine): Promise<CapturedInboundSession[]> {
    const sessions: CapturedInboundSession[] = [];
    // Under x-hybrid-olm (packages/matrix-crypto/patches/sdk/0019-*), Store::export_room_keys
    // and Store::export_room_keys_stream clear sessions before running the predicate and resolve
    // to "[]". Do not swallow unexpected errors from exportRoomKeys.
    const exported = await machine.exportRoomKeys((session) => {
        sessions.push({
            roomId: session.roomId.toString(),
            senderKey: session.senderKey.toBase64(),
            sessionId: session.sessionId,
        });
        // Never actually export key material.
        return false;
    });
    if (exported !== "[]") {
        throw new Error(`Unexpected exportRoomKeys output in listAgentInboundSessions: ${exported}`);
    }
    return sessions;
}

export async function drainQueuedAgentDeliveries(
    runtime: BackendRuntime,
    gateway: AgentGatewayLike,
): Promise<Array<Record<string, unknown>>> {
    const { rows } = await runtime.pool.query<{
        id: string;
        kind: string;
        payload: Record<string, unknown>;
        attempts: number;
        max_attempts: number;
    }>(
        `select id, kind, payload, attempts, max_attempts
         from public.db_jobs
         where kind = 'agent_threads.deliver_embed' and status = 'pending'
         order by created_at asc`,
    );

    const runner = runtime.createGatewayDeliveryRunner(() => gateway);
    const outcomes: Array<Record<string, unknown>> = [];
    for (const job of rows) {
        const outcome = await runtime.handleAgentEmbedDelivery(runtime.db, job, { deliver: runner });
        await runtime.pool.query(
            `update public.db_jobs
             set status = 'done', finished_at = now(), last_error = null, result = $2::jsonb
             where id = $1`,
            [job.id, JSON.stringify(outcome)],
        );
        outcomes.push(outcome);
    }
    return outcomes;
}

export async function seedAlicePublication(
    runtime: BackendRuntime,
    args: {
        ownerUserId: string;
        filename: string;
        fileType: "html" | "pdf";
        versionNumber: number;
    },
): Promise<{ documentId: string; publicationId: string; url: string; title: string }> {
    const docId = crypto.randomUUID();
    const verId = crypto.randomUUID();
    await runtime.pool.query(
        `insert into public.documents (id, user_id, status) values ($1, $2, 'ready')`,
        [docId, args.ownerUserId],
    );
    await runtime.pool.query(
        `insert into public.document_versions (id, document_id, storage_path, source, version_number, filename, file_type, size_bytes, created_by)
         values ($1, $2, $3, 'upload', $4, $5, $6, 2048, $7)`,
        [
            verId,
            docId,
            `documents/e2e/${docId}/${verId}-${args.filename}`,
            args.versionNumber,
            args.filename,
            args.fileType,
            args.ownerUserId,
        ],
    );
    await runtime.pool.query(
        `update public.documents set current_version_id = $1 where id = $2`,
        [verId, docId],
    );

    const res = await runtime.createPublication(runtime.db, {
        userId: args.ownerUserId,
        documentId: docId,
        audience: "public",
        followDocument: true,
        expiresInDays: 30,
        requireSignIn: false,
    });
    if (!res.ok || !res.publication.url) {
        throw new Error(`Failed to create seeded publication (${args.filename}): ${JSON.stringify(res)}`);
    }
    return {
        documentId: docId,
        publicationId: res.publication.id,
        url: res.publication.url,
        title: res.publication.title,
    };
}

export function attachMatrixTokenCapture(page: Page, matrixBaseUrl: string): () => string {
    let token: string | null = null;
    page.on("request", (req) => {
        if (!req.url().startsWith(matrixBaseUrl)) return;
        const auth = req.headers()["authorization"];
        if (auth?.startsWith("Bearer ")) {
            token = auth.slice("Bearer ".length).trim();
        }
    });
    return () => {
        if (!token) {
            throw new Error(`No Matrix access token captured yet for ${matrixBaseUrl}`);
        }
        return token;
    };
}

export async function matrixClientFetch(
    matrixBaseUrl: string,
    accessToken: string,
    apiPath: string,
    init: RequestInit = {},
): Promise<Response> {
    return fetch(`${matrixBaseUrl}${apiPath}`, {
        ...init,
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${accessToken}`,
            ...(init.headers ?? {}),
        },
    });
}

/** 1x1 valid PNG bytes for local image load verification without external egress. */
export const PNG_1X1_BYTES = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
);

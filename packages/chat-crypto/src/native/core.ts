// `CryptoCore` over the native SQLite JSON-RPC sidecar (`hybrid-crypto-host`).
//
// Validates every argument before crossing the process boundary, maps every
// native error onto `CoreError`, and treats a stopped/exited host as fatal
// (`module-stopped`) until a fresh instance is opened via `recreate()`.

import {
    CoreError,
    type CoreBootstrap,
    type CoreCrossSigning,
    type CoreDecrypted,
    type CoreDevice,
    type CoreIdentity,
    type CoreOpenParams,
    type CorePrekeyHealth,
    type CoreSyncInput,
    type CoreToDevice,
    type CoreVerification,
    type CryptoCore,
} from "../core.ts";
import type { RoomEncryptionSettings, SenderTrust, Shield, VerificationPhase } from "../port.ts";
import type { OutgoingRequest, RequestKind } from "../transport.ts";
import * as v from "../validate.ts";
import { DEFAULT_NATIVE_TIMEOUTS, HostSession, resolveHostBinaryPath, type HostTimeouts } from "./rpc.ts";
import { resolveStoreDir, type HostCoordinator } from "./storage.ts";

export interface NativeCoreOptions {
    readonly hostBinaryPath?: string;
    readonly storeRoot?: string;
    readonly callTimeoutMs?: number;
    readonly syncTimeoutMs?: number;
    readonly openTimeoutMs?: number;
}

export interface RoomKeyCounts {
    readonly total: number;
    readonly backedUp: number;
}

interface OutgoingRequestDto {
    readonly kind: string;
    readonly id: string | null;
    readonly body: string;
    readonly eventType?: string;
    readonly txnId?: string;
    readonly roomId?: string;
}

function toOutgoingRequest(r: OutgoingRequestDto): OutgoingRequest | null {
    switch (r.kind) {
        case "keys-upload":
        case "keys-query":
        case "keys-claim":
            return r.id ? { kind: r.kind, id: r.id, body: r.body } : null;
        case "to-device":
            return r.id
                ? { kind: "to-device", id: r.id, eventType: String(r.eventType), txnId: String(r.txnId), body: r.body }
                : null;
        case "room-message":
            return r.id
                ? {
                      kind: "room-message",
                      id: r.id,
                      roomId: String(r.roomId),
                      eventType: String(r.eventType),
                      txnId: String(r.txnId),
                      body: r.body,
                  }
                : null;
        case "signature-upload":
            return { kind: "signature-upload", id: r.id, body: r.body };
        case "signing-keys-upload":
            return { kind: "signing-keys-upload", id: null, body: r.body };
        default:
            return null;
    }
}

function requiredRequest(r: OutgoingRequestDto | null | undefined, what: string): OutgoingRequest {
    const out = r ? toOutgoingRequest(r) : null;
    if (!out) throw new CoreError("failed", `native host gave no ${what} request`);
    return out;
}

function senderTrust(t: string): SenderTrust {
    switch (t) {
        case "verified":
            return "verified";
        case "unverified":
        case "unverified-identity":
            return "unverified";
        case "identity-changed":
            return "identity-changed";
        case "unsigned-device":
            return "unsigned-device";
        case "unknown-device":
            return "unknown-device";
        default:
            return "insecure-source";
    }
}

function shield(s: { color: string; code: string | null; message: string | null }): Shield {
    const color = s.color === "red" || s.color === "grey" || s.color === "none" ? s.color : "red";
    return { color, code: s.code ?? null, message: s.message ?? null };
}

function scrubToDevice(event: Record<string, unknown>): Record<string, unknown> {
    const content = v.isPlainObject(event.content) ? event.content : {};
    if (event.type === "m.room_key" || event.type === "m.forwarded_room_key") {
        return {
            ...event,
            content: { algorithm: content.algorithm, room_id: content.room_id, session_id: content.session_id },
        };
    }
    if (event.type === "m.secret.send" || event.type === "io.element.msc4385.secret.push") {
        return { ...event, content: { request_id: content.request_id } };
    }
    return event;
}

export class NativeCore implements CryptoCore {
    readonly userId: string;
    readonly deviceId: string;
    private readonly session: HostSession;
    private readonly timeouts: HostTimeouts;
    private readonly coordinator: HostCoordinator | null;

    private constructor(
        session: HostSession,
        userId: string,
        deviceId: string,
        timeouts: HostTimeouts,
        coordinator: HostCoordinator | null,
    ) {
        this.session = session;
        this.userId = userId;
        this.deviceId = deviceId;
        this.timeouts = timeouts;
        this.coordinator = coordinator;
    }

    static async open(
        params: CoreOpenParams,
        options: NativeCoreOptions = {},
        coordinator: HostCoordinator | null = null,
    ): Promise<NativeCore> {
        const userId = v.userId(params.userId);
        const deviceId = v.deviceId(params.deviceId);
        const storeName = v.storeName(params.storeName);
        const passphrase = v.passphrase(params.passphrase, storeName);
        const timeouts: HostTimeouts = {
            callTimeoutMs: options.callTimeoutMs ?? DEFAULT_NATIVE_TIMEOUTS.callTimeoutMs,
            syncTimeoutMs: options.syncTimeoutMs ?? DEFAULT_NATIVE_TIMEOUTS.syncTimeoutMs,
            openTimeoutMs: options.openTimeoutMs ?? DEFAULT_NATIVE_TIMEOUTS.openTimeoutMs,
        };

        let storeDir: string | null = null;
        if (storeName !== null) {
            if (!options.storeRoot) {
                throw new CoreError("invalid-argument", "storeRoot is required for a persistent native store");
            }
            storeDir = resolveStoreDir(options.storeRoot, storeName);
        }

        const session = coordinator
            ? coordinator.takeOrSpawnForCore(storeDir)
            : HostSession.spawn(resolveHostBinaryPath(options.hostBinaryPath));

        try {
            // Passphrase crosses ONLY via stdin JSON-RPC, never argv or env.
            await session.call("open", { storeDir, userId, deviceId, passphrase }, timeouts.openTimeoutMs);
            session.attachMachine();
            return new NativeCore(session, userId, deviceId, timeouts, coordinator);
        } catch (e) {
            coordinator?.releaseSession(session);
            await session.shutdown().catch(() => undefined);
            if (e instanceof CoreError) throw e;
            throw new CoreError("failed", e instanceof Error ? e.message : "native open failed");
        }
    }

    healthy(): boolean {
        return this.session.healthy();
    }

    stopReason(): string | null {
        return this.session.stopReason();
    }

    stoppedIn(): string | null {
        return null;
    }

    async close(): Promise<void> {
        this.coordinator?.releaseSession(this.session);
        await this.session.detachMachine();
    }

    private call<T>(method: string, params: unknown, timeoutMs = this.timeouts.callTimeoutMs): Promise<T> {
        return this.session.call(method, params, timeoutMs) as Promise<T>;
    }

    async identityKeys(): Promise<{ readonly ed25519: string; readonly curve25519: string }> {
        return this.call("identity_keys", {});
    }

    async receiveSyncChanges(input: CoreSyncInput): Promise<readonly CoreToDevice[]> {
        const eventsJson = JSON.stringify(input.toDevice);
        if (eventsJson.length > 16 * v.MAX_JSON) {
            throw new CoreError("invalid-argument", "the to-device events are too large");
        }
        const changed = v.users(input.changed, "changed");
        const left = v.users(input.left, "left");
        const counts: Record<string, number> = {};
        for (const [k, n] of Object.entries(input.counts)) {
            counts[v.eventType(k, "counts key")] = v.count(n, "count");
        }
        const unusedFallback =
            input.unusedFallback === null
                ? null
                : input.unusedFallback.map((t) => v.eventType(t, "fallback type"));

        const processed = await this.call<
            Array<
                | { kind: "decrypted"; event: Record<string, unknown>; sender: string; senderDevice: string | null }
                | { kind: "plaintext"; event: Record<string, unknown> }
                | { kind: "undecryptable"; event: Record<string, unknown> }
                | { kind: "invalid"; event: Record<string, unknown> }
            >
        >(
            "receive_sync_changes",
            { toDevice: input.toDevice, changed, left, counts, unusedFallback },
            this.timeouts.syncTimeoutMs,
        );

        return processed.map((item): CoreToDevice => {
            const event = scrubToDevice(item.event);
            if (item.kind === "decrypted") {
                return { kind: "decrypted", event, sender: item.sender, senderDevice: item.senderDevice };
            }
            if (item.kind === "plaintext") return { kind: "plaintext", event };
            if (item.kind === "undecryptable") return { kind: "undecryptable", event };
            return { kind: "invalid", event };
        });
    }

    async outgoingRequests(): Promise<readonly OutgoingRequest[]> {
        const raw = await this.call<OutgoingRequestDto[]>("outgoing_requests", {});
        return raw.map(toOutgoingRequest).filter((r): r is OutgoingRequest => r !== null);
    }

    async markRequestAsSent(id: string, kind: RequestKind, responseBody: string): Promise<void> {
        v.text(id, "id");
        v.jsonObject(JSON.parse(responseBody) as unknown, "response", v.MAX_RESPONSE);
        await this.call("mark_request_as_sent", { id, kind, responseBody });
    }

    async updateTrackedUsers(users: readonly string[]): Promise<void> {
        const ids = v.users(users, "users");
        await this.call("update_tracked_users", { users: ids });
    }

    async queryKeysForUsers(users: readonly string[]): Promise<OutgoingRequest> {
        const ids = v.users(users, "users");
        const r = await this.call<OutgoingRequestDto>("query_keys_for_users", { users: ids });
        return requiredRequest(r, "key query");
    }

    async getMissingSessions(users: readonly string[]): Promise<OutgoingRequest | null> {
        const ids = v.users(users, "users");
        const r = await this.call<OutgoingRequestDto | null>("get_missing_sessions", { users: ids });
        return r ? toOutgoingRequest(r) : null;
    }

    async setRoomEncryption(roomId: string, settings: RoomEncryptionSettings): Promise<void> {
        const room = v.roomId(roomId);
        const rotationPeriodMs =
            settings.rotationPeriodMs === null ? null : v.count(settings.rotationPeriodMs, "rotationPeriodMs");
        const rotationPeriodMessages =
            settings.rotationPeriodMessages === null
                ? null
                : v.count(settings.rotationPeriodMessages, "rotationPeriodMessages");
        await this.call("set_room_encryption", {
            roomId: room,
            options: {
                onlyAllowTrustedDevices: false,
                encryptStateEvents: false,
                rotationPeriodMs,
                rotationPeriodMessages,
            },
        });
    }

    async getRoomEncryption(roomId: string): Promise<RoomEncryptionSettings | null> {
        const room = v.roomId(roomId);
        const s = await this.call<{
            algorithm: string;
            rotationPeriodMs: number | null;
            rotationPeriodMessages: number | null;
        } | null>("get_room_encryption", { roomId: room });
        return s
            ? {
                  algorithm: s.algorithm,
                  rotationPeriodMs: s.rotationPeriodMs,
                  rotationPeriodMessages: s.rotationPeriodMessages,
              }
            : null;
    }

    async shareRoomKey(
        roomId: string,
        users: readonly string[],
        settings: RoomEncryptionSettings,
    ): Promise<readonly OutgoingRequest[]> {
        const room = v.roomId(roomId);
        const ids = v.users(users, "users");
        const rotationPeriodMs =
            settings.rotationPeriodMs === null ? null : v.count(settings.rotationPeriodMs, "rotationPeriodMs");
        const rotationPeriodMessages =
            settings.rotationPeriodMessages === null
                ? null
                : v.count(settings.rotationPeriodMessages, "rotationPeriodMessages");
        const raw = await this.call<OutgoingRequestDto[]>("share_room_key", {
            roomId: room,
            users: ids,
            options: {
                onlyAllowTrustedDevices: false,
                encryptStateEvents: false,
                rotationPeriodMs,
                rotationPeriodMessages,
            },
        });
        return raw.map(toOutgoingRequest).filter((r): r is OutgoingRequest => r !== null);
    }

    async encryptRoomEvent(roomId: string, type: string, content: string): Promise<string> {
        const room = v.roomId(roomId);
        const eventType = v.eventType(type);
        v.jsonObject(JSON.parse(content) as unknown, "content");
        return this.call<string>("encrypt_room_event", { roomId: room, eventType, contentJson: content });
    }

    async discardRoomKey(roomId: string): Promise<void> {
        const room = v.roomId(roomId);
        await this.call("discard_room_key", { roomId: room });
    }

    async decryptRoomEvent(roomId: string, event: string): Promise<CoreDecrypted> {
        const room = v.roomId(roomId);
        v.jsonObject(JSON.parse(event) as unknown, "event");
        const r = await this.call<{
            event: Record<string, unknown>;
            sender: string;
            senderDevice: string | null;
            algorithm: string;
            trust: string;
            shieldStrict: { color: string; code: string | null; message: string | null };
            shieldLax: { color: string; code: string | null; message: string | null };
            sessionId: string;
            messageIndex: number;
        }>("decrypt_room_event", { roomId: room, eventJson: event });
        return {
            event: r.event,
            sender: r.sender,
            senderDevice: r.senderDevice,
            algorithm: r.algorithm,
            trust: senderTrust(r.trust),
            shieldStrict: shield(r.shieldStrict),
            shieldLax: shield(r.shieldLax),
            sessionId: r.sessionId,
            messageIndex: r.messageIndex,
        };
    }

    async identity(userId: string): Promise<CoreIdentity | null> {
        const user = v.userId(userId);
        return this.call<CoreIdentity | null>("identity", { userId: user });
    }

    async pinIdentity(userId: string): Promise<void> {
        const user = v.userId(userId);
        await this.call("pin_identity", { userId: user });
    }

    async withdrawVerification(userId: string): Promise<void> {
        const user = v.userId(userId);
        await this.call("withdraw_verification", { userId: user });
    }

    async devices(userId: string): Promise<readonly CoreDevice[]> {
        const user = v.userId(userId);
        return this.call<CoreDevice[]>("devices", { userId: user });
    }

    async crossSigningStatus(): Promise<CoreCrossSigning> {
        return this.call<CoreCrossSigning>("cross_signing_status", {});
    }

    async bootstrapCrossSigning(): Promise<CoreBootstrap> {
        const b = await this.call<{
            keysUpload: OutgoingRequestDto | null;
            signingKeys: OutgoingRequestDto;
            signatures: OutgoingRequestDto;
        }>("bootstrap_cross_signing", {});
        return {
            keysUpload: b.keysUpload ? toOutgoingRequest(b.keysUpload) : null,
            signingKeys: requiredRequest(b.signingKeys, "signing keys upload"),
            signatures: requiredRequest(b.signatures, "signature upload"),
        };
    }

    async requestMissingSecrets(): Promise<boolean> {
        return this.call<boolean>("request_missing_secrets", {});
    }

    async requestVerification(
        userId: string,
        deviceId: string,
    ): Promise<{ readonly flowId: string; readonly request: OutgoingRequest }> {
        const user = v.userId(userId);
        const dev = deviceId === "" ? "" : v.deviceId(deviceId);
        const r = await this.call<{ flowId: string; request: OutgoingRequestDto }>("request_verification", {
            userId: user,
            deviceId: dev,
        });
        return { flowId: r.flowId, request: requiredRequest(r.request, "verification") };
    }

    async verification(userId: string, flowId: string): Promise<CoreVerification | null> {
        const user = v.userId(userId);
        const flow = v.flowId(flowId);
        return this.call<CoreVerification | null>("verification", { userId: user, flowId: flow });
    }

    async acceptVerification(userId: string, flowId: string): Promise<OutgoingRequest | null> {
        const user = v.userId(userId);
        const flow = v.flowId(flowId);
        const r = await this.call<OutgoingRequestDto | null>("accept_verification", { userId: user, flowId: flow });
        return r ? toOutgoingRequest(r) : null;
    }

    async startSas(userId: string, flowId: string): Promise<OutgoingRequest | null> {
        const user = v.userId(userId);
        const flow = v.flowId(flowId);
        const r = await this.call<OutgoingRequestDto | null>("start_sas", { userId: user, flowId: flow });
        return r ? toOutgoingRequest(r) : null;
    }

    async acceptSas(userId: string, flowId: string): Promise<OutgoingRequest | null> {
        const user = v.userId(userId);
        const flow = v.flowId(flowId);
        const r = await this.call<OutgoingRequestDto | null>("accept_sas", { userId: user, flowId: flow });
        return r ? toOutgoingRequest(r) : null;
    }

    async confirmSas(userId: string, flowId: string): Promise<readonly OutgoingRequest[]> {
        const user = v.userId(userId);
        const flow = v.flowId(flowId);
        const rs = await this.call<OutgoingRequestDto[]>("confirm_sas", { userId: user, flowId: flow });
        return rs.map(toOutgoingRequest).filter((r): r is OutgoingRequest => r !== null);
    }

    async cancelVerification(
        userId: string,
        flowId: string,
        code: string | null,
    ): Promise<OutgoingRequest | null> {
        const user = v.userId(userId);
        const flow = v.flowId(flowId);
        const checkedCode = code === null ? null : v.eventType(code, "code");
        const r = await this.call<OutgoingRequestDto | null>("cancel_verification", {
            userId: user,
            flowId: flow,
            code: checkedCode,
        });
        return r ? toOutgoingRequest(r) : null;
    }

    async showQrCode(userId: string, flowId: string): Promise<boolean> {
        const user = v.userId(userId);
        const flow = v.flowId(flowId);
        return this.call<boolean>("show_qr_code", { userId: user, flowId: flow });
    }

    async scanQrCode(userId: string, flowId: string, data: Uint8Array): Promise<OutgoingRequest | null> {
        const user = v.userId(userId);
        const flow = v.flowId(flowId);
        if (!(data instanceof Uint8Array) || data.length === 0 || data.length > 4096) {
            throw new CoreError("invalid-argument", "not a QR code's bytes");
        }
        const dataBase64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
        const r = await this.call<OutgoingRequestDto | null>("scan_qr_code", {
            userId: user,
            flowId: flow,
            dataBase64,
        });
        return r ? toOutgoingRequest(r) : null;
    }

    async confirmQrScanned(userId: string, flowId: string): Promise<readonly OutgoingRequest[]> {
        const user = v.userId(userId);
        const flow = v.flowId(flowId);
        const rs = await this.call<OutgoingRequestDto[]>("confirm_qr_scanned", { userId: user, flowId: flow });
        return rs.map(toOutgoingRequest).filter((r): r is OutgoingRequest => r !== null);
    }

    async prekeyHealth(): Promise<CorePrekeyHealth> {
        return this.call<CorePrekeyHealth>("prekey_health", {});
    }

    async retireAfterRestore(force: boolean): Promise<void> {
        await this.call("retire_after_restore", { force });
    }

    async roomKeyCounts(): Promise<RoomKeyCounts> {
        return this.call<RoomKeyCounts>("room_key_counts", {});
    }
}

export type { VerificationPhase };

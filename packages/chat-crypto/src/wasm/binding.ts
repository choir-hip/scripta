// The part of the built `hybrid-crypto-wasm` module this package uses, as a
// structural type. The module itself is handed to `WasmCrypto` by the caller
// (S3.7f wires the checked-in build; tests pass the release build from the
// machine's shared build folder, which binding.sh prints): nothing here imports it by
// path. Anything the binding exports that is not named here is unreachable
// through this package, by construction: in particular upstream's raw
// encryptRoomEvent / encryptStateEvent / decryptRoomEvent, setRoomSettings /
// getRoomSettings, Migration, PickledInboundGroupSession, the key import,
// export and backup calls, secrets bundles, dehydrated devices, history
// bundles, QR login (QrCodeData, QrCodeIntent, Rendezvous) and the
// register*Callback calls (README, "What the port does not offer, and
// why"; test/architecture.test.ts checks the source).

export interface BindingUserId {
    toString(): string;
}

export interface BindingRoomId {
    toString(): string;
    free?(): void;
}

export interface BindingRequest {
    readonly id?: string;
    readonly type: number;
    readonly body: string;
    readonly event_type?: string;
    readonly txn_id?: string;
    readonly room_id?: string;
}

export interface BindingProcessedToDevice {
    readonly type: number;
    readonly rawEvent: string;
    readonly encryptionInfo?: { readonly sender: BindingUserId; readonly senderDevice?: BindingUserId };
}

export interface BindingEmoji {
    readonly symbol: string;
    readonly description: string;
}

export interface BindingSas {
    accept(): BindingRequest | undefined;
    canBePresented(): boolean;
    cancelInfo(): { reason(): string; cancelCode(): string } | undefined;
    cancelWithCode(code: string): BindingRequest | undefined;
    cancel(): BindingRequest | undefined;
    confirm(): Promise<BindingRequest[]>;
    emoji(): BindingEmoji[] | undefined;
    hasBeenAccepted(): boolean;
    haveWeConfirmed(): boolean;
    isCancelled(): boolean;
    isDone(): boolean;
    weStarted(): boolean;
    readonly flowId: string;
}

/** A QR verification (not QR login, which this package never touches). */
export interface BindingQr {
    cancel(): BindingRequest | undefined;
    cancelWithCode(code: string): BindingRequest | undefined;
    cancelInfo(): { reason(): string; cancelCode(): string } | undefined;
    confirmScanning(): BindingRequest | undefined;
    hasBeenScanned(): boolean;
    isCancelled(): boolean;
    isDone(): boolean;
    reciprocate(): BindingRequest | undefined;
    reciprocated(): boolean;
    state(): number;
    toBytes(): Uint8ClampedArray;
    weStarted(): boolean;
    readonly flowId: string;
}

export interface BindingVerificationRequest {
    acceptWithMethods(methods: number[]): BindingRequest | undefined;
    cancel(): BindingRequest | undefined;
    generateQrCode(): Promise<BindingQr | undefined>;
    getVerification(): BindingSas | BindingQr | object | undefined;
    scanQrCode(data: unknown): Promise<BindingQr>;
    isCancelled(): boolean;
    isDone(): boolean;
    phase(): number;
    startSas(): Promise<[BindingSas, BindingRequest] | undefined>;
    weStarted(): boolean;
    readonly cancelInfo: { reason(): string; cancelCode(): string } | undefined;
    readonly flowId: string;
    readonly otherDeviceId: BindingUserId | undefined;
    readonly otherUserId: BindingUserId;
}

export interface BindingDevice {
    readonly deviceId: BindingUserId;
    readonly displayName: string | undefined;
    isCrossSignedByOwner(): boolean;
    isVerified(): boolean;
    isBlacklisted(): boolean;
    isDeleted(): boolean;
    requestVerification(methods?: number[]): [BindingVerificationRequest, BindingRequest];
}

export interface BindingIdentity {
    hasVerificationViolation(): boolean;
    isVerified(): boolean;
    wasPreviouslyVerified(): boolean;
    withdrawVerification(): Promise<void>;
    identityNeedsUserApproval?(): boolean;
    pinCurrentMasterKey?(): Promise<void>;
    /**
     * Present on both identity classes with different signatures: our own
     * identity's takes `(methods?)` and resolves to the request pair (the one
     * WasmCore calls, after checking it is ours); another user's takes
     * `(roomId, requestEventId, methods?)` for in-room verification, which
     * this package never starts. Typed so that both of the real binding's
     * classes fit (test/consumer assigns the real module).
     */
    requestVerification?(...args: never[]): unknown;
    readonly masterKey: string;
}

export interface BindingMachine {
    bootstrapCrossSigning(reset: boolean): Promise<{
        readonly uploadKeysRequest: BindingRequest | undefined;
        readonly uploadSignaturesRequest: BindingRequest;
        readonly uploadSigningKeysRequest: { readonly body: string };
    }>;
    close(): void;
    crossSigningStatus(): Promise<{ readonly hasMaster: boolean; readonly hasSelfSigning: boolean; readonly hasUserSigning: boolean }>;
    getDevice(user: BindingUserId, device: BindingUserId): Promise<BindingDevice | undefined>;
    getIdentity(user: BindingUserId): Promise<BindingIdentity | undefined>;
    getMissingSessions(users: BindingUserId[]): Promise<BindingRequest | null | undefined>;
    getUserDevices(user: BindingUserId): Promise<{ devices(): BindingDevice[] }>;
    getVerificationRequest(user: BindingUserId, flowId: string): BindingVerificationRequest | undefined;
    getVerification(user: BindingUserId, flowId: string): BindingSas | BindingQr | object | undefined;
    invalidateGroupSession(room: BindingRoomId): Promise<boolean>;
    markRequestAsSent(id: string, type: number, response: string): Promise<unknown>;
    outgoingRequests(): Promise<BindingRequest[]>;
    queryKeysForUsers(users: BindingUserId[]): BindingRequest;
    receiveSyncChanges(toDevice: string, lists: unknown, counts: Map<string, number>, unusedFallback?: Set<string>): Promise<BindingProcessedToDevice[]>;
    requestMissingSecretsIfNeeded(): Promise<boolean>;
    shareRoomKey(room: unknown, users: BindingUserId[], settings: unknown): Promise<BindingRequest[]>;
    updateTrackedUsers(users: BindingUserId[]): Promise<void>;
    readonly identityKeys: { readonly ed25519: { toBase64(): string }; readonly curve25519: { toBase64(): string } };
}

export interface HybridDecrypted {
    readonly decrypted: { readonly event: string; readonly sender: BindingUserId; readonly senderDevice: BindingUserId | undefined };
    readonly algorithm: string;
    readonly trust: string;
    readonly shieldStrict: { readonly color: string; readonly code: string | null; readonly message: string | null };
    readonly shieldLax: { readonly color: string; readonly code: string | null; readonly message: string | null };
    readonly sessionId: string;
    readonly messageIndex: number;
}

/** The binding module: the classes and functions this package calls. */
export interface HybridBinding {
    initAsync?(): Promise<void>;
    readonly OlmMachine: { initialize(user: BindingUserId, device: BindingUserId, storeName?: string, passphrase?: string): Promise<BindingMachine> };
    readonly UserId: new (id: string) => BindingUserId;
    readonly DeviceId: new (id: string) => BindingUserId;
    readonly RoomId: new (id: string) => BindingRoomId;
    /**
     * The real constructor takes only the binding's own `UserId` objects,
     * which no structural type here can name (a constructor's parameters are
     * checked strictly, so `BindingUserId[]` would not fit it). WasmCore
     * passes the ids it made with `UserId` (src/wasm/core.ts,
     * receiveSyncChanges). test/consumer pins the real constructor's
     * parameters, and our own identity's requestVerification's, so a change
     * in the binding fails verify.sh.
     */
    readonly DeviceLists: new (changed?: never[], left?: never[]) => unknown;
    readonly EncryptionSettings: new () => { algorithm: unknown; rotationPeriod: bigint; rotationPeriodMessages: bigint };
    readonly DecryptionSettings: new (trust: number) => unknown;
    readonly RequestType: { readonly [name: string]: number | string };
    readonly ProcessedToDeviceEventType: { readonly [name: string]: number | string };
    readonly VerificationMethod: { readonly SasV1: number; readonly QrCodeScanV1: number; readonly QrCodeShowV1: number; readonly ReciprocateV1: number };
    readonly QrState: { readonly [name: string]: number | string };
    readonly QrCodeScan: { fromBytes(bytes: Uint8ClampedArray): unknown };
    readonly VerificationRequestPhase: { readonly [name: string]: number | string };
    readonly TrustRequirement: { readonly Untrusted: number };
    hybridModuleHealthy(): boolean;
    hybridPrekeyHealth(machine: BindingMachine): Promise<{ needsRetirement: boolean; waitingForUpload: boolean; waitingReports: number; rotationHeldBack: string | null; lastError: string | null }>;
    hybridRetireAfterRestore(machine: BindingMachine, options?: { force?: boolean }): Promise<void>;
    hybridRoomAlgorithm(): string;
    hybridEncryptionAlgorithm(): unknown;
    hybridSetRoomEncryption(
        machine: BindingMachine,
        roomId: string,
        options?: { onlyAllowTrustedDevices?: boolean; encryptStateEvents?: boolean; sessionRotationPeriodMs?: number; sessionRotationPeriodMessages?: number },
    ): Promise<void>;
    hybridGetRoomEncryption(
        machine: BindingMachine,
        roomId: string,
    ): Promise<{ algorithm: string; onlyAllowTrustedDevices: boolean; encryptStateEvents: boolean; sessionRotationPeriodMs: number | null; sessionRotationPeriodMessages: number | null } | undefined>;
    encryptRoomEventChecked(machine: BindingMachine, roomId: string, type: string, content: string): Promise<string>;
    decryptRoomEventChecked(machine: BindingMachine, event: string, roomId: string, settings: unknown): Promise<HybridDecrypted>;
}

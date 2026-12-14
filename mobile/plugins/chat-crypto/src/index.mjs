// Pure ESM Capacitor facade for the local native SQLite hybrid chat crypto
// plugin. Zero Node imports and zero WebAssembly fallbacks: if the native
// plugin is unavailable, every operation fails closed.

export const HYBRID_ROOM_ALGORITHM = "x.megolm.v1.aes-sha2.olm-mlkem768";

export class ChatCryptoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ChatCryptoError";
    this.code = code;
  }
}

function requireNonEmptyString(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new ChatCryptoError("invalid_argument", `${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeEncryptArgs(inputOrRoomId, maybeType, maybeContent) {
  if (typeof inputOrRoomId === "object" && inputOrRoomId !== null) {
    return {
      roomId: requireNonEmptyString(inputOrRoomId.roomId, "roomId"),
      type: requireNonEmptyString(inputOrRoomId.type, "type"),
      content: inputOrRoomId.content,
    };
  }
  return {
    roomId: requireNonEmptyString(inputOrRoomId, "roomId"),
    type: requireNonEmptyString(maybeType, "type"),
    content: maybeContent,
  };
}

function normalizeDecryptArgs(inputOrRoomId, maybeEvent) {
  if (typeof inputOrRoomId === "object" && inputOrRoomId !== null) {
    return {
      roomId: requireNonEmptyString(inputOrRoomId.roomId, "roomId"),
      event: inputOrRoomId.event,
    };
  }
  return {
    roomId: requireNonEmptyString(inputOrRoomId, "roomId"),
    event: maybeEvent,
  };
}

/**
 * Resolves the Capacitor `ChatCrypto` native plugin. Fails closed if missing;
 * never falls back to browser WebAssembly crypto.
 */
export function resolveChatCryptoPlugin(globalObj = globalThis) {
  const plugin = globalObj?.Capacitor?.Plugins?.ChatCrypto;
  if (!plugin || typeof plugin.open !== "function") {
    throw new ChatCryptoError(
      "native_crypto_unavailable",
      "Native ChatCrypto plugin is unavailable. Browser WebAssembly crypto fallback is disabled.",
    );
  }
  return plugin;
}

/**
 * Builds a content-free Matrix HTTP pusher configuration using `event_id_only`.
 * Refuses non-HTTPS gateway URLs (except loopback HTTP when opted in) and
 * never includes message content or sender metadata.
 */
export function buildEventIdOnlyPusherConfig({ gatewayUrl, appId, pushkey, allowLoopbackHttp = false }) {
  const rawUrl = requireNonEmptyString(gatewayUrl, "gatewayUrl");
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ChatCryptoError("invalid_argument", "gatewayUrl must be a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new ChatCryptoError("invalid_argument", "gatewayUrl must not contain credentials");
  }
  const isLoopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(allowLoopbackHttp && parsed.protocol === "http:" && isLoopback)) {
    throw new ChatCryptoError("invalid_argument", "gatewayUrl must use https://");
  }
  const normalizedAppId = requireNonEmptyString(appId, "appId");
  const normalizedPushkey = requireNonEmptyString(pushkey, "pushkey");
  const normalizedUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}${parsed.pathname === "/" ? "/_matrix/push/v1/notify" : ""}`;

  return {
    kind: "http",
    app_id: normalizedAppId,
    pushkey: normalizedPushkey,
    data: {
      url: parsed.pathname === "/" ? `${parsed.origin}/_matrix/push/v1/notify` : normalizedUrl,
      format: "event_id_only",
    },
  };
}

/**
 * Native SQLite hybrid crypto port backed by Capacitor's `ChatCrypto` plugin.
 */
export class NativeChatCrypto {
  #plugin;
  #globalObj;

  constructor({ plugin = null, globalObj = globalThis } = {}) {
    this.#plugin = plugin;
    this.#globalObj = globalObj;
  }

  #getPlugin() {
    if (this.#plugin) return this.#plugin;
    return resolveChatCryptoPlugin(this.#globalObj);
  }

  async #call(method, payload = {}) {
    const plugin = this.#getPlugin();
    const fn = plugin[method];
    if (typeof fn !== "function") {
      throw new ChatCryptoError(
        "native_crypto_unavailable",
        `Native ChatCrypto plugin does not implement ${method}.`,
      );
    }
    return fn.call(plugin, payload);
  }

  async open({ userId, deviceId, storeName, passphrase, appGroupId = null, mode = "full" }) {
    return this.#call("open", {
      userId: requireNonEmptyString(userId, "userId"),
      deviceId: requireNonEmptyString(deviceId, "deviceId"),
      storeName: requireNonEmptyString(storeName, "storeName"),
      passphrase: requireNonEmptyString(passphrase, "passphrase"),
      appGroupId,
      mode: mode === "decrypt-only" ? "decrypt-only" : "full",
    });
  }

  async kvGet(key) {
    return this.#call("kvGet", { key: requireNonEmptyString(key, "key") });
  }

  async kvSet(key, value) {
    if (typeof value !== "string") {
      throw new ChatCryptoError("invalid_argument", "value must be a string");
    }
    return this.#call("kvSet", { key: requireNonEmptyString(key, "key"), value });
  }

  async kvDelete(key) {
    return this.#call("kvDelete", { key: requireNonEmptyString(key, "key") });
  }

  async kvClear() {
    return this.#call("kvClear", {});
  }

  async identity(userId) {
    return this.#call("identity", { userId: requireNonEmptyString(userId, "userId") });
  }

  async devices(userId) {
    return this.#call("devices", { userId: requireNonEmptyString(userId, "userId") });
  }

  async setRoomEncryption(roomId, content) {
    const id = requireNonEmptyString(roomId, "roomId");
    if (!content || content.algorithm !== HYBRID_ROOM_ALGORITHM) {
      throw new ChatCryptoError(
        "room_unsupported",
        `Only ${HYBRID_ROOM_ALGORITHM} room encryption is permitted.`,
      );
    }
    return this.#call("setRoomEncryption", { roomId: id, content });
  }

  async shareRoomKey(roomId, members, settings = { algorithm: HYBRID_ROOM_ALGORITHM }) {
    const id = requireNonEmptyString(roomId, "roomId");
    if (!Array.isArray(members)) {
      throw new ChatCryptoError("invalid_argument", "members must be an array");
    }
    if (settings?.algorithm && settings.algorithm !== HYBRID_ROOM_ALGORITHM) {
      throw new ChatCryptoError(
        "room_unsupported",
        `Only ${HYBRID_ROOM_ALGORITHM} room key sharing is permitted.`,
      );
    }
    return this.#call("shareRoomKey", { roomId: id, members, settings });
  }

  async discardRoomKey(roomId) {
    return this.#call("discardRoomKey", { roomId: requireNonEmptyString(roomId, "roomId") });
  }

  async encryptRoomEvent(inputOrRoomId, maybeType, maybeContent) {
    const { roomId, type, content } = normalizeEncryptArgs(inputOrRoomId, maybeType, maybeContent);
    if (!content || typeof content !== "object" || Array.isArray(content)) {
      throw new ChatCryptoError("invalid_argument", "content must be a plain object");
    }
    return this.#call("encryptRoomEvent", { roomId, type, content });
  }

  async decryptRoomEvent(inputOrRoomId, maybeEvent) {
    const { roomId, event } = normalizeDecryptArgs(inputOrRoomId, maybeEvent);
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      throw new ChatCryptoError("invalid_argument", "event must be a plain object");
    }
    return this.#call("decryptRoomEvent", { roomId, event });
  }

  async receiveSyncChanges(syncInput) {
    if (!syncInput || typeof syncInput !== "object") {
      throw new ChatCryptoError("invalid_argument", "syncInput must be an object");
    }
    return this.#call("receiveSyncChanges", syncInput);
  }

  async outgoingRequests() {
    return this.#call("outgoingRequests", {});
  }

  async markRequestAsSent(id, kind, responseBody) {
    return this.#call("markRequestAsSent", {
      id: requireNonEmptyString(id, "id"),
      kind: requireNonEmptyString(kind, "kind"),
      responseBody: typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody ?? {}),
    });
  }

  async bootstrapCrossSigning(options = {}) {
    if (options && options.reset !== undefined && options.reset !== false) {
      throw new ChatCryptoError(
        "cross_signing_reset_forbidden",
        "bootstrapCrossSigning strictly forbids reset: true.",
      );
    }
    return this.#call("bootstrapCrossSigning", { reset: false });
  }

  async prekeyHealth() {
    return this.#call("prekeyHealth", {});
  }

  async retireAfterRestore({ afterKnownRestore = false } = {}) {
    return this.#call("retireAfterRestore", { afterKnownRestore: Boolean(afterKnownRestore) });
  }

  async destroyStore(storeName) {
    return this.#call("destroyStore", { storeName: requireNonEmptyString(storeName, "storeName") });
  }

  async close() {
    return this.#call("close", {});
  }
}

export function createChatCrypto(options = {}) {
  return new NativeChatCrypto(options);
}

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  buildEventIdOnlyPusherConfig,
  ChatCryptoError,
  createChatCrypto,
  HYBRID_ROOM_ALGORITHM,
  NativeChatCrypto,
  resolveChatCryptoPlugin,
} from "../plugins/chat-crypto/src/index.mjs";
import {
  clearSavedOrgServerUrl,
  normalizeOrgServerUrl,
  ORG_SERVER_STORAGE_KEY,
  readSavedOrgServerUrl,
  resolveNativeChatCrypto,
  saveOrgServerUrl,
} from "../www/server-select.mjs";

const MOBILE_ROOT = path.resolve(new URL("..", import.meta.url).pathname);

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".build", "build", ".gradle"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test("normalizeOrgServerUrl accepts HTTPS URLs and strips trailing slashes, queries, and fragments", () => {
  assert.equal(normalizeOrgServerUrl("https://chat.acme.org"), "https://chat.acme.org");
  assert.equal(normalizeOrgServerUrl("  https://chat.acme.org///  "), "https://chat.acme.org");
  assert.equal(normalizeOrgServerUrl("https://chat.acme.org:8443/team/?foo=1#bar"), "https://chat.acme.org:8443/team");
});

test("normalizeOrgServerUrl refuses remote HTTP, non-http(s) schemes, credentials, and malformed inputs", () => {
  for (const bad of [
    "",
    "   ",
    null,
    undefined,
    "not a url",
    "https://chat.acme.org/has space",
    "http://chat.acme.org",
    "http://192.0.2.10:8080",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "file:///etc/passwd",
    "ftp://chat.acme.org",
    "https://alice:secret@chat.acme.org",
    "https://alice@chat.acme.org",
  ]) {
    assert.throws(() => normalizeOrgServerUrl(bad), `expected refusal for ${String(bad)}`);
    assert.throws(() => normalizeOrgServerUrl(bad, { allowLoopbackHttp: true }), `expected refusal with loopback for ${String(bad)}`);
  }
});

test("normalizeOrgServerUrl permits loopback HTTP only when explicitly opted in", () => {
  for (const loopback of ["http://localhost:3000/", "http://127.0.0.1:8080/path?x=1#h", "http://[::1]:8008/"]) {
    assert.throws(() => normalizeOrgServerUrl(loopback), /https/);
    const normalized = normalizeOrgServerUrl(loopback, { allowLoopbackHttp: true });
    assert.ok(normalized.startsWith("http://"));
    assert.ok(!normalized.endsWith("/") && !normalized.includes("?") && !normalized.includes("#"));
  }
});

test("saved organisation server persistence never defaults to choir-ip.com and supports Preferences + localStorage", async () => {
  const mem = new Map();
  const storage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
    removeItem: (k) => mem.delete(k),
  };
  const prefMap = new Map();
  const preferences = {
    get: async ({ key }) => ({ value: prefMap.get(key) ?? null }),
    set: async ({ key, value }) => {
      prefMap.set(key, value);
    },
    remove: async ({ key }) => {
      prefMap.delete(key);
    },
  };

  assert.equal(await readSavedOrgServerUrl({ storage, preferences }), null);

  const saved = await saveOrgServerUrl("https://matrix.example.org/", { storage, preferences });
  assert.equal(saved, "https://matrix.example.org");
  assert.equal(mem.get(ORG_SERVER_STORAGE_KEY), "https://matrix.example.org");
  assert.equal(prefMap.get(ORG_SERVER_STORAGE_KEY), "https://matrix.example.org");
  assert.equal(await readSavedOrgServerUrl({ storage, preferences }), "https://matrix.example.org");

  // Tampered stored value fails validation and returns null instead of falling back.
  prefMap.set(ORG_SERVER_STORAGE_KEY, "javascript:alert(1)");
  assert.equal(await readSavedOrgServerUrl({ storage, preferences }), null);

  await clearSavedOrgServerUrl({ storage, preferences });
  assert.equal(await readSavedOrgServerUrl({ storage, preferences }), null);
});

test("resolveNativeChatCrypto fails closed when native plugin is missing", () => {
  assert.throws(() => resolveNativeChatCrypto({}), /Native chat cryptography is unavailable/);
  assert.throws(() => resolveNativeChatCrypto({ Capacitor: { Plugins: {} } }), /Native chat cryptography is unavailable/);
  const mockPlugin = { open: async () => ({}) };
  assert.equal(resolveNativeChatCrypto({ Capacitor: { Plugins: { ChatCrypto: mockPlugin } } }), mockPlugin);
});

test("D-MOBILE-STORE invariant: zero WASM crypto references in mobile/www or mobile/plugins/chat-crypto", () => {
  const forbidden = [/\.wasm\b/i, /\bWasmCrypto\b/, /\bwasm-binding\b/, /matrix_sdk_crypto_wasm/];
  const files = [
    ...walkFiles(path.join(MOBILE_ROOT, "www")),
    ...walkFiles(path.join(MOBILE_ROOT, "plugins/chat-crypto")),
  ];
  assert.ok(files.length > 0);
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const pattern of forbidden) {
      assert.doesNotMatch(content, pattern, `${path.relative(MOBILE_ROOT, file)} must not reference ${pattern}`);
    }
  }
});

test("self-hosting posture: zero hardcoded choir-ip.com or quantum claims in mobile shell", () => {
  const files = [
    path.join(MOBILE_ROOT, "capacitor.config.ts"),
    path.join(MOBILE_ROOT, "scripts/write-www.mjs"),
    ...walkFiles(path.join(MOBILE_ROOT, "www")).filter((f) => path.basename(f) !== "server.js"),
    ...walkFiles(path.join(MOBILE_ROOT, "ios-extensions")),
    ...walkFiles(path.join(MOBILE_ROOT, "plugins/chat-crypto")),
  ];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    assert.doesNotMatch(content, /choir-ip\.com/i, `${path.relative(MOBILE_ROOT, file)} must not default to choir-ip.com`);
    assert.doesNotMatch(content, /post-quantum|\bquantum\b/i, `${path.relative(MOBILE_ROOT, file)} must not mention quantum`);
  }
});

test("@mike/chat-crypto fails closed without native plugin and never falls back to WASM", async () => {
  assert.throws(() => resolveChatCryptoPlugin({}), (err) => err instanceof ChatCryptoError && err.code === "native_crypto_unavailable");
  const crypto = createChatCrypto({ globalObj: {} });
  await assert.rejects(
    () => crypto.open({ userId: "@a:ex.org", deviceId: "DEV1", storeName: "store1", passphrase: "secret" }),
    (err) => err instanceof ChatCryptoError && err.code === "native_crypto_unavailable",
  );
});

test("@mike/chat-crypto exposes CryptoPort methods, enforces reset:false, and refuses non-hybrid room algorithms", async () => {
  const calls = [];
  const methods = [
    "open",
    "kvGet",
    "kvSet",
    "kvDelete",
    "kvClear",
    "identity",
    "devices",
    "setRoomEncryption",
    "shareRoomKey",
    "discardRoomKey",
    "encryptRoomEvent",
    "decryptRoomEvent",
    "receiveSyncChanges",
    "outgoingRequests",
    "markRequestAsSent",
    "bootstrapCrossSigning",
    "prekeyHealth",
    "retireAfterRestore",
    "destroyStore",
    "close",
  ];
  const mockPlugin = Object.fromEntries(
    methods.map((name) => [
      name,
      async (args) => {
        calls.push([name, args]);
        return { ok: true, method: name };
      },
    ]),
  );

  const client = new NativeChatCrypto({ plugin: mockPlugin });
  await client.open({ userId: "@a:ex.org", deviceId: "DEV1", storeName: "s1", passphrase: "p1" });
  await client.kvSet("k", "v");
  await client.kvGet("k");
  await client.kvDelete("k");
  await client.kvClear();
  await client.identity("@a:ex.org");
  await client.devices("@a:ex.org");
  await client.setRoomEncryption("!r:ex.org", { algorithm: HYBRID_ROOM_ALGORITHM });
  await client.shareRoomKey("!r:ex.org", ["@b:ex.org"], { algorithm: HYBRID_ROOM_ALGORITHM });
  await client.discardRoomKey("!r:ex.org");
  await client.encryptRoomEvent("!r:ex.org", "m.room.message", { body: "hi" });
  await client.decryptRoomEvent("!r:ex.org", { event_id: "$1", sender: "@b:ex.org" });
  await client.receiveSyncChanges({ toDevice: [], changed: [], left: [], counts: {} });
  await client.outgoingRequests();
  await client.markRequestAsSent("req1", "keys-upload", "{}");
  await client.bootstrapCrossSigning();
  await client.bootstrapCrossSigning({ reset: false });
  await client.prekeyHealth();
  await client.retireAfterRestore({ afterKnownRestore: false });
  await client.destroyStore("s1");
  await client.close();

  assert.equal(calls.length, 21);
  assert.deepEqual(
    calls.find(([name]) => name === "bootstrapCrossSigning")?.[1],
    { reset: false },
  );

  await assert.rejects(
    () => client.bootstrapCrossSigning({ reset: true }),
    (err) => err instanceof ChatCryptoError && err.code === "cross_signing_reset_forbidden",
  );
  await assert.rejects(
    () => client.setRoomEncryption("!r:ex.org", { algorithm: "m.megolm.v1.aes-sha2" }),
    (err) => err instanceof ChatCryptoError && err.code === "room_unsupported",
  );
  await assert.rejects(
    () => client.shareRoomKey("!r:ex.org", ["@b:ex.org"], { algorithm: "m.megolm.v1.aes-sha2" }),
    (err) => err instanceof ChatCryptoError && err.code === "room_unsupported",
  );
});

test("buildEventIdOnlyPusherConfig builds content-free event_id_only pusher config", () => {
  const cfg = buildEventIdOnlyPusherConfig({
    gatewayUrl: "https://push.example.org/",
    appId: "news.choir.scripta.ios",
    pushkey: "apns-token-123",
  });
  assert.deepEqual(cfg, {
    kind: "http",
    app_id: "news.choir.scripta.ios",
    pushkey: "apns-token-123",
    data: {
      url: "https://push.example.org/_matrix/push/v1/notify",
      format: "event_id_only",
    },
  });
  assert.equal("default_payload" in cfg.data, false);
  assert.throws(() =>
    buildEventIdOnlyPusherConfig({
      gatewayUrl: "http://push.example.org/_matrix/push/v1/notify",
      appId: "a",
      pushkey: "k",
    }),
  );
  assert.throws(() =>
    buildEventIdOnlyPusherConfig({
      gatewayUrl: "https://user:pass@push.example.org/_matrix/push/v1/notify",
      appId: "a",
      pushkey: "k",
    }),
  );
});

test("iOS NotificationService and Android ContentFreePushHandler are read-only and name-free", () => {
  const nseSwift = readFileSync(
    path.join(MOBILE_ROOT, "ios-extensions/NotificationService/NotificationService.swift"),
    "utf8",
  );
  assert.match(nseSwift, /UNNotificationServiceExtension/);
  assert.match(nseSwift, /hybridNseDecryptRoomEvent/);
  assert.match(nseSwift, /"New message"/);
  assert.match(nseSwift, /serviceExtensionTimeWillExpire/);
  // Must remain strictly decrypt-only (strip comments before checking forbidden call sites).
  const nseCode = nseSwift.replace(/\/\/.*$/gm, "");
  for (const forbidden of ["receiveSyncChanges", "outgoingRequests", "markRequestAsSent", "shareRoomKey"]) {
    assert.equal(nseCode.includes(forbidden), false, `NSE code must not call ${forbidden}`);
  }

  const pushJava = readFileSync(
    path.join(MOBILE_ROOT, "plugins/chat-crypto/android/src/main/java/news/choir/chatcrypto/ContentFreePushHandler.java"),
    "utf8",
  );
  assert.match(pushJava, /"event_id"/);
  assert.match(pushJava, /"room_id"/);
  assert.match(pushJava, /"unread_count"/);
  assert.match(pushJava, /"New message"/);
  assert.match(pushJava, /getNoBackupFilesDir/);

  const pluginJava = readFileSync(
    path.join(MOBILE_ROOT, "plugins/chat-crypto/android/src/main/java/news/choir/chatcrypto/ChatCryptoPlugin.java"),
    "utf8",
  );
  assert.match(pluginJava, /x\.megolm\.v1\.aes-sha2\.olm-mlkem768/);
  assert.match(pluginJava, /cross_signing_reset_forbidden/);
  assert.match(pluginJava, /native_crypto_unavailable/);
  assert.match(pluginJava, /getNoBackupFilesDir/);

  const pluginSwift = readFileSync(
    path.join(MOBILE_ROOT, "plugins/chat-crypto/ios/Sources/ChatCryptoPlugin/ChatCryptoPlugin.swift"),
    "utf8",
  );
  assert.match(pluginSwift, /isExcludedFromBackup = true/);
  assert.match(pluginSwift, /containerURL\(forSecurityApplicationGroupIdentifier:/);
  assert.match(pluginSwift, /native_crypto_unavailable/);

  const manifestXml = readFileSync(
    path.join(MOBILE_ROOT, "plugins/chat-crypto/android/src/main/AndroidManifest.xml"),
    "utf8",
  );
  assert.doesNotMatch(manifestXml, /scripta|mike/i);
});

test("@mike/chat-crypto SwiftPM manifest and Android Gradle module match Capacitor 8 template conventions", () => {
  const packageSwift = readFileSync(path.join(MOBILE_ROOT, "plugins/chat-crypto/Package.swift"), "utf8");
  assert.match(packageSwift, /let package = Package\(\s*name: "MikeChatCrypto"/);
  assert.match(packageSwift, /\.library\(\s*name: "MikeChatCrypto",\s*targets: \["ChatCryptoPlugin"\]\)/);

  const buildGradle = readFileSync(path.join(MOBILE_ROOT, "plugins/chat-crypto/android/build.gradle"), "utf8");
  assert.match(buildGradle, /apply plugin: 'com\.android\.library'/);
  assert.doesNotMatch(buildGradle, /kotlin-android/);
  assert.doesNotMatch(buildGradle, /kotlinOptions/);

  assert.equal(
    existsSync(path.join(MOBILE_ROOT, "plugins/chat-crypto/android/src/main/java/news/choir/chatcrypto/ChatCryptoPlugin.kt")),
    false,
  );
  assert.equal(
    existsSync(path.join(MOBILE_ROOT, "plugins/chat-crypto/android/src/main/java/news/choir/chatcrypto/ContentFreePushHandler.kt")),
    false,
  );
});

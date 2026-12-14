import Foundation
import HybridCryptoFFI

func fail(_ message: String) -> Never {
    fputs("swift_probe FAIL: \(message)\n", stderr)
    exit(1)
}

let fm = FileManager.default
let tempRoot = fm.temporaryDirectory.appendingPathComponent("hybrid-ffi-swift-probe-\(UUID().uuidString)")
let storeDir = tempRoot.appendingPathComponent("store").path

defer {
    try? fm.removeItem(at: tempRoot)
}

let alg = hybridRoomAlgorithm()
print("room algorithm: \(alg)")
guard alg == "x.megolm.v1.aes-sha2.olm-mlkem768" else {
    fail("unexpected room algorithm: \(alg)")
}

// 1. NSE decrypt on an uninitialized store must fail closed with StoreNotReady
do {
    _ = try hybridNseDecryptRoomEvent(
        storeDir: storeDir,
        userId: "@alice:home.test",
        deviceId: "SWIFTP1",
        passphrase: "probe-passphrase",
        roomId: "!room:home.test",
        eventJson: "{}"
    )
    fail("expected StoreNotReady on uninitialized store")
} catch FfiCryptoError.StoreNotReady {
    print("nse uninitialized store: StoreNotReady")
} catch {
    fail("unexpected error on uninitialized NSE store: \(error)")
}

guard !fm.fileExists(atPath: storeDir) else {
    fail("uninitialized NSE probe created store directory")
}

// 2. Open client and exercise identity, KV, room settings, and checked encrypt
let client = try HybridCryptoClient.open(
    storeDir: storeDir,
    userId: "@alice:home.test",
    deviceId: "SWIFTP1",
    passphrase: "probe-passphrase"
)
let identity1 = try client.identityJson()
let health = try client.prekeyHealthJson()
let requests = try client.outgoingRequestsJson()
print("identity: \(identity1)")
print("health: \(health)")
print("outgoing requests json len: \(requests.count)")

try client.kvSet(key: "swift:probe", value: Data("ok".utf8))
guard let kvVal = try client.kvGet(key: "swift:probe"), String(data: kvVal, encoding: .utf8) == "ok" else {
    fail("kvGet mismatch")
}

let roomId = "!probe:home.test"
do {
    _ = try client.encryptRoomEvent(roomId: roomId, eventType: "m.room.message", contentJson: "{\"body\":\"hi\"}")
    fail("expected UnencryptedRoom before setRoomEncryption")
} catch FfiCryptoError.UnencryptedRoom {
    print("encrypt before setRoomEncryption: UnencryptedRoom")
} catch {
    fail("unexpected error before setRoomEncryption: \(error)")
}

try client.setRoomEncryption(roomId: roomId, optionsJson: nil)
guard let settings = try client.getRoomEncryptionJson(roomId: roomId), settings.contains(alg) else {
    fail("getRoomEncryptionJson did not return hybrid algorithm")
}
print("room settings: \(settings)")

do {
    _ = try client.encryptRoomEvent(roomId: roomId, eventType: "m.room.message", contentJson: "{\"body\":\"hi\"}")
    fail("expected UnsharedRoom before shareRoomKey")
} catch FfiCryptoError.UnsharedRoom {
    print("encrypt without share: UnsharedRoom")
} catch {
    fail("unexpected error without share: \(error)")
}

try client.close()
do {
    _ = try client.identityJson()
    fail("expected Closed after close()")
} catch FfiCryptoError.Closed {
    print("after close: Closed")
}

// 3. Wrong passphrase rejected, right passphrase restores same identity
do {
    _ = try HybridCryptoClient.open(
        storeDir: storeDir,
        userId: "@alice:home.test",
        deviceId: "SWIFTP1",
        passphrase: "wrong-passphrase"
    )
    fail("expected WrongPassphrase")
} catch FfiCryptoError.WrongPassphrase {
    print("wrong passphrase: WrongPassphrase")
}

let reopened = try HybridCryptoClient.open(
    storeDir: storeDir,
    userId: "@alice:home.test",
    deviceId: "SWIFTP1",
    passphrase: "probe-passphrase"
)
let identity2 = try reopened.identityJson()
guard identity1 == identity2 else {
    fail("identity mismatch across reopen")
}
try reopened.close()

try hybridDestroyStore(storeDir: storeDir)
guard !fm.fileExists(atPath: storeDir) else {
    fail("destroyStore did not remove store directory")
}

print("swift_probe OK")

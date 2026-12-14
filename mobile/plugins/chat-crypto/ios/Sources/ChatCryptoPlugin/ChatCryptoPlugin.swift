import Capacitor
import Foundation

#if canImport(HybridCryptoFFI)
import HybridCryptoFFI
#endif

/// Native SQLite hybrid chat cryptography plugin for iOS.
///
/// Opens the single shared store inside the App Group container so the main
/// application and the Notification Service Extension share one SQLite store.
/// Fails closed if `HybridCryptoFFI` is not linked; never falls back to WebAssembly
/// or classical Olm/Megolm, never allows cross-signing reset, and never logs
/// passphrases or decrypted plaintext.
@objc(ChatCryptoPlugin)
public class ChatCryptoPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ChatCryptoPlugin"
    public let jsName = "ChatCrypto"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "kvGet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "kvSet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "kvDelete", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "kvClear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "identity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "devices", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRoomEncryption", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareRoomKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "discardRoomKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "encryptRoomEvent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "decryptRoomEvent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "receiveSyncChanges", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "outgoingRequests", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "markRequestAsSent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bootstrapCrossSigning", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prekeyHealth", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "retireAfterRestore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "destroyStore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
    ]

    private static let hybridRoomAlgorithm = "x.megolm.v1.aes-sha2.olm-mlkem768"
    private let queue = DispatchQueue(label: "news.choir.chatcrypto.store", qos: .userInitiated)

    /// Resolves and prepares the shared App Group SQLite store directory,
    /// marking it excluded from iCloud/Finder backups.
    static func sharedStoreDirectory(storeName: String, explicitAppGroupId: String? = nil) throws -> URL {
        let trimmedStore = storeName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedStore.isEmpty,
              !trimmedStore.contains("/"),
              !trimmedStore.contains("\\"),
              !trimmedStore.contains("..") else {
            throw NSError(domain: "ChatCrypto", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid store name."])
        }
        let bundleId = Bundle.main.bundleIdentifier ?? "news.choir.scripta"
        let groupId = (explicitAppGroupId?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? "group.\(bundleId)"
        guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupId) else {
            throw NSError(domain: "ChatCrypto", code: 2, userInfo: [NSLocalizedDescriptionKey: "App Group container unavailable."])
        }
        let storeRoot = container
            .appendingPathComponent("chat-crypto", isDirectory: true)
            .appendingPathComponent(trimmedStore, isDirectory: true)
        try FileManager.default.createDirectory(at: storeRoot, withIntermediateDirectories: true)

        var protectedUrl = storeRoot
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try protectedUrl.setResourceValues(values)
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: storeRoot.path
        )
        return storeRoot
    }

    private func rejectUnavailable(_ call: CAPPluginCall) {
        call.reject("Native hybrid crypto library is not linked.", "native_crypto_unavailable")
    }

    @objc func open(_ call: CAPPluginCall) {
        guard let userId = call.getString("userId"), !userId.isEmpty,
              let deviceId = call.getString("deviceId"), !deviceId.isEmpty,
              let storeName = call.getString("storeName"), !storeName.isEmpty,
              let passphrase = call.getString("passphrase"), !passphrase.isEmpty else {
            call.reject("Missing required store parameters.", "invalid_argument")
            return
        }
        let explicitGroupId = call.getString("appGroupId")
        queue.async {
            do {
                let storeDir = try Self.sharedStoreDirectory(storeName: storeName, explicitAppGroupId: explicitGroupId)
                #if canImport(HybridCryptoFFI)
                _ = storeDir
                // HybridCryptoFFI native SQLite open bridge runs here once xcframework is linked.
                self.rejectUnavailable(call)
                #else
                _ = storeDir
                self.rejectUnavailable(call)
                #endif
            } catch {
                call.reject("Could not prepare shared crypto store.", "store_unavailable")
            }
        }
    }

    @objc func kvGet(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func kvSet(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func kvDelete(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func kvClear(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func identity(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func devices(_ call: CAPPluginCall) { rejectUnavailable(call) }

    @objc func setRoomEncryption(_ call: CAPPluginCall) {
        let content = call.getObject("content")
        let algorithm = content?["algorithm"] as? String
        guard algorithm == Self.hybridRoomAlgorithm else {
            call.reject("Unsupported room encryption algorithm.", "room_unsupported")
            return
        }
        rejectUnavailable(call)
    }

    @objc func shareRoomKey(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func discardRoomKey(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func encryptRoomEvent(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func decryptRoomEvent(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func receiveSyncChanges(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func outgoingRequests(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func markRequestAsSent(_ call: CAPPluginCall) { rejectUnavailable(call) }

    @objc func bootstrapCrossSigning(_ call: CAPPluginCall) {
        if call.getBool("reset") == true {
            call.reject("Cross-signing reset is forbidden.", "cross_signing_reset_forbidden")
            return
        }
        rejectUnavailable(call)
    }

    @objc func prekeyHealth(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func retireAfterRestore(_ call: CAPPluginCall) { rejectUnavailable(call) }
    @objc func destroyStore(_ call: CAPPluginCall) { rejectUnavailable(call) }

    @objc func close(_ call: CAPPluginCall) {
        #if canImport(HybridCryptoFFI)
        call.resolve()
        #else
        rejectUnavailable(call)
        #endif
    }
}

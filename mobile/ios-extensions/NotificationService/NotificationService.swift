import Foundation
import UserNotifications

#if canImport(HybridCryptoFFI)
import HybridCryptoFFI
#endif

/// Content-free Notification Service Extension for iOS.
///
/// Extracts ONLY `event_id` and `room_id` from the incoming push payload,
/// attempts strictly read-only / decrypt-only decryption against the shared
/// App Group SQLite crypto store (`hybridNseDecryptRoomEvent`), and on any error
/// or expiration delivers the harmless `"New message"` fallback with zero
/// leaked metadata. Never runs sync, never claims or shares keys, and never
/// writes message content to logs.
final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?
    private let lock = NSLock()
    private var delivered = false

    private static let fallbackText = "New message"
    private static let maxIdentifierLength = 255

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        self.contentHandler = contentHandler
        let attempt = (request.content.mutableCopy() as? UNMutableNotificationContent)
            ?? UNMutableNotificationContent()
        self.bestAttemptContent = attempt

        guard let target = Self.extractPushTarget(from: request.content.userInfo) else {
            deliverFallback()
            return
        }

        // Strict read-only / decrypt-only path: never calls receiveSyncChanges,
        // outgoingRequests, markRequestAsSent, or shareRoomKey.
        decryptAndDeliver(eventId: target.eventId, roomId: target.roomId)
    }

    override func serviceExtensionTimeWillExpire() {
        deliverFallback()
    }

    static func extractPushTarget(from userInfo: [AnyHashable: Any]) -> (eventId: String, roomId: String)? {
        guard let eventId = (userInfo["event_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              let roomId = (userInfo["room_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              isValidEventId(eventId),
              isValidRoomId(roomId) else {
            return nil
        }
        return (eventId, roomId)
    }

    static func isValidEventId(_ value: String) -> Bool {
        guard value.hasPrefix("$"),
              value.count >= 2,
              value.count <= maxIdentifierLength else {
            return false
        }
        return !value.unicodeScalars.contains {
            CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0)
        }
    }

    static func isValidRoomId(_ value: String) -> Bool {
        guard value.hasPrefix("!"),
              value.contains(":"),
              value.count >= 4,
              value.count <= maxIdentifierLength else {
            return false
        }
        return !value.unicodeScalars.contains {
            CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0)
        }
    }

    private static func appGroupIdentifier() -> String {
        let bundleId = Bundle.main.bundleIdentifier ?? "news.choir.scripta"
        let hostBundleId = bundleId.hasSuffix(".NotificationService")
            ? String(bundleId.dropLast(".NotificationService".count))
            : bundleId
        return "group.\(hostBundleId)"
    }

    private func decryptAndDeliver(eventId: String, roomId: String) {
        let groupId = Self.appGroupIdentifier()
        guard let containerURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupId) else {
            deliverFallback()
            return
        }
        let storeRoot = containerURL.appendingPathComponent("chat-crypto", isDirectory: true)
        guard FileManager.default.fileExists(atPath: storeRoot.path) else {
            // StoreNotReady: main app has not created the shared SQLite store yet.
            deliverFallback()
            return
        }

        #if canImport(HybridCryptoFFI)
        do {
            // Strictly decrypt-only call; fails closed on StoreNotReady,
            // MissingKey, missing session/token, or timeout.
            _ = try hybridNseDecryptRoomEvent(
                storeRootPath: storeRoot.path,
                roomId: roomId,
                eventId: eventId
            )
            deliverFallback()
        } catch {
            deliverFallback()
        }
        #else
        _ = (eventId, roomId)
        deliverFallback()
        #endif
    }

    private func deliverFallback() {
        lock.lock()
        guard !delivered, let handler = contentHandler else {
            lock.unlock()
            return
        }
        delivered = true
        let content = bestAttemptContent ?? UNMutableNotificationContent()
        content.title = Self.fallbackText
        content.body = Self.fallbackText
        content.userInfo = [:]
        lock.unlock()
        handler(content)
    }
}

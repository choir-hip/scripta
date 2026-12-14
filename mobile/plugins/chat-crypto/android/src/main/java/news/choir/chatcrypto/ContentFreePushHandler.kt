package news.choir.chatcrypto

import android.content.Context
import java.io.File

/**
 * Content-free data-only FCM remote message parser and local decrypt-only handler.
 *
 * Extracts ONLY `event_id`, `room_id`, and `unread_count` from the incoming
 * FCM data map (ignoring/stripping all other keys), attempts read-only local
 * decryption via `HybridCryptoFfi` against `noBackupFilesDir` when available,
 * and falls back to harmless `"New message"` text on any error. Never writes
 * message plaintext or sender metadata to system logs.
 */
object ContentFreePushHandler {
    const val FALLBACK_TITLE = "New message"
    const val FALLBACK_BODY = "New message"
    private const val MAX_ID_LENGTH = 255

    data class ContentFreePayload(
        val eventId: String,
        val roomId: String,
        val unreadCount: Int?,
    )

    data class NotificationDisplay(
        val title: String,
        val body: String,
        val unreadCount: Int?,
        val decrypted: Boolean,
    )

    fun parseDataMap(data: Map<String, String>): ContentFreePayload? {
        val eventId = data["event_id"]?.trim() ?: return null
        val roomId = data["room_id"]?.trim() ?: return null
        if (!isValidEventId(eventId) || !isValidRoomId(roomId)) {
            return null
        }
        val unreadCount = data["unread_count"]?.trim()?.toIntOrNull()?.takeIf { it >= 0 }
        // Only these three validated fields survive; any extra keys are stripped.
        return ContentFreePayload(
            eventId = eventId,
            roomId = roomId,
            unreadCount = unreadCount,
        )
    }

    fun isValidEventId(value: String): Boolean {
        return value.startsWith("$") &&
            value.length in 2..MAX_ID_LENGTH &&
            value.none { it.isWhitespace() || it.isISOControl() }
    }

    fun isValidRoomId(value: String): Boolean {
        return value.startsWith("!") &&
            value.contains(":") &&
            value.length in 4..MAX_ID_LENGTH &&
            value.none { it.isWhitespace() || it.isISOControl() }
    }

    /**
     * Handles a data-only push payload on Android. Strictly decrypt-only against
     * `context.noBackupFilesDir`: never runs sync or shares keys, and always
     * degrades to harmless `"New message"` on missing key, locked store, or
     * missing native library.
     */
    fun handleRemoteData(
        context: Context,
        data: Map<String, String>,
        fetchEncryptedEvent: ((roomId: String, eventId: String) -> String?)? = null,
    ): NotificationDisplay {
        val payload = parseDataMap(data)
            ?: return NotificationDisplay(
                title = FALLBACK_TITLE,
                body = FALLBACK_BODY,
                unreadCount = null,
                decrypted = false,
            )

        val storeBase = File(context.noBackupFilesDir, "chat-crypto")
        if (!storeBase.exists() || fetchEncryptedEvent == null) {
            return fallbackDisplay(payload)
        }

        val encryptedJson = try {
            fetchEncryptedEvent(payload.roomId, payload.eventId)
        } catch (_: Exception) {
            null
        } ?: return fallbackDisplay(payload)

        return decryptOnlyLocally(storeBase, payload, encryptedJson) ?: fallbackDisplay(payload)
    }

    private fun decryptOnlyLocally(
        @Suppress("UNUSED_PARAMETER") storeBase: File,
        @Suppress("UNUSED_PARAMETER") payload: ContentFreePayload,
        @Suppress("UNUSED_PARAMETER") encryptedJson: String,
    ): NotificationDisplay? {
        // Delegates to HybridCryptoFfi read-only decrypt entry point once linked.
        return null
    }

    private fun fallbackDisplay(payload: ContentFreePayload): NotificationDisplay {
        return NotificationDisplay(
            title = FALLBACK_TITLE,
            body = FALLBACK_BODY,
            unreadCount = payload.unreadCount,
            decrypted = false,
        )
    }
}

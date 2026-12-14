package news.choir.chatcrypto;

import android.content.Context;
import java.io.File;
import java.util.Map;

/**
 * Content-free data-only FCM remote message parser and local decrypt-only handler.
 *
 * Extracts ONLY {@code event_id}, {@code room_id}, and {@code unread_count} from the incoming
 * FCM data map (ignoring/stripping all other keys), attempts read-only local
 * decryption via {@code HybridCryptoFfi} against {@code noBackupFilesDir} when available,
 * and falls back to harmless {@code "New message"} text on any error. Never writes
 * message plaintext or sender metadata to system logs.
 */
public final class ContentFreePushHandler {

    public static final String FALLBACK_TITLE = "New message";
    public static final String FALLBACK_BODY = "New message";
    private static final int MAX_ID_LENGTH = 255;

    private ContentFreePushHandler() {}

    public record ContentFreePayload(String eventId, String roomId, Integer unreadCount) {}

    public record NotificationDisplay(String title, String body, Integer unreadCount, boolean decrypted) {}

    @FunctionalInterface
    public interface EncryptedEventFetcher {
        String fetch(String roomId, String eventId);
    }

    public static ContentFreePayload parseDataMap(Map<String, String> data) {
        if (data == null) {
            return null;
        }
        String rawEventId = data.get("event_id");
        String rawRoomId = data.get("room_id");
        if (rawEventId == null || rawRoomId == null) {
            return null;
        }
        String eventId = rawEventId.trim();
        String roomId = rawRoomId.trim();
        if (!isValidEventId(eventId) || !isValidRoomId(roomId)) {
            return null;
        }
        Integer unreadCount = parseUnreadCount(data.get("unread_count"));
        // Only these three validated fields survive; any extra keys are stripped.
        return new ContentFreePayload(eventId, roomId, unreadCount);
    }

    private static Integer parseUnreadCount(String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        try {
            int parsed = Integer.parseInt(trimmed);
            return parsed >= 0 ? parsed : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    public static boolean isValidEventId(String value) {
        return value != null
            && value.startsWith("$")
            && value.length() >= 2
            && value.length() <= MAX_ID_LENGTH
            && hasNoWhitespaceOrControl(value);
    }

    public static boolean isValidRoomId(String value) {
        return value != null
            && value.startsWith("!")
            && value.contains(":")
            && value.length() >= 4
            && value.length() <= MAX_ID_LENGTH
            && hasNoWhitespaceOrControl(value);
    }

    private static boolean hasNoWhitespaceOrControl(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (Character.isWhitespace(c) || Character.isISOControl(c)) {
                return false;
            }
        }
        return true;
    }

    /**
     * Handles a data-only push payload on Android. Strictly decrypt-only against
     * {@code context.noBackupFilesDir}: never runs sync or shares keys, and always
     * degrades to harmless {@code "New message"} on missing key, locked store, or
     * missing native library.
     */
    public static NotificationDisplay handleRemoteData(Context context, Map<String, String> data) {
        return handleRemoteData(context, data, null);
    }

    public static NotificationDisplay handleRemoteData(
        Context context,
        Map<String, String> data,
        EncryptedEventFetcher fetchEncryptedEvent
    ) {
        ContentFreePayload payload = parseDataMap(data);
        if (payload == null) {
            return new NotificationDisplay(FALLBACK_TITLE, FALLBACK_BODY, null, false);
        }
        if (context == null) {
            return fallbackDisplay(payload);
        }

        File storeBase = new File(context.getNoBackupFilesDir(), "chat-crypto");
        if (!storeBase.exists() || fetchEncryptedEvent == null) {
            return fallbackDisplay(payload);
        }

        String encryptedJson;
        try {
            encryptedJson = fetchEncryptedEvent.fetch(payload.roomId(), payload.eventId());
        } catch (Exception ignored) {
            encryptedJson = null;
        }
        if (encryptedJson == null) {
            return fallbackDisplay(payload);
        }

        NotificationDisplay decrypted = decryptOnlyLocally(storeBase, payload, encryptedJson);
        return decrypted != null ? decrypted : fallbackDisplay(payload);
    }

    private static NotificationDisplay decryptOnlyLocally(
        File storeBase,
        ContentFreePayload payload,
        String encryptedJson
    ) {
        // Delegates to HybridCryptoFfi read-only decrypt entry point once linked.
        return null;
    }

    private static NotificationDisplay fallbackDisplay(ContentFreePayload payload) {
        return new NotificationDisplay(FALLBACK_TITLE, FALLBACK_BODY, payload.unreadCount(), false);
    }
}

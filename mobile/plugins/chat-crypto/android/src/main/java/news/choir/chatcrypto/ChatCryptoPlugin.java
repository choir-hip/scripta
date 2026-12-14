package news.choir.chatcrypto;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;

/**
 * Native SQLite hybrid chat cryptography plugin for Android.
 *
 * Stores all SQLite state under {@code context.noBackupFilesDir} so Android Auto Backup
 * and device transfer never copy keys or replay state. Fails closed with
 * {@code native_crypto_unavailable} if the native FFI library is not loaded; never
 * allows cross-signing reset, classical Olm/Megolm, or logging of secrets.
 */
@CapacitorPlugin(name = "ChatCrypto")
public class ChatCryptoPlugin extends Plugin {

    public static final String HYBRID_ROOM_ALGORITHM = "x.megolm.v1.aes-sha2.olm-mlkem768";
    private static final String STORE_SUBDIR = "chat-crypto";

    private static String trimOrEmpty(String value) {
        return value == null ? "" : value.trim();
    }

    private File storeDirectory(String storeName) {
        String trimmed = trimOrEmpty(storeName);
        if (trimmed.isEmpty() || trimmed.contains("/") || trimmed.contains("\\") || trimmed.contains("..")) {
            throw new IllegalArgumentException("Invalid store name.");
        }
        File base = new File(getContext().getNoBackupFilesDir(), STORE_SUBDIR);
        File dir = new File(base, trimmed);
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IllegalStateException("Could not create no-backup store directory.");
        }
        return dir;
    }

    private void rejectUnavailable(PluginCall call) {
        call.reject("Native hybrid crypto library is not linked.", "native_crypto_unavailable");
    }

    @PluginMethod
    public void open(PluginCall call) {
        String userId = trimOrEmpty(call.getString("userId"));
        String deviceId = trimOrEmpty(call.getString("deviceId"));
        String storeName = trimOrEmpty(call.getString("storeName"));
        String passphrase = call.getString("passphrase");
        if (userId.isEmpty() || deviceId.isEmpty() || storeName.isEmpty() || passphrase == null || passphrase.isEmpty()) {
            call.reject("Missing required store parameters.", "invalid_argument");
            return;
        }
        try {
            storeDirectory(storeName);
        } catch (Exception ignored) {
            call.reject("Could not prepare no-backup crypto store.", "store_unavailable");
            return;
        }
        rejectUnavailable(call);
    }

    @PluginMethod
    public void kvGet(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void kvSet(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void kvDelete(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void kvClear(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void identity(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void devices(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void setRoomEncryption(PluginCall call) {
        JSObject content = call.getObject("content");
        String algorithm = content != null ? content.getString("algorithm") : null;
        if (!HYBRID_ROOM_ALGORITHM.equals(algorithm)) {
            call.reject("Unsupported room encryption algorithm.", "room_unsupported");
            return;
        }
        rejectUnavailable(call);
    }

    @PluginMethod
    public void shareRoomKey(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void discardRoomKey(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void encryptRoomEvent(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void decryptRoomEvent(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void receiveSyncChanges(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void outgoingRequests(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void markRequestAsSent(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void bootstrapCrossSigning(PluginCall call) {
        if (Boolean.TRUE.equals(call.getBoolean("reset", false))) {
            call.reject("Cross-signing reset is forbidden.", "cross_signing_reset_forbidden");
            return;
        }
        rejectUnavailable(call);
    }

    @PluginMethod
    public void prekeyHealth(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void retireAfterRestore(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void destroyStore(PluginCall call) {
        rejectUnavailable(call);
    }

    @PluginMethod
    public void close(PluginCall call) {
        rejectUnavailable(call);
    }
}

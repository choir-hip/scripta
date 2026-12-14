package news.choir.chatcrypto

import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File

/**
 * Native SQLite hybrid chat cryptography plugin for Android.
 *
 * Stores all SQLite state under `context.noBackupFilesDir` so Android Auto Backup
 * and device transfer never copy keys or replay state. Fails closed with
 * `native_crypto_unavailable` if the native FFI library is not loaded; never
 * allows cross-signing reset, classical Olm/Megolm, or logging of secrets.
 */
@CapacitorPlugin(name = "ChatCrypto")
class ChatCryptoPlugin : Plugin() {

    companion object {
        const val HYBRID_ROOM_ALGORITHM = "x.megolm.v1.aes-sha2.olm-mlkem768"
        private const val STORE_SUBDIR = "chat-crypto"
    }

    private fun storeDirectory(storeName: String): File {
        val trimmed = storeName.trim()
        require(trimmed.isNotEmpty() && !trimmed.contains("/") && !trimmed.contains("\\") && !trimmed.contains("..")) {
            "Invalid store name."
        }
        val base = File(context.noBackupFilesDir, STORE_SUBDIR)
        val dir = File(base, trimmed)
        if (!dir.exists() && !dir.mkdirs()) {
            throw IllegalStateException("Could not create no-backup store directory.")
        }
        return dir
    }

    private fun rejectUnavailable(call: PluginCall) {
        call.reject("Native hybrid crypto library is not linked.", "native_crypto_unavailable")
    }

    @PluginMethod
    fun open(call: PluginCall) {
        val userId = call.getString("userId")?.trim().orEmpty()
        val deviceId = call.getString("deviceId")?.trim().orEmpty()
        val storeName = call.getString("storeName")?.trim().orEmpty()
        val passphrase = call.getString("passphrase").orEmpty()
        if (userId.isEmpty() || deviceId.isEmpty() || storeName.isEmpty() || passphrase.isEmpty()) {
            call.reject("Missing required store parameters.", "invalid_argument")
            return
        }
        try {
            storeDirectory(storeName)
        } catch (_: Exception) {
            call.reject("Could not prepare no-backup crypto store.", "store_unavailable")
            return
        }
        rejectUnavailable(call)
    }

    @PluginMethod fun kvGet(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun kvSet(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun kvDelete(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun kvClear(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun identity(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun devices(call: PluginCall) = rejectUnavailable(call)

    @PluginMethod
    fun setRoomEncryption(call: PluginCall) {
        val content = call.getObject("content")
        val algorithm = content?.getString("algorithm")
        if (algorithm != HYBRID_ROOM_ALGORITHM) {
            call.reject("Unsupported room encryption algorithm.", "room_unsupported")
            return
        }
        rejectUnavailable(call)
    }

    @PluginMethod fun shareRoomKey(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun discardRoomKey(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun encryptRoomEvent(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun decryptRoomEvent(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun receiveSyncChanges(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun outgoingRequests(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun markRequestAsSent(call: PluginCall) = rejectUnavailable(call)

    @PluginMethod
    fun bootstrapCrossSigning(call: PluginCall) {
        if (call.getBoolean("reset", false) == true) {
            call.reject("Cross-signing reset is forbidden.", "cross_signing_reset_forbidden")
            return
        }
        rejectUnavailable(call)
    }

    @PluginMethod fun prekeyHealth(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun retireAfterRestore(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun destroyStore(call: PluginCall) = rejectUnavailable(call)
    @PluginMethod fun close(call: PluginCall) = rejectUnavailable(call)
}

// Decrypted to-device events handed to the client once. The crate can
// release a kept event (one a first message carried) a second time: after
// a restart between its handling and its forget, or from a second process
// on the store (packages/matrix-crypto/README.md, "Handlers may see a kept
// event twice"). Only decrypted events can repeat that way; plaintext ones
// are never kept, so they are not deduplicated.
//
// The binding gives no stable id for a kept event (its `ProcessedToDeviceEvent`
// carries the decrypted event and the sender's identity, not the Olm
// message), so the id is a digest of (sender, sender device, type,
// canonical content). Two genuinely distinct decrypted events with the
// same content from the same device within the window are therefore
// handed out once: a client must put a unique field (a request or
// transaction id) in every to-device event it sends (README, "The caller's
// duties").
//
// The window of the last WINDOW ids is stored in the same write as the
// sync's result (driver.ts, `releaseSync`), so an id is recorded as handed
// out only together with the result that hands it out.
import { canonicalJson, digest } from "./validate.js";
export const WINDOW = 2_048;
export const DEDUPE_KEY = "dedupe:window";
/** The id of a to-device event: "d" for a decrypted one, "p" for plaintext (never deduplicated). */
export function toDeviceId(kind, sender, senderDevice, type, content) {
    return digest(canonicalJson([kind, sender, senderDevice ?? "", type, canonicalJson(content)]));
}
/** Which of `ids` are not in `window`, and the window with them added. Pure: the caller stores the window. */
export function freshIds(window, ids, size = WINDOW) {
    const seen = new Set(window);
    const fresh = new Set();
    for (const id of ids)
        if (!seen.has(id) && !fresh.has(id))
            fresh.add(id);
    return { fresh, window: fresh.size > 0 ? [...window, ...fresh].slice(-size) : [...window] };
}

export declare const WINDOW = 2048;
export declare const DEDUPE_KEY = "dedupe:window";
/** The id of a to-device event: "d" for a decrypted one, "p" for plaintext (never deduplicated). */
export declare function toDeviceId(kind: "d" | "p", sender: string, senderDevice: string | null, type: string, content: Readonly<Record<string, unknown>>): Promise<string>;
/** Which of `ids` are not in `window`, and the window with them added. Pure: the caller stores the window. */
export declare function freshIds(window: readonly string[], ids: readonly string[], size?: number): {
    readonly fresh: Set<string>;
    readonly window: string[];
};

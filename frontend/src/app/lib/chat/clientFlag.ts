/**
 * The chat client's setting (docs/chat-client.md): `CHAT_CLIENT_ENABLED`,
 * read by the Next server at request time like the public pages' settings
 * (docs/public-pages.md), so one image serves an install with the chat on and
 * one with it off. A page that reads it calls `connection()` first, or Next
 * reads the variable once at build time.
 *
 * Off unless it says `true`. The chat also needs the backend's bridge on
 * (`MATRIX_IDENTITY_ENABLED`, reported by `GET /matrix/account`); this
 * setting is only the web app's half. Nothing reads it yet: no route, menu
 * entry or worker exists for it to turn on.
 */
export const CHAT_CLIENT_ENV = "CHAT_CLIENT_ENABLED";

type Env = Record<string, string | undefined>;

export function chatClientEnabled(env: Env = process.env): boolean {
    return env[CHAT_CLIENT_ENV]?.trim().toLowerCase() === "true";
}

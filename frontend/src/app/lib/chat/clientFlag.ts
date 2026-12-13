/**
 * The chat client's setting (docs/chat-client.md): `CHAT_CLIENT_ENABLED`,
 * read by the Next server at request time like the public pages' settings
 * (docs/public-pages.md), so one image serves an install with the chat on and
 * one with it off. A page that reads it calls `connection()` first, or Next
 * reads the variable once at build time.
 *
 * On only for the value `true`, in any letter case, ignoring whitespace
 * around it (`TRUE`, ` True ` are on); anything else, or no value, is off.
 * The same rule as `PUBLIC_SITE_ENABLED`. The chat also needs the backend's bridge on
 * (`MATRIX_IDENTITY_ENABLED`, reported by `GET /matrix/account`); this
 * setting is only the web app's half. Nothing reads it yet: no route, menu
 * entry or worker exists for it to turn on.
 */
export const CHAT_CLIENT_ENV = "CHAT_CLIENT_ENABLED";

type Env = Record<string, string | undefined>;

// Read by a computed key from the environment object, never as
// `process.env.CHAT_CLIENT_ENABLED`: Next inlines that form at build time,
// which would fix the setting in the image. Nothing marks this module
// server-only: the `server-only` package is not a dependency of the web app,
// and in a browser bundle `process.env` holds no such key, so it reads off.
export function chatClientEnabled(env: Env = process.env): boolean {
    return env[CHAT_CLIENT_ENV]?.trim().toLowerCase() === "true";
}

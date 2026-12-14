// Writes www/server.js: optional enterprise MDM single-server override
// (APP_SERVER_URL, or the older MIKE_SERVER_URL that existing builds set).
// When neither is set, writes `null` so the mobile binary boots from the
// signed local bundle and lets the user choose their organisation's server.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Optional enterprise MDM server override from environment variables.
 * Returns `null` when neither APP_SERVER_URL nor MIKE_SERVER_URL is set.
 * APP_SERVER_URL wins when both are set. Refuses non-URLs, non-http(s)
 * protocols, and embedded credentials (userinfo).
 *
 * capacitor.config.ts repeats this logic (it is compiled on its own by the
 * Capacitor CLI); server-url.test.mjs keeps the two in step.
 */
export function serverUrlFromEnv(env) {
  const raw = (env.APP_SERVER_URL?.trim() || env.MIKE_SERVER_URL?.trim() || "");
  if (!raw) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`invalid server URL: ${raw}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`unsupported server URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("server URL must not include credentials");
  }
  return raw.replace(/\/+$/, "");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = serverUrlFromEnv(process.env);
  writeFileSync(new URL("../www/server.js", import.meta.url), `window.APP_SERVER_URL = ${JSON.stringify(url)};\n`);
  console.log(`www/server.js -> ${url ?? "local-bundle"}`);
}

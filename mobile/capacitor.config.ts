import type { CapacitorConfig } from "@capacitor/cli";

/**
 * The iPhone, iPad, Mac Catalyst, and Android chat client.
 *
 * By default, `server.url` is omitted so Capacitor boots directly from the
 * signed local `webDir: "www"` bundle (E2EE code and keys ship inside the
 * signed binary and are never loaded from a remote `server.url` at launch).
 * The user chooses their organisation's server on the local sign-in screen.
 *
 * Enterprise MDM single-server builds may optionally set `APP_SERVER_URL`
 * (or the older `MIKE_SERVER_URL`) at `cap sync` time; `serverUrlFromEnv`
 * in `scripts/write-www.mjs` repeats this validation and `server-url.test.mjs`
 * keeps the two in step.
 *
 * appId and appName are written by `npm run brand:sync` from
 * packages/brand/brand.json (docs/renaming.md): edit them there. appId is a
 * placeholder until the app is published; once it is, it never changes.
 */
function parseOptionalServerUrl(env: NodeJS.ProcessEnv): string | null {
    const raw = (env.APP_SERVER_URL?.trim() || env.MIKE_SERVER_URL?.trim() || "");
    if (!raw) return null;
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`unsupported server URL protocol: ${parsed.protocol}`);
    }
    if (parsed.username || parsed.password) {
        throw new Error("server URL must not include credentials");
    }
    return raw.replace(/\/+$/, "");
}

const serverUrl = parseOptionalServerUrl(process.env);

const config: CapacitorConfig = {
    appId: "news.choir.scripta",
    appName: "Scripta",
    webDir: "www",
    server: serverUrl
        ? {
              url: serverUrl,
              // Only that server renders in the app; other links open in Safari.
              allowNavigation: [new URL(serverUrl).hostname],
              errorPath: "offline.html",
          }
        : {
              errorPath: "offline.html",
          },
    // Matter text must not reach native device logs (Xcode/Logcat capture
    // console output forwarded by the WebView at other logging levels).
    loggingBehavior: "none",
    ios: {
        // The web view fills the screen, under the status bar and the home
        // indicator. The page pads itself with env(safe-area-inset-*), blurs
        // what scrolls under the clock, and scrolls the document on chat
        // threads so a tap on the status bar scrolls back to the top.
        contentInset: "never",
        // No inspection of the web view in release builds.
        webContentsDebuggingEnabled: false,
        backgroundColor: "#f9fafb",
    },
    android: {
        allowMixedContent: false,
        webContentsDebuggingEnabled: false,
    },
};

export default config;

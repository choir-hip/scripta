// Pure ESM module for organisation server validation, persistence, and the
// bundled local shell sign-in screen. Runs in the mobile WebView and in Node
// unit tests without Node-only imports or WebAssembly dependencies.

export const ORG_SERVER_STORAGE_KEY = "chat_org_server_url";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopbackHostname(hostname) {
  if (typeof hostname !== "string") return false;
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/**
 * Validates and normalizes an organisation server URL.
 *
 * - Requires `https:` for all remote hosts.
 * - Permits `http:` ONLY for `localhost`, `127.0.0.1`, or `[::1]` when
 *   `allowLoopbackHttp` is explicitly true.
 * - Rejects embedded username/password credentials.
 * - Rejects `javascript:`, `data:`, `file:`, and any other non-http(s) scheme.
 * - Strips query parameters, fragments, and trailing slashes.
 */
export function normalizeOrgServerUrl(rawInput, { allowLoopbackHttp = false } = {}) {
  if (typeof rawInput !== "string") {
    throw new Error("Enter your organisation's server address.");
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Enter your organisation's server address.");
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("Server address must not contain spaces or control characters.");
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid server URL, such as https://chat.example.org.");
  }

  if (parsed.username || parsed.password) {
    throw new Error("Server address must not contain a username or password.");
  }

  if (parsed.protocol === "https:") {
    // Valid remote or local HTTPS URL.
  } else if (parsed.protocol === "http:") {
    if (!allowLoopbackHttp || !isLoopbackHostname(parsed.hostname)) {
      throw new Error("Organisation servers must use https://.");
    }
  } else {
    throw new Error("Server address must use https://.");
  }

  if (!parsed.hostname) {
    throw new Error("Enter a valid server hostname.");
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

function defaultStorage() {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function defaultPreferences(globalObj = globalThis) {
  const plugins = globalObj?.Capacitor?.Plugins;
  if (plugins?.Preferences && typeof plugins.Preferences.get === "function") {
    return plugins.Preferences;
  }
  return null;
}

/**
 * Reads and re-validates the saved organisation server URL from Capacitor
 * Preferences (when available) or localStorage. Never returns a public default.
 */
export async function readSavedOrgServerUrl({
  storage = defaultStorage(),
  preferences = defaultPreferences(),
  allowLoopbackHttp = false,
} = {}) {
  let raw = null;
  if (preferences) {
    try {
      const result = await preferences.get({ key: ORG_SERVER_STORAGE_KEY });
      if (typeof result?.value === "string" && result.value.trim()) {
        raw = result.value;
      }
    } catch {
      // Fall through to storage fallback.
    }
  }
  if (!raw && storage) {
    try {
      const item = storage.getItem(ORG_SERVER_STORAGE_KEY);
      if (typeof item === "string" && item.trim()) {
        raw = item;
      }
    } catch {
      return null;
    }
  }
  if (!raw) return null;
  try {
    return normalizeOrgServerUrl(raw, { allowLoopbackHttp });
  } catch {
    return null;
  }
}

/**
 * Validates, normalizes, and persists the organisation server URL.
 */
export async function saveOrgServerUrl(
  rawUrl,
  {
    storage = defaultStorage(),
    preferences = defaultPreferences(),
    allowLoopbackHttp = false,
  } = {},
) {
  const normalized = normalizeOrgServerUrl(rawUrl, { allowLoopbackHttp });
  if (preferences) {
    try {
      await preferences.set({ key: ORG_SERVER_STORAGE_KEY, value: normalized });
    } catch {
      // Mirror to localStorage below if Preferences fails.
    }
  }
  if (storage) {
    storage.setItem(ORG_SERVER_STORAGE_KEY, normalized);
  }
  return normalized;
}

/**
 * Clears any saved organisation server URL.
 */
export async function clearSavedOrgServerUrl({
  storage = defaultStorage(),
  preferences = defaultPreferences(),
} = {}) {
  if (preferences) {
    try {
      await preferences.remove({ key: ORG_SERVER_STORAGE_KEY });
    } catch {
      // Best-effort cleanup.
    }
  }
  if (storage) {
    storage.removeItem(ORG_SERVER_STORAGE_KEY);
  }
}

/**
 * Resolves the native Capacitor ChatCrypto plugin. Fails closed if unavailable;
 * never falls back to browser WebAssembly cryptography.
 */
export function resolveNativeChatCrypto(globalObj = globalThis) {
  const plugin = globalObj?.Capacitor?.Plugins?.ChatCrypto;
  if (!plugin || typeof plugin.open !== "function") {
    throw new Error(
      "Native chat cryptography is unavailable in this shell. Update or reinstall the application binary.",
    );
  }
  return plugin;
}

/**
 * Connects the bundled shell UI in index.html to saved server selection and
 * the native ChatCrypto plugin boundary.
 */
export async function mountServerSelectApp(doc, { globalObj = globalThis } = {}) {
  const form = doc.getElementById("server-form");
  const input = doc.getElementById("org-server-url");
  const loopbackToggle = doc.getElementById("allow-loopback-http");
  const errorEl = doc.getElementById("server-error");
  const statusEl = doc.getElementById("crypto-status");
  const savedCard = doc.getElementById("saved-server-card");
  const savedUrlEl = doc.getElementById("saved-server-url");
  const continueBtn = doc.getElementById("continue-server");
  const changeBtn = doc.getElementById("change-server");

  if (!form || !input) return null;

  const setError = (message) => {
    if (!errorEl) return;
    errorEl.textContent = message ?? "";
    errorEl.hidden = !message;
  };

  let nativeAvailable = false;
  try {
    resolveNativeChatCrypto(globalObj);
    nativeAvailable = true;
  } catch {
    nativeAvailable = false;
  }

  if (statusEl) {
    statusEl.textContent = nativeAvailable
      ? "On-device encrypted storage is active in this signed app."
      : "On-device encrypted storage requires the native application shell.";
  }

  const mdmOverride =
    typeof globalObj.APP_SERVER_URL === "string" && globalObj.APP_SERVER_URL.trim()
      ? globalObj.APP_SERVER_URL.trim()
      : null;

  const saved = mdmOverride ?? (await readSavedOrgServerUrl({ allowLoopbackHttp: true }));

  const showSavedState = (url) => {
    if (savedCard && savedUrlEl) {
      savedUrlEl.textContent = url;
      savedCard.hidden = false;
      form.hidden = true;
    } else {
      input.value = url;
    }
  };

  const showEntryState = (prefill = "") => {
    if (savedCard) savedCard.hidden = true;
    form.hidden = false;
    input.value = prefill;
    input.focus?.();
  };

  if (saved) {
    showSavedState(saved);
  } else {
    showEntryState("");
  }

  const connectToServer = async (targetUrl) => {
    setError("");
    try {
      resolveNativeChatCrypto(globalObj);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Native cryptography unavailable.");
      return null;
    }
    const endpoint = `${targetUrl}/.well-known/matrix/client`;
    if (statusEl) {
      statusEl.textContent = `Connecting to ${targetUrl}…`;
    }
    globalObj.dispatchEvent?.(
      new globalObj.CustomEvent("chat:server-selected", {
        detail: { serverUrl: targetUrl, discoveryUrl: endpoint },
      }),
    );
    return targetUrl;
  };

  continueBtn?.addEventListener("click", async () => {
    const current = savedUrlEl?.textContent?.trim();
    if (!current) {
      showEntryState("");
      return;
    }
    await connectToServer(current);
  });

  changeBtn?.addEventListener("click", async () => {
    const previous = savedUrlEl?.textContent?.trim() ?? "";
    await clearSavedOrgServerUrl();
    setError("");
    showEntryState(previous);
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    setError("");
    const allowLoopbackHttp = Boolean(loopbackToggle?.checked);
    try {
      const normalized = await saveOrgServerUrl(input.value, { allowLoopbackHttp });
      showSavedState(normalized);
      await connectToServer(normalized);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to validate server URL.");
    }
  });

  return { nativeAvailable, saved };
}

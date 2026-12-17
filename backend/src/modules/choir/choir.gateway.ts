// Scripta's Choir-computer gateway (Mission 22, E1 slice).
//
// The canonical working files live in the Choir computer's files root and are
// served by the same `/api/files` routes the choir.news Files app uses. This
// gateway is the Scripta-side client for that contract: paths are relative to
// one neutral Workspace/ subtree, a computer-bound Choir API key identifies
// the computer, and every operation maps onto Choir's real files routes.
//
// It deliberately does not publish, capture, or index anything: opening a
// file through this gateway is working-file access, not corpus publication.

import {
  failure,
  ok,
  type ServiceFailure,
  type ServiceResult,
} from "../../lib/serviceResult";

export type ChoirFileEntry = {
  name: string;
  type: "file" | "directory";
  size: number;
  modified: string;
};

export type ChoirComputerConnection = {
  /** Choir origin, for example https://choir.news. */
  baseUrl: string;
  /** Computer-bound Choir API key; never an owner-wide key. */
  apiKey: string;
  /** Stable Choir ComputerID the key is bound to. */
  computerId: string;
  /** Neutral top-level subtree in the Choir files root. Default Workspace. */
  filesSubroot?: string;
  /** Optional fetch implementation for tests. */
  fetch?: typeof fetch;
  /** Per-request timeout; defaults to 60 seconds. */
  timeoutMs?: number;
};

export type ChoirComputerGateway = {
  readonly computerId: string;
  listDirectory(path?: string): Promise<ServiceResult<ChoirFileEntry[]>>;
  readFile(path: string): Promise<ServiceResult<Buffer>>;
  writeFile(path: string, bytes: Buffer | Uint8Array | string): Promise<ServiceResult<void>>;
  createDirectory(path: string): Promise<ServiceResult<void>>;
  deleteFile(path: string): Promise<ServiceResult<void>>;
  moveFile(from: string, to: string): Promise<ServiceResult<void>>;
  /** Make the Workspace subtree and its writable out/ directory exist. */
  ensureWorkspace(): Promise<ServiceResult<void>>;
  /** The choir.news / proxy URL that opens this file (inline by default). */
  openInChoirNewsUrl(path: string, options?: { inline?: boolean }): string;
};

const DEFAULT_SUBROOT = "Workspace";
const TOKEN_PREFIX = /^choir_sk_/;

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, "");
}

/**
 * Path segments under the Workspace subtree. Refuses absolute paths, dot
 * segments, empty names, and escapes so a caller cannot leave its configured
 * subtree (Choir also enforces the files-root boundary on its side).
 */
export function choirWorkspaceSegments(
  path: string,
  subroot = DEFAULT_SUBROOT,
): { ok: true; segments: string[] } | { ok: false; detail: string } {
  if (typeof path !== "string") return { ok: false, detail: "path must be a string" };
  const raw = path.trim().replace(/\\/g, "/");
  if (raw.startsWith("/")) return { ok: false, detail: "path must be relative to the workspace" };
  const parts = raw.split("/").filter((part) => part.length > 0);
  for (const part of parts) {
    if (part === "." || part === "..") return { ok: false, detail: "path segments . and .. are not allowed" };
  }
  const subParts = trimSlashes(subroot.trim().replace(/\\/g, "/")).split("/").filter(Boolean);
  for (const part of subParts) {
    if (part === "." || part === "..") return { ok: false, detail: "invalid files subroot" };
  }
  return { ok: true, segments: [...subParts, ...parts] };
}

function encodePath(segments: string[]): string {
  return segments.map(encodeURIComponent).join("/");
}

function baseUrlOf(connection: ChoirComputerConnection): ServiceResult<string> {
  const raw = String(connection.baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(raw)) return failure("validation", "Choir base URL must be http(s)");
  if (!TOKEN_PREFIX.test(String(connection.apiKey ?? "").trim())) {
    return failure("validation", "a computer-bound Choir API key is required");
  }
  if (!String(connection.computerId ?? "").trim()) {
    return failure("validation", "a Choir ComputerID is required");
  }
  return ok(raw);
}

function statusFailure(status: number, what: string): ServiceFailure {
  if (status === 401) return failure("forbidden", "Choir refused the computer credential", "choir_auth_failed");
  if (status === 403) return failure("forbidden", `Choir refused ${what}`, "choir_forbidden");
  if (status === 404) return failure("not_found", `Choir computer ${what} not found`, "choir_not_found");
  if (status === 409) return failure("conflict", `Choir computer ${what} conflicts with existing state`, "choir_conflict");
  if (status === 400 || status === 422) return failure("validation", `Choir refused ${what}`, "choir_invalid");
  return failure("unavailable", `Choir computer ${what} is unavailable`, "choir_unavailable");
}

function isEntry(value: unknown): value is ChoirFileEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.name === "string" &&
    (entry.type === "file" || entry.type === "directory") &&
    typeof entry.size === "number" &&
    typeof entry.modified === "string"
  );
}

export function createChoirComputerGateway(
  connection: ChoirComputerConnection,
): ChoirComputerGateway {
  const base = baseUrlOf(connection);
  const doFetch = connection.fetch ?? fetch;
  const subroot = connection.filesSubroot?.trim() || DEFAULT_SUBROOT;
  const computerId = String(connection.computerId ?? "").trim();
  const apiKey = String(connection.apiKey ?? "").trim();
  const timeoutMs = Math.max(1000, connection.timeoutMs ?? 60_000);

  function urlFor(segments: string[], query?: Record<string, string>): ServiceResult<string> {
    if (!base.ok) return base;
    const suffix = segments.length ? `/${encodePath(segments)}` : "";
    const url = new URL(`${base.data}/api/files${suffix}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    return ok(url.toString());
  }

  function headers(contentType?: string): Record<string, string> {
    return {
      Authorization: `Bearer ${apiKey}`,
      "X-Choir-Computer": computerId,
      Accept: "application/json",
      ...(contentType ? { "Content-Type": contentType } : {}),
    };
  }

  async function request(
    method: string,
    path: string,
    what: string,
    init: { body?: BodyInit; contentType?: string; query?: Record<string, string> } = {},
  ): Promise<ServiceResult<Response>> {
    if (!base.ok) return base;
    const segments = choirWorkspaceSegments(path, subroot);
    if (!segments.ok) return failure("validation", segments.detail);
    const url = urlFor(segments.segments, init.query);
    if (!url.ok) return url;
    try {
      const response = await doFetch(url.data, {
        method,
        headers: headers(init.contentType),
        body: init.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return statusFailure(response.status, what);
      return ok(response);
    } catch {
      return failure("unavailable", `Choir computer ${what} is unreachable`, "choir_unreachable");
    }
  }

  async function createDirectory(path: string): Promise<ServiceResult<void>> {
    const result = await request("POST", path, "directory creation");
    return result.ok ? ok(undefined) : result;
  }

  return {
    computerId,

    async listDirectory(path = "") {
      const result = await request("GET", path, "file listing");
      if (!result.ok) return result;
      try {
        const data: unknown = await result.data.json();
        if (!Array.isArray(data) || !data.every(isEntry)) {
          return failure("unavailable", "Choir returned an unexpected file listing", "choir_invalid_listing");
        }
        return ok(data);
      } catch {
        return failure("unavailable", "Choir returned an unreadable file listing", "choir_invalid_listing");
      }
    },

    async readFile(path) {
      const result = await request("GET", path, "file read", {
        query: { disposition: "inline" },
      });
      if (!result.ok) return result;
      try {
        return ok(Buffer.from(await result.data.arrayBuffer()));
      } catch {
        return failure("unavailable", "Choir returned an unreadable file", "choir_invalid_file");
      }
    },

    async writeFile(path, bytes) {
      const body = typeof bytes === "string" ? bytes : Buffer.from(bytes);
      const result = await request("PUT", path, "file write", {
        body,
        contentType: "application/octet-stream",
      });
      return result.ok ? ok(undefined) : result;
    },

    createDirectory,

    async deleteFile(path) {
      const result = await request("DELETE", path, "file delete");
      return result.ok ? ok(undefined) : result;
    },

    async moveFile(from, to) {
      const fromSegments = choirWorkspaceSegments(from, subroot);
      const toSegments = choirWorkspaceSegments(to, subroot);
      if (!fromSegments.ok) return failure("validation", fromSegments.detail);
      if (!toSegments.ok) return failure("validation", toSegments.detail);
      const result = await request("PATCH", from, "file move", {
        body: JSON.stringify({ move_to: toSegments.segments.join("/") }),
        contentType: "application/json",
      });
      return result.ok ? ok(undefined) : result;
    },

    async ensureWorkspace() {
      if (!base.ok) return base;
      const baseParts = trimSlashes(subroot)
        .split("/")
        .filter(Boolean);
      for (let i = 1; i <= baseParts.length; i += 1) {
        const segments = baseParts.slice(0, i);
        const url = urlFor(segments);
        if (!url.ok) return url;
        try {
          const response = await doFetch(url.data, {
            method: "POST",
            headers: headers(),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!response.ok && response.status !== 409) {
            return statusFailure(response.status, "workspace creation");
          }
        } catch {
          return failure("unavailable", "Choir computer workspace creation is unreachable", "choir_unreachable");
        }
      }
      const out = await request("POST", "out", "workspace creation");
      if (out.ok) return ok(undefined);
      return out.kind === "conflict" ? ok(undefined) : out;
    },

    openInChoirNewsUrl(path, options = {}) {
      const segments = choirWorkspaceSegments(path, subroot);
      if (!segments.ok || !base.ok) return "";
      const url = urlFor(segments.segments, options.inline === false ? undefined : { disposition: "inline" });
      return url.ok ? url.data : "";
    },
  };
}

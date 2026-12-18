// Server-local chat handles and the local directory. A handle is a unique
// per-home alias for a person's immutable random Matrix account; search and
// exact-email lookup return only active chat accounts on this home, never an
// organisation roster and never a home elsewhere.
import crypto from "node:crypto";
import type {
  MatrixChatHandleResponse,
  MatrixContact,
  MatrixContactsSearchResponse,
} from "@mike/contracts";
import type { Db } from "../../lib/db";
import { carriesProductName } from "../../lib/matrixIdentityConfig";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import { bridge, UNAVAILABLE, type BridgeOverrides } from "./matrixIdentity.context";
import { dbHandleStore, type HandleStore } from "./matrixIdentity.handleStore";
import { isPersonLocalpart, matrixUserId } from "./matrixIdentity.shared";

const HANDLE_RE = /^[a-z0-9](?:[a-z0-9._-]{1,30}[a-z0-9])$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MIN_QUERY = 2;
const MAX_QUERY = 254;
const RESERVED_HANDLES = new Set([
  "admin",
  "administrator",
  "support",
  "help",
  "root",
  "system",
  "agent",
  "agents",
  "bot",
  "bots",
  "matrix",
  "server",
  "moderator",
  "staff",
  "official",
  "security",
  "choir",
]);

export interface HandleOverrides extends BridgeOverrides {
  handles?: HandleStore;
}

function handlesFor(db: Db, overrides: HandleOverrides): HandleStore {
  return overrides.handles ?? dbHandleStore(db);
}

function normalizeHandle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let handle = raw.trim().toLowerCase();
  if (handle.startsWith("@")) handle = handle.slice(1);
  if (!HANDLE_RE.test(handle)) return null;
  if (RESERVED_HANDLES.has(handle) || carriesProductName(handle)) return null;
  return handle;
}

function escapeLikePrefix(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function contactOf(
  ownerUserId: string,
  account: { localpart: string; server_name: string },
  handle: string | null,
  profile: { display_name?: string | null } | undefined,
): MatrixContact {
  return {
    handle,
    display_name: profile?.display_name?.trim() || null,
    user_id: matrixUserId(account.localpart, account.server_name),
  };
}

/** GET /matrix/handle — the caller's own active handle, or null before choosing one. */
export async function getChatHandle(
  db: Db,
  args: { userId: string },
  overrides: HandleOverrides = {},
): Promise<ServiceResult<MatrixChatHandleResponse>> {
  const b = bridge(db, overrides);
  if (!b) return UNAVAILABLE();
  const found = await handlesFor(db, overrides).findActiveByOwner(args.userId, b.config.serverName);
  if (!found.ok) return internalFailure(found.error);
  return ok({ handle: found.data?.handle ?? null, server_name: b.config.serverName });
}

/** PUT /matrix/handle — claim a handle or rename to a fresh one; old handles stay reserved. */
export async function setChatHandle(
  db: Db,
  args: { userId: string; emailConfirmed: boolean; handle: unknown },
  overrides: HandleOverrides = {},
): Promise<ServiceResult<MatrixChatHandleResponse>> {
  const b = bridge(db, overrides);
  if (!b) return UNAVAILABLE();
  if (!args.emailConfirmed) {
    return failure("forbidden", "Confirm your email address before using chat.", "email_unconfirmed");
  }
  const handle = normalizeHandle(args.handle);
  if (!handle) {
    return failure(
      "validation",
      "Chat names are 3–32 lowercase letters, numbers, dots, dashes or underscores, starting and ending with a letter or number.",
      "invalid_chat_handle",
    );
  }
  const store = handlesFor(db, overrides);
  const current = await store.findActiveByOwner(args.userId, b.config.serverName);
  if (!current.ok) return internalFailure(current.error);
  if (current.data?.handle === handle) {
    return ok({ handle, server_name: b.config.serverName });
  }
  const existing = await store.findByServerHandle(b.config.serverName, handle);
  if (!existing.ok) return internalFailure(existing.error);
  if (existing.data) {
    return failure("conflict", "That chat name is already taken.", "chat_handle_taken");
  }
  const now = b.now();
  const previous = current.data;
  if (previous) {
    const retired = await store.retire(previous.id, now);
    if (!retired.ok) return internalFailure(retired.error);
    if (!retired.data) {
      return failure("conflict", "Your chat name changed. Try again.", "chat_handle_conflict");
    }
  }
  const inserted = await store.insertActive(
    { id: crypto.randomUUID(), ownerUserId: args.userId, serverName: b.config.serverName, handle },
    now,
  );
  if (inserted.ok && inserted.data === "duplicate") {
    if (previous) await store.restoreActive(previous.id, now);
    return failure("conflict", "That chat name is already taken.", "chat_handle_taken");
  }
  if (!inserted.ok) {
    if (previous) await store.restoreActive(previous.id, now);
    return internalFailure(inserted.error);
  }
  const account = await b.store.findPerson(args.userId, b.config.serverName);
  if (account.ok && account.data?.state === "active") {
    const hs = await b.homeserver.setDisplayName(matrixUserId(account.data.localpart, account.data.server_name), handle);
    if (!hs.ok) {
      b.log("chat handle displayname sync failed", { kind: hs.failure.kind });
    }
  }
  return ok({ handle, server_name: b.config.serverName });
}

type DirectoryBody = { query?: unknown; limit?: unknown };

function parseDirectoryBody(body: unknown): { query: string; limit: number } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const input = body as DirectoryBody;
  if (typeof input.query !== "string") return null;
  const query = input.query.trim().toLowerCase();
  if (query.length < MIN_QUERY || query.length > MAX_QUERY) return null;
  let limit = DEFAULT_LIMIT;
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_LIMIT) {
      return null;
    }
    limit = input.limit;
  }
  return { query, limit };
}

/**
 * POST /matrix/contacts/search — local directory lookup by handle or display
 * name prefix, or exact full email address. Returns only people on this home
 * with an active chat account; the caller is never returned.
 */
export async function searchChatContacts(
  db: Db,
  args: { userId: string; emailConfirmed: boolean; body: unknown },
  overrides: HandleOverrides = {},
): Promise<ServiceResult<MatrixContactsSearchResponse>> {
  const b = bridge(db, overrides);
  if (!b) return UNAVAILABLE();
  if (!args.emailConfirmed) {
    return failure("forbidden", "Confirm your email address before using chat.", "email_unconfirmed");
  }
  const parsed = parseDirectoryBody(args.body);
  if (!parsed) {
    return failure("validation", "Enter at least two characters to search.", "invalid_directory_query");
  }
  const { query, limit } = parsed;
  const store = handlesFor(db, overrides);
  const serverName = b.config.serverName;

  const discover = async (
    ownerIds: string[],
    handleByOwner?: Map<string, string>,
  ): Promise<{ contacts: MatrixContact[]; activeOwners: Set<string> } | ServiceResult<never>> => {
    const unique = [...new Set(ownerIds.filter((id) => id && id !== args.userId))];
    if (unique.length === 0) return { contacts: [], activeOwners: new Set() };
    const [accounts, profiles] = await Promise.all([
      b.store.findActiveForOwners(unique, serverName),
      db.from("user_profiles").select("user_id, display_name").in("user_id", unique),
    ]);
    if (!accounts.ok) return internalFailure(accounts.error);
    if (profiles.error) return internalFailure(profiles.error);
    const profileByOwner = new Map(
      ((profiles.data ?? []) as { user_id: string; display_name: string | null }[]).map((p) => [p.user_id, p]),
    );
    const handleMap = handleByOwner ?? new Map<string, string>();
    const contacts: MatrixContact[] = [];
    for (const row of accounts.data) {
      const owner = row.owner_user_id;
      if (!owner || owner === args.userId || row.kind !== "person" || row.server_name !== serverName || !isPersonLocalpart(row.localpart)) {
        continue;
      }
      contacts.push(contactOf(owner, row, handleMap.get(owner) ?? null, profileByOwner.get(owner)));
    }
    return { contacts, activeOwners: new Set(contacts.map((c) => c.user_id)) };
  };

  if (EMAIL_RE.test(query)) {
    const profile = await db
      .from("user_profiles")
      .select("user_id, display_name")
      .eq("email", query)
      .maybeSingle();
    if (profile.error) return internalFailure(profile.error);
    const row = profile.data as { user_id: string; display_name: string | null } | null;
    if (!row || row.user_id === args.userId) return ok({ contacts: [] });
    const handles = await store.findActiveForOwners([row.user_id], serverName);
    if (!handles.ok) return internalFailure(handles.error);
    const handleByOwner = new Map(handles.data.map((h) => [h.owner_user_id as string, h.handle]));
    const found = await discover([row.user_id], handleByOwner);
    if ("ok" in found) return found;
    return ok({ contacts: found.contacts.slice(0, limit) });
  }

  const handleRows = await store.searchActiveByHandlePrefix(serverName, query, args.userId, limit);
  if (!handleRows.ok) return internalFailure(handleRows.error);
  const byHandleOwner = handleRows.data
    .filter((row) => row.state === "active" && row.owner_user_id && row.owner_user_id !== args.userId)
    .sort((a, b) => a.handle.localeCompare(b.handle));
  const handleMap = new Map(byHandleOwner.map((row) => [row.owner_user_id as string, row.handle]));
  const byHandle = await discover(
    byHandleOwner.map((row) => row.owner_user_id as string),
    handleMap,
  );
  if ("ok" in byHandle) return byHandle;

  const displayQuery = await db
    .from("user_profiles")
    .select("user_id, display_name")
    .ilike("display_name", `${escapeLikePrefix(query)}%`)
    .neq("user_id", args.userId)
    .order("display_name", { ascending: true })
    .limit(limit);
  if (displayQuery.error) return internalFailure(displayQuery.error);
  const displayIds = ((displayQuery.data ?? []) as { user_id: string }[]).map((row) => row.user_id);
  const displayHandles = await store.findActiveForOwners(displayIds, serverName);
  if (!displayHandles.ok) return internalFailure(displayHandles.error);
  const displayHandleMap = new Map(
    displayHandles.data
      .filter((row) => row.state === "active" && row.owner_user_id)
      .map((row) => [row.owner_user_id as string, row.handle]),
  );
  const byDisplay = await discover(displayIds, displayHandleMap);
  if ("ok" in byDisplay) return byDisplay;

  const seen = new Set<string>();
  const contacts: MatrixContact[] = [];
  for (const contact of [...byHandle.contacts, ...byDisplay.contacts]) {
    if (seen.has(contact.user_id)) continue;
    // Prefer a display-name match only when it has an active handle or is
    // already returned by handle; an active account with no handle is still
    // reachable by exact email/full MXID, not listed as a directory result.
    if (!byHandle.contacts.includes(contact) && contact.handle === null) continue;
    seen.add(contact.user_id);
    contacts.push(contact);
    if (contacts.length >= limit) break;
  }
  return ok({ contacts });
}

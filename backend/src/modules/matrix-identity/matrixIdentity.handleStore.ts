// Data access for public.matrix_chat_handles: server-local unique handles
// (aliases for immutable random Matrix accounts). Retired rows stay as
// reserved tombstones; the unique keys enforce one active handle per owner
// and one row per (server, handle).
import type { Db } from "../../lib/db";
import type { StoreResult } from "./matrixIdentity.store";

export const MATRIX_CHAT_HANDLES_TABLE = "matrix_chat_handles";
export const MATRIX_CHAT_HANDLE_COLUMNS =
  "id, owner_user_id, server_name, handle, state, created_at, updated_at, retired_at";

export interface ChatHandleRow {
  id: string;
  owner_user_id: string | null;
  server_name: string;
  handle: string;
  state: "active" | "retired";
  created_at: string;
  updated_at: string;
  retired_at: string | null;
}

export interface HandleStore {
  findActiveByOwner(ownerUserId: string, serverName: string): Promise<StoreResult<ChatHandleRow | null>>;
  findByServerHandle(serverName: string, handle: string): Promise<StoreResult<ChatHandleRow | null>>;
  insertActive(
    row: { id: string; ownerUserId: string; serverName: string; handle: string },
    now: Date,
  ): Promise<StoreResult<ChatHandleRow | "duplicate">>;
  retire(id: string, now: Date): Promise<StoreResult<ChatHandleRow | null>>;
  restoreActive(id: string, now: Date): Promise<StoreResult<ChatHandleRow | null>>;
  searchActiveByHandlePrefix(
    serverName: string,
    prefix: string,
    excludeOwnerId: string,
    limit: number,
  ): Promise<StoreResult<ChatHandleRow[]>>;
  findActiveForOwners(ownerUserIds: string[], serverName: string): Promise<StoreResult<ChatHandleRow[]>>;
}

const UNIQUE_VIOLATION = "23505";

export function escapeLikePrefix(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function dbHandleStore(db: Db): HandleStore {
  const table = () => db.from(MATRIX_CHAT_HANDLES_TABLE);

  return {
    async findActiveByOwner(ownerUserId, serverName) {
      const { data, error } = await table()
        .select(MATRIX_CHAT_HANDLE_COLUMNS)
        .eq("owner_user_id", ownerUserId)
        .eq("server_name", serverName)
        .eq("state", "active")
        .maybeSingle();
      if (error) return { ok: false, error };
      return { ok: true, data: (data as ChatHandleRow | null) ?? null };
    },

    async findByServerHandle(serverName, handle) {
      const { data, error } = await table()
        .select(MATRIX_CHAT_HANDLE_COLUMNS)
        .eq("server_name", serverName)
        .eq("handle", handle)
        .maybeSingle();
      if (error) return { ok: false, error };
      return { ok: true, data: (data as ChatHandleRow | null) ?? null };
    },

    async insertActive(row, now) {
      const { data, error } = await table()
        .insert({
          id: row.id,
          owner_user_id: row.ownerUserId,
          server_name: row.serverName,
          handle: row.handle,
          state: "active",
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
          retired_at: null,
        })
        .select(MATRIX_CHAT_HANDLE_COLUMNS)
        .single();
      if (error) {
        if ((error as { code?: unknown }).code === UNIQUE_VIOLATION) return { ok: true, data: "duplicate" };
        return { ok: false, error };
      }
      return { ok: true, data: data as ChatHandleRow };
    },

    async retire(id, now) {
      const { data, error } = await table()
        .update({ state: "retired", retired_at: now.toISOString(), updated_at: now.toISOString() })
        .eq("id", id)
        .eq("state", "active")
        .select(MATRIX_CHAT_HANDLE_COLUMNS)
        .maybeSingle();
      if (error) return { ok: false, error };
      return { ok: true, data: (data as ChatHandleRow | null) ?? null };
    },

    async restoreActive(id, now) {
      const { data, error } = await table()
        .update({ state: "active", retired_at: null, updated_at: now.toISOString() })
        .eq("id", id)
        .eq("state", "retired")
        .select(MATRIX_CHAT_HANDLE_COLUMNS)
        .maybeSingle();
      if (error) return { ok: false, error };
      return { ok: true, data: (data as ChatHandleRow | null) ?? null };
    },

    async searchActiveByHandlePrefix(serverName, prefix, excludeOwnerId, limit) {
      const { data, error } = await table()
        .select(MATRIX_CHAT_HANDLE_COLUMNS)
        .eq("server_name", serverName)
        .eq("state", "active")
        .ilike("handle", `${escapeLikePrefix(prefix)}%`)
        .neq("owner_user_id", excludeOwnerId)
        .order("handle", { ascending: true })
        .limit(limit);
      if (error) return { ok: false, error };
      return { ok: true, data: (data ?? []) as ChatHandleRow[] };
    },

    async findActiveForOwners(ownerUserIds, serverName) {
      const out: ChatHandleRow[] = [];
      for (let i = 0; i < ownerUserIds.length; i += 500) {
        const { data, error } = await table()
          .select(MATRIX_CHAT_HANDLE_COLUMNS)
          .in("owner_user_id", ownerUserIds.slice(i, i + 500))
          .eq("server_name", serverName)
          .eq("state", "active");
        if (error) return { ok: false, error };
        out.push(...((data ?? []) as ChatHandleRow[]));
      }
      return { ok: true, data: out };
    },
  };
}

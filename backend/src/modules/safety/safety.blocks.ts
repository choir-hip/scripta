import type { Db } from "../../lib/db";
import {
  failure,
  internalFailure,
  ok,
  type ServiceResult,
} from "../../lib/serviceResult";
import {
  auditWriter,
  isValidServerName,
  isValidUuid,
  normalizeServerName,
  parseMatrixUserId,
} from "./safety.shared";
import {
  SAFETY_BLOCK_KINDS,
  type AddUserBlockInput,
  type ListUserBlocksInput,
  type RemoveUserBlockInput,
  type SafetyBlockEntry,
  type SafetyBlockKind,
  type SafetyBlockRow,
  type SafetyServiceDeps,
} from "./safety.types";

const SAFETY_BLOCKS_TABLE = "safety_blocks";
const SAFETY_BLOCK_COLUMNS = "id, blocker_user_id, block_kind, target, created_at";
const BLOCK_KIND_SET = new Set<string>(SAFETY_BLOCK_KINDS);

function toBlockEntry(row: SafetyBlockRow): SafetyBlockEntry {
  return {
    id: row.id,
    blockKind: row.block_kind,
    target: row.target,
    createdAt: row.created_at,
  };
}

/** List the caller's user and server block records. */
export async function listUserBlocks(
  db: Db,
  input: ListUserBlocksInput,
): Promise<ServiceResult<SafetyBlockEntry[]>> {
  const { data, error } = await db
    .from(SAFETY_BLOCKS_TABLE)
    .select(SAFETY_BLOCK_COLUMNS)
    .eq("blocker_user_id", input.userId)
    .order("created_at", { ascending: false });

  if (error) return internalFailure(error);
  const rows = (data ?? []) as SafetyBlockRow[];
  return ok(rows.map(toBlockEntry));
}

/** Idempotently create a user or server block record for the caller. */
export async function addUserBlock(
  db: Db,
  input: AddUserBlockInput,
  deps?: SafetyServiceDeps,
): Promise<ServiceResult<SafetyBlockEntry>> {
  if (typeof input.blockKind !== "string" || !BLOCK_KIND_SET.has(input.blockKind)) {
    return failure(
      "validation",
      "blockKind must be 'user' or 'server'.",
      "invalid_block_kind",
    );
  }
  const blockKind = input.blockKind as SafetyBlockKind;

  let normalizedTarget: string;
  if (blockKind === "user") {
    const parsed = parseMatrixUserId(input.target);
    if (!parsed) {
      return failure(
        "validation",
        "target must be a valid Matrix user ID (@user:server).",
        "invalid_block_target",
      );
    }
    normalizedTarget = parsed.userId;
  } else {
    if (!isValidServerName(input.target)) {
      return failure(
        "validation",
        "target must be a valid Matrix server name.",
        "invalid_block_target",
      );
    }
    normalizedTarget = normalizeServerName(input.target);
  }

  const { data: inserted, error: upsertError } = await db
    .from(SAFETY_BLOCKS_TABLE)
    .upsert(
      {
        blocker_user_id: input.userId,
        block_kind: blockKind,
        target: normalizedTarget,
      },
      {
        onConflict: "blocker_user_id,block_kind,target",
        ignoreDuplicates: true,
      },
    )
    .select(SAFETY_BLOCK_COLUMNS)
    .maybeSingle();

  if (upsertError) return internalFailure(upsertError);

  if (inserted) {
    const row = inserted as SafetyBlockRow;
    await auditWriter(db, deps)({
      userId: input.userId,
      action: "safety.block.created",
      surface: "safety",
      detail: {
        blockId: row.id,
        blockKind: row.block_kind,
        target: row.target,
      },
    });
    return ok(toBlockEntry(row));
  }

  const { data: existing, error: selectError } = await db
    .from(SAFETY_BLOCKS_TABLE)
    .select(SAFETY_BLOCK_COLUMNS)
    .eq("blocker_user_id", input.userId)
    .eq("block_kind", blockKind)
    .eq("target", normalizedTarget)
    .single();

  if (selectError) return internalFailure(selectError);
  return ok(toBlockEntry(existing as SafetyBlockRow));
}

/** Remove one of the caller's own block records. */
export async function removeUserBlock(
  db: Db,
  input: RemoveUserBlockInput,
  deps?: SafetyServiceDeps,
): Promise<ServiceResult<{ removed: true }>> {
  if (!isValidUuid(input.blockId)) {
    return failure(
      "validation",
      "blockId must be a valid UUID.",
      "invalid_block_id",
    );
  }

  const { data, error } = await db
    .from(SAFETY_BLOCKS_TABLE)
    .delete()
    .eq("id", input.blockId)
    .eq("blocker_user_id", input.userId)
    .select("id, block_kind")
    .maybeSingle();

  if (error) return internalFailure(error);
  if (!data) {
    return failure("not_found", "Block record not found.", "block_not_found");
  }

  const deleted = data as { id: string; block_kind: SafetyBlockKind };
  await auditWriter(db, deps)({
    userId: input.userId,
    action: "safety.block.removed",
    surface: "safety",
    detail: {
      blockId: deleted.id,
      blockKind: deleted.block_kind,
    },
  });

  return ok({ removed: true });
}

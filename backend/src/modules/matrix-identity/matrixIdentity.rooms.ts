// Homeserver room membership lookups made with the bridge's admin token.
// Kept inside matrix-identity so no other module calls Synapse directly.
import type { MatrixIdentityConfig } from "../../lib/matrixIdentityConfig";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import { describeFailure, homeserverFor, readyMatrixIdentityConfig } from "./matrixIdentity.context";
import type { HomeserverAdmin } from "./matrixIdentity.homeserver";

export interface HomeserverRoomOverrides {
  config?: MatrixIdentityConfig | null;
  homeserver?: Pick<HomeserverAdmin, "listRoomMembers">;
}

/**
 * List the joined Matrix user IDs in `roomId` via Synapse's admin room
 * members endpoint (`GET /_synapse/admin/v1/rooms/:roomId/members`).
 */
export async function listHomeserverRoomMembers(
  roomId: string,
  overrides: HomeserverRoomOverrides = {},
): Promise<ServiceResult<string[]>> {
  const config = overrides.config === undefined ? readyMatrixIdentityConfig() : overrides.config;
  const homeserver = overrides.homeserver ?? (config ? homeserverFor(config) : null);
  if (!homeserver) {
    return failure("unavailable", "Chat homeserver is not configured.", "chat_identity_unavailable");
  }
  const result = await homeserver.listRoomMembers(roomId);
  if (!result.ok) {
    if (result.failure.kind === "not_found") {
      return failure("not_found", "Chat room not found.", "chat_room_not_found");
    }
    return internalFailure(
      new Error(`homeserver room members lookup failed: ${describeFailure(result.failure)}`),
    );
  }
  return ok(result.data);
}

/**
 * Check whether `matrixUserId` is currently a joined member of `roomId`
 * using the bridge's homeserver admin lookup.
 */
export async function checkHomeserverRoomMembership(
  roomId: string,
  matrixUserId: string,
  overrides: HomeserverRoomOverrides = {},
): Promise<ServiceResult<{ joined: boolean }>> {
  const members = await listHomeserverRoomMembers(roomId, overrides);
  if (!members.ok) return members;
  return ok({ joined: members.data.includes(matrixUserId) });
}

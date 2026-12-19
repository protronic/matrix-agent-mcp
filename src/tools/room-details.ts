import { computeRoomName } from "../core/room-name.js";
import type { MatrixClient } from "../matrix/types.js";
import type { CachedRoomDetails, Session } from "../session.js";

/** Load and cache the room name and joined-member metadata shared by tools. */
export async function loadRoomDetails(
  session: Session,
  client: MatrixClient,
  ownUserId: string,
  roomId: string,
  signal: AbortSignal,
): Promise<CachedRoomDetails> {
  const cached = session.roomDetailsCache.get(roomId);
  if (cached) {
    return cached;
  }

  const [name, canonicalAlias, membersResponse] = await Promise.all([
    client.roomState(roomId, "m.room.name", "", signal),
    client.roomState(roomId, "m.room.canonical_alias", "", signal),
    client.joinedMembers(roomId, signal),
  ]);
  const members = membersResponse.joined;
  const details: CachedRoomDetails = {
    name: computeRoomName({
      roomId,
      name,
      canonicalAlias,
      members,
      ownUserId,
    }),
    members,
  };
  session.roomDetailsCache.set(roomId, details);
  return details;
}

/** Convert joined-member objects to the display-name map used by the timeline. */
export function displayNamesOf(
  details: CachedRoomDetails,
): Readonly<Record<string, string | null | undefined>> {
  return Object.fromEntries(
    Object.entries(details.members).map(([userId, member]) => [
      userId,
      member.display_name,
    ]),
  );
}

export interface RoomNameInput {
  roomId: string;
  /** Content of m.room.name, or null/undefined when not set. */
  name?: Record<string, unknown> | null;
  /** Content of m.room.canonical_alias, or null/undefined when not set. */
  canonicalAlias?: Record<string, unknown> | null;
  /** Joined members as returned by /joined_members (`joined`). */
  members?: Readonly<Record<string, { display_name?: string | null }>>;
  /** The own account, excluded from the member-based name. */
  ownUserId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function formatMemberNames(names: readonly string[]): string {
  const first = names[0];
  if (first === undefined) {
    return "";
  }
  const second = names[1];
  if (second === undefined) {
    return first;
  }

  const remaining = names.length - 2;
  if (remaining === 0) {
    return `${first} and ${second}`;
  }
  return `${first}, ${second} and ${remaining} ${remaining === 1 ? "other" : "others"}`;
}

/** Calculate a room name from state and joined members, without network access. */
export function computeRoomName(input: RoomNameInput): string {
  const roomId = typeof input?.roomId === "string" ? input.roomId : "";

  const nameContent: unknown = input?.name;
  const name = isRecord(nameContent) ? trimmedString(nameContent.name) : undefined;
  if (name !== undefined) {
    return name;
  }

  const aliasContent: unknown = input?.canonicalAlias;
  const alias = isRecord(aliasContent) ? trimmedString(aliasContent.alias) : undefined;
  if (alias !== undefined) {
    return alias;
  }

  const members: unknown = input?.members;
  if (!isRecord(members)) {
    return roomId;
  }

  const ownUserId = typeof input?.ownUserId === "string" ? input.ownUserId : undefined;
  const names: string[] = [];
  for (const [userId, member] of Object.entries(members)) {
    if (userId.length === 0 || userId === ownUserId) {
      continue;
    }
    const displayName = isRecord(member) ? trimmedString(member.display_name) : undefined;
    names.push(displayName ?? userId);
  }

  names.sort(compareStrings);
  return names.length > 0 ? formatMemberNames(names) : roomId;
}

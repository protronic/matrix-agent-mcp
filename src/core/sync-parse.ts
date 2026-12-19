import type { MessageEvent, SimpleEvent } from "./events.js";
import { SESSION_FIELD } from "./message-content.js";
import type { SyncResponse } from "../matrix/types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseMessage(roomId: string, value: unknown): MessageEvent | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const eventType = value.type;
  if (eventType !== "m.room.message" && eventType !== "m.room.encrypted") {
    return undefined;
  }

  const eventId = nonEmptyString(value.event_id);
  const sender = nonEmptyString(value.sender);
  if (eventId === undefined || sender === undefined || !isRecord(value.content)) {
    return undefined;
  }

  const content = value.content;
  const relation = isRecord(content["m.relates_to"])
    ? content["m.relates_to"]
    : undefined;
  const inReplyTo = relation !== undefined && isRecord(relation["m.in_reply_to"])
    ? relation["m.in_reply_to"]
    : undefined;
  const threadId = relation?.rel_type === "m.thread"
    ? nonEmptyString(relation.event_id)
    : undefined;
  const replyTo = inReplyTo === undefined
    ? undefined
    : nonEmptyString(inReplyTo.event_id);
  const msgtype = typeof content.msgtype === "string" ? content.msgtype : undefined;
  const sessionName = typeof content[SESSION_FIELD] === "string"
    ? content[SESSION_FIELD]
    : undefined;

  const mentions = content["m.mentions"];
  const rawUserIds = isRecord(mentions) ? mentions.user_ids : undefined;
  const mentionedUserIds = Array.isArray(rawUserIds)
    ? rawUserIds.filter((userId: unknown): userId is string => typeof userId === "string")
    : [];

  return {
    kind: "message",
    roomId,
    eventId,
    sender,
    timestamp: typeof value.origin_server_ts === "number" &&
      Number.isFinite(value.origin_server_ts)
      ? value.origin_server_ts
      : 0,
    eventType,
    ...(msgtype === undefined ? {} : { msgtype }),
    body: typeof content.body === "string" ? content.body : "",
    ...(threadId === undefined ? {} : { threadId }),
    ...(replyTo === undefined ? {} : { replyTo }),
    replyIsFallback: relation?.is_falling_back === true,
    isEdit: relation?.rel_type === "m.replace" ||
      Object.prototype.hasOwnProperty.call(content, "m.new_content"),
    mentionedUserIds,
    ...(sessionName === undefined ? {} : { sessionName }),
  };
}

function findInviter(room: unknown, ownUserId: string): string | undefined {
  if (!isRecord(room) || !isRecord(room.invite_state)) {
    return undefined;
  }
  const events = room.invite_state.events;
  if (!Array.isArray(events)) {
    return undefined;
  }

  for (const value of events) {
    if (!isRecord(value) || value.type !== "m.room.member" || value.state_key !== ownUserId) {
      continue;
    }
    if (!isRecord(value.content) || value.content.membership !== "invite") {
      continue;
    }
    return nonEmptyString(value.sender);
  }
  return undefined;
}

/** Convert the untrusted JSON shape of a /sync response into simple events. */
export function parseSyncResponse(response: SyncResponse, ownUserId: string): SimpleEvent[] {
  const result: SimpleEvent[] = [];
  if (!isRecord(response) || !isRecord(response.rooms)) {
    return result;
  }

  const rooms = response.rooms;
  if (isRecord(rooms.join)) {
    for (const [roomId, room] of Object.entries(rooms.join)) {
      if (!isRecord(room) || !isRecord(room.timeline) || !Array.isArray(room.timeline.events)) {
        continue;
      }
      for (const value of room.timeline.events) {
        const message = parseMessage(roomId, value);
        if (message !== undefined) {
          result.push(message);
        }
      }
    }
  }

  if (isRecord(rooms.invite)) {
    for (const [roomId, room] of Object.entries(rooms.invite)) {
      const inviter = findInviter(room, ownUserId);
      result.push({
        kind: "invite",
        roomId,
        ...(inviter === undefined ? {} : { inviter }),
      });
    }
  }

  if (isRecord(rooms.leave)) {
    for (const roomId of Object.keys(rooms.leave)) {
      result.push({ kind: "leave", roomId });
    }
  }

  return result;
}

import type { MatrixEvent } from "../matrix/types.js";

export const SESSION_FIELD = "io.github.protronic.agent.session";
export const OPENCLOUD_FILE_FIELD = "io.github.protronic.opencloud.file";
export const ENCRYPTED_NOTICE = "encrypted, not supported";

export interface TimelineEntry {
  eventId: string;
  sender: string;
  /** Display name, when known. */
  senderName?: string;
  /** ISO 8601 (UTC) from origin_server_ts. */
  time: string;
  kind: "message" | "encrypted";
  /** msgtype for messages (m.text, m.notice, m.image, …). */
  msgtype?: string;
  /** Text to show. For encrypted events the notice. */
  text: string;
  /** Thread root, from m.relates_to with rel_type m.thread. */
  threadId?: string;
  /** Event replied to (m.in_reply_to), not for thread fallbacks. */
  replyTo?: string;
  /** From io.github.protronic.agent.session, when present. */
  sessionName?: string;
}

export type DisplayNames =
  | ReadonlyMap<string, string>
  | Readonly<Record<string, string | null | undefined>>;

interface Relation {
  relType?: string;
  eventId?: string;
  replyTo?: string;
  isFallingBack: boolean;
}

interface EntryText {
  kind: TimelineEntry["kind"];
  msgtype?: string;
  text: string;
}

const TEXT_MSGTYPES: ReadonlySet<string> = new Set(["m.text", "m.notice", "m.emote"]);
const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Return the original string, but reject empty and whitespace-only values. */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readRelation(content: Record<string, unknown>): Relation {
  const value = content["m.relates_to"];
  if (!isRecord(value)) {
    return { isFallingBack: false };
  }

  const inReplyTo = value["m.in_reply_to"];
  return {
    relType: nonEmptyString(value.rel_type),
    eventId: nonEmptyString(value.event_id),
    replyTo: isRecord(inReplyTo) ? nonEmptyString(inReplyTo.event_id) : undefined,
    isFallingBack: value.is_falling_back === true,
  };
}

function isoTime(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) {
      return date.toISOString();
    }
  }
  return EPOCH_ISO;
}

function lookupDisplayName(
  displayNames: DisplayNames | undefined,
  sender: string,
): string | undefined {
  if (!isRecord(displayNames)) {
    return undefined;
  }

  try {
    let value: unknown;
    const possibleMap = displayNames as unknown as ReadonlyMap<string, unknown>;
    if (typeof possibleMap.get === "function") {
      value = possibleMap.get(sender);
    } else {
      if (!Object.prototype.hasOwnProperty.call(displayNames, sender)) {
        return undefined;
      }
      value = displayNames[sender];
    }
    return nonEmptyString(value);
  } catch {
    return undefined;
  }
}

function createEntry(
  event: Record<string, unknown>,
  content: Record<string, unknown>,
  relation: Relation,
  displayNames: DisplayNames | undefined,
  entryText: EntryText,
): TimelineEntry {
  const sender = stringOrEmpty(event.sender);
  const senderName = lookupDisplayName(displayNames, sender);
  const sessionName = nonEmptyString(content[SESSION_FIELD]);
  const threadId = relation.relType === "m.thread" ? relation.eventId : undefined;
  const replyTo =
    relation.relType === "m.thread" && relation.isFallingBack
      ? undefined
      : relation.replyTo;

  return {
    eventId: stringOrEmpty(event.event_id),
    sender,
    ...(senderName === undefined ? {} : { senderName }),
    time: isoTime(event.origin_server_ts),
    kind: entryText.kind,
    ...(entryText.msgtype === undefined ? {} : { msgtype: entryText.msgtype }),
    text: entryText.text,
    ...(threadId === undefined ? {} : { threadId }),
    ...(replyTo === undefined ? {} : { replyTo }),
    ...(sessionName === undefined ? {} : { sessionName }),
  };
}

function messageText(msgtype: string, body: string): string {
  if (TEXT_MSGTYPES.has(msgtype)) {
    return body;
  }
  return body.length > 0 ? `[${msgtype}] ${body}` : `[${msgtype}]`;
}

/** Convert supported room events without fetching or interpreting attachments. */
export function toTimelineEntries(
  events: readonly MatrixEvent[],
  displayNames?: DisplayNames,
): TimelineEntry[] {
  if (!Array.isArray(events)) {
    return [];
  }

  const entries: TimelineEntry[] = [];
  for (const value of events) {
    const event: unknown = value;
    if (!isRecord(event)) {
      continue;
    }

    const type = event.type;
    if (type !== "m.room.message" && type !== "m.room.encrypted") {
      continue;
    }

    const content = isRecord(event.content) ? event.content : {};
    const relation = readRelation(content);
    if (relation.relType === "m.replace") {
      continue;
    }

    if (type === "m.room.encrypted") {
      entries.push(
        createEntry(event, content, relation, displayNames, {
          kind: "encrypted",
          text: ENCRYPTED_NOTICE,
        }),
      );
      continue;
    }

    const msgtype = nonEmptyString(content.msgtype);
    if (msgtype === undefined) {
      continue;
    }
    const body = typeof content.body === "string" ? content.body : "";
    entries.push(
      createEntry(event, content, relation, displayNames, {
        kind: "message",
        msgtype,
        text: messageText(msgtype, body),
      }),
    );
  }
  return entries;
}

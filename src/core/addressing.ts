import type { MessageEvent } from "./events.js";
import { isAllowedSender } from "./senders.js";

export type ReplyTarget = "this_session" | "other_session" | "none";
export type ReplyTargetState = ReplyTarget | "unknown";

export interface DeliveryContext {
  /** Full ID of the signed-in account, for example "@bot:example.org". */
  userId: string;
  /** Localpart reported by whoami; never a hard-coded bot name. */
  localpart: string;
  /** Undefined means that no message is delivered. */
  sessionName?: string;
  allowedSenders: readonly string[];
  attachedRooms: { has(roomId: string): boolean };
  /** Classification of the reply target, or unknown when it has not been loaded. */
  replyTarget(eventId: string): ReplyTargetState;
}

export type DeliveryRule = "session_address" | "account_mention" | "reply";
export type RejectReason =
  | "sender_not_allowed"
  | "own_message"
  | "encrypted"
  | "not_text"
  | "notice"
  | "edit"
  | "no_session_name"
  | "not_addressed";
export type DeliveryDecision =
  | { deliver: true; rule: DeliveryRule }
  | { deliver: false; reason: RejectReason };

interface DeliveryEvaluation {
  decision: DeliveryDecision;
  needsReplyLookup: boolean;
}

// Word characters are Unicode letters, Unicode numbers, and underscore. In
// particular, this is not the ASCII-only \w class from JavaScript regular
// expressions. A hyphen is additionally forbidden after an address or a plain
// localpart mention so that a longer session address is not a partial match.
const WORD_BEFORE = String.raw`(?<![\p{L}\p{N}_])`;
const WORD_AFTER = String.raw`(?![\p{L}\p{N}_])`;
const WORD_OR_HYPHEN_AFTER = String.raw`(?![\p{L}\p{N}_-])`;
const SERVER_NAME_PUNCTUATION: ReadonlySet<string> = new Set([".", "-", ":", "[", "]"]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasSessionAddress(
  message: MessageEvent,
  context: DeliveryContext,
  sessionName: string,
): boolean {
  const localpart = escapeRegExp(context.localpart);
  const name = escapeRegExp(sessionName);
  const expression = new RegExp(
    `${WORD_BEFORE}@${localpart}-${name}${WORD_OR_HYPHEN_AFTER}`,
    "iu",
  );
  return expression.test(message.body);
}

function hasFullUserIdMention(message: MessageEvent, context: DeliveryContext): boolean {
  if (context.userId.length === 0) {
    return false;
  }
  const expression = new RegExp(
    `${WORD_BEFORE}${escapeRegExp(context.userId)}${WORD_AFTER}`,
    "iu",
  );
  return expression.test(message.body);
}

function ownServerName(userId: string): string | undefined {
  const separator = userId.indexOf(":");
  return separator === -1 ? undefined : userId.slice(separator + 1);
}

function isServerNameCharacter(character: string | undefined): boolean {
  if (character === undefined) {
    return false;
  }
  return (
    (character >= "0" && character <= "9") ||
    (character >= "A" && character <= "Z") ||
    (character >= "a" && character <= "z") ||
    SERVER_NAME_PUNCTUATION.has(character)
  );
}

/** Read the server-name characters immediately following a localpart colon. */
function readServerName(value: string): string {
  let end = 0;
  while (isServerNameCharacter(value[end])) {
    end += 1;
  }
  return value.slice(0, end);
}

function hasPlainLocalpartMention(message: MessageEvent, context: DeliveryContext): boolean {
  const expression = new RegExp(
    `${WORD_BEFORE}@${escapeRegExp(context.localpart)}${WORD_OR_HYPHEN_AFTER}`,
    "giu",
  );
  const ownServer = ownServerName(context.userId);

  for (const match of message.body.matchAll(expression)) {
    if (match.index === undefined) {
      continue;
    }
    const suffix = message.body.slice(match.index + match[0].length);
    if (!suffix.startsWith(":")) {
      return true;
    }

    // A colon followed by a server name makes this a full user ID, not a plain
    // localpart mention. Full own IDs were already checked above. A colon with
    // no server name (for example before whitespace or a comma) remains a plain
    // mention. Continue after a different server so a later mention can match.
    const serverName = readServerName(suffix.slice(1));
    if (serverName.length === 0) {
      return true;
    }
    if (
      ownServer !== undefined &&
      serverName.toLowerCase() === ownServer.toLowerCase()
    ) {
      return true;
    }
  }
  return false;
}

function realReplyTo(message: MessageEvent): string | undefined {
  const replyTo = message.replyTo;
  return replyTo !== undefined && replyTo.length > 0 && !message.replyIsFallback
    ? replyTo
    : undefined;
}

interface AccountMentionEvaluation {
  mentioned: boolean;
  needsReplyLookup: boolean;
}

function evaluateAccountMention(
  message: MessageEvent,
  context: DeliveryContext,
): AccountMentionEvaluation {
  // An explicit text mention always counts, including on a reply to another
  // session. Check it before the structured mention so it needs no lookup.
  if (hasFullUserIdMention(message, context) || hasPlainLocalpartMention(message, context)) {
    return { mentioned: true, needsReplyLookup: false };
  }
  if (!message.mentionedUserIds.includes(context.userId)) {
    return { mentioned: false, needsReplyLookup: false };
  }

  const replyTo = realReplyTo(message);
  if (replyTo === undefined) {
    return { mentioned: true, needsReplyLookup: false };
  }
  const target = context.replyTarget(replyTo);
  return {
    // Unknown is provisional: delivery may need to be withdrawn after lookup.
    mentioned: target !== "other_session",
    needsReplyLookup: target === "unknown",
  };
}

/**
 * Return whether the event content mentions the account for this session. Room
 * attachment is a separate condition for the account_mention delivery rule.
 * A structured mention alone does not count for a real reply to another session.
 */
export function isAccountMentioned(
  message: MessageEvent,
  context: DeliveryContext,
): boolean {
  return evaluateAccountMention(message, context).mentioned;
}

function rejected(reason: RejectReason): DeliveryEvaluation {
  return { decision: { deliver: false, reason }, needsReplyLookup: false };
}

function delivered(rule: DeliveryRule): DeliveryEvaluation {
  return { decision: { deliver: true, rule }, needsReplyLookup: false };
}

/** Evaluate all checks in their mandated order, including reply lookup state. */
function evaluateDelivery(
  message: MessageEvent,
  context: DeliveryContext,
): DeliveryEvaluation {
  if (!isAllowedSender(message.sender, context.allowedSenders)) {
    return rejected("sender_not_allowed");
  }
  if (message.sender === context.userId) {
    return rejected("own_message");
  }
  if (message.eventType === "m.room.encrypted") {
    return rejected("encrypted");
  }
  if (message.msgtype === "m.notice") {
    return rejected("notice");
  }
  if (message.isEdit) {
    return rejected("edit");
  }
  if (message.eventType !== "m.room.message" || message.msgtype !== "m.text") {
    return rejected("not_text");
  }

  const sessionName = context.sessionName;
  if (sessionName === undefined || sessionName.length === 0) {
    return rejected("no_session_name");
  }

  if (hasSessionAddress(message, context, sessionName)) {
    return delivered("session_address");
  }

  const accountMention = evaluateAccountMention(message, context);
  if (accountMention.mentioned && context.attachedRooms.has(message.roomId)) {
    return {
      decision: { deliver: true, rule: "account_mention" },
      needsReplyLookup: accountMention.needsReplyLookup,
    };
  }

  const replyTo = realReplyTo(message);
  if (replyTo !== undefined) {
    const target = context.replyTarget(replyTo);
    if (target === "this_session") {
      return delivered("reply");
    }
    return {
      decision: { deliver: false, reason: "not_addressed" },
      needsReplyLookup: target === "unknown",
    };
  }
  return rejected("not_addressed");
}

export function decideDelivery(
  message: MessageEvent,
  context: DeliveryContext,
): DeliveryDecision {
  return evaluateDelivery(message, context).decision;
}

/**
 * Return whether an eligible non-fallback reply needs its target fetched once.
 * This includes a structured account mention whose delivery depends on whether
 * the target belongs to another session. After fetching, evaluate again.
 */
export function needsReplyLookup(
  message: MessageEvent,
  context: DeliveryContext,
): boolean {
  return evaluateDelivery(message, context).needsReplyLookup;
}

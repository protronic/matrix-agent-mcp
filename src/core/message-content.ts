import type { MessageContent } from "../matrix/types.js";
import { markdownToHtml } from "./format.js";

export const SESSION_FIELD = "io.github.protronic.agent.session";
export const DEFAULT_MAX_TEXT_LENGTH = 16000;
export const MAX_EVENT_CONTENT_BYTES: number = 48000;

export class MessageContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessageContentError";
  }
}

export interface BuildMessageContentInput {
  text: string;
  sessionName?: string;
  /** Visible "[name] " prefix; default true. Ignored without sessionName. */
  showPrefix?: boolean;
  replyTo?: string;
  threadId?: string;
  maxTextLength?: number; // default DEFAULT_MAX_TEXT_LENGTH
}

const HTML_REPLACEMENTS: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapePrefix(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_REPLACEMENTS[character] ?? character);
}

/** Put the visible prefix first without putting block elements inside a p. */
function addPrefix(formatted: string, prefix: string): string {
  const escaped = escapePrefix(prefix);
  if (formatted.startsWith("<p>")) {
    return `<p>${escaped}${formatted.slice(3)}`;
  }
  // A text node before a heading, list, pre, table, or other block is a valid
  // HTML fragment and keeps the prefix visible before that block.
  return `${escaped}${formatted}`;
}

/** Build a complete m.text content object, including size validation. */
export function buildMessageContent(input: BuildMessageContentInput): MessageContent {
  const { text } = input;
  if (text.trim().length === 0) {
    throw new MessageContentError("Message text must not be empty or whitespace.");
  }

  const maxTextLength = input.maxTextLength ?? DEFAULT_MAX_TEXT_LENGTH;
  if (text.length > maxTextLength) {
    throw new MessageContentError(
      `Message text is too long: ${text.length} characters, limit is ${maxTextLength}.`,
    );
  }

  const sessionName = input.sessionName !== undefined && input.sessionName.length > 0
    ? input.sessionName
    : undefined;
  const prefix = sessionName !== undefined && (input.showPrefix ?? true)
    ? `[${sessionName}] `
    : "";
  const formatted = markdownToHtml(text);
  const replyTo = input.replyTo || undefined;
  const threadId = input.threadId || undefined;

  const content: MessageContent = {
    msgtype: "m.text",
    body: `${prefix}${text}`,
    format: "org.matrix.custom.html",
    formatted_body: prefix ? addPrefix(formatted, prefix) : formatted,
    ...(sessionName === undefined ? {} : { [SESSION_FIELD]: sessionName }),
    "m.mentions": {},
  };

  if (threadId !== undefined) {
    content["m.relates_to"] = {
      rel_type: "m.thread",
      event_id: threadId,
      "m.in_reply_to": { event_id: replyTo ?? threadId },
      is_falling_back: replyTo === undefined,
    };
  } else if (replyTo !== undefined) {
    content["m.relates_to"] = {
      "m.in_reply_to": { event_id: replyTo },
    };
  }

  const bytes = Buffer.byteLength(JSON.stringify(content), "utf8");
  if (bytes > MAX_EVENT_CONTENT_BYTES) {
    throw new MessageContentError(
      `Message content is too large: ${bytes} bytes, limit is ${MAX_EVENT_CONTENT_BYTES}.`,
    );
  }
  return content;
}

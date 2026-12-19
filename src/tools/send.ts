import * as z from "zod";
import {
  buildMessageContent,
  DEFAULT_MAX_TEXT_LENGTH,
  MessageContentError,
} from "../core/message-content.js";
import { singleLine } from "./formatting.js";
import { toolErrorResult } from "./matrix-errors.js";
import { errorResult, textResult } from "./results.js";
import { eventIdSchema, roomIdSchema } from "./room-id.js";
import type { ToolContext, ToolDefinition, ToolResult } from "./types.js";

export const matrixSendInputSchema = z.object({
  room_id: roomIdSchema,
  text: z.string().min(1, "text must not be empty").refine(
    (value) => value.trim().length > 0,
    "text must not be empty or whitespace",
  ).describe(`Message text; maximum ${DEFAULT_MAX_TEXT_LENGTH} characters`),
  reply_to: eventIdSchema.optional().describe(
    "Optional event ID to reply to; copy event_id from a pushed message",
  ),
  thread_id: eventIdSchema.optional().describe(
    "Optional thread event ID; copy thread_id from a pushed message when present",
  ),
}).strict();

export const matrixSendOutputSchema = z.object({
  event_id: z.string().describe("Event ID returned by the homeserver"),
  room_id: z.string().describe("Room ID in which the event was sent"),
  thread_id: z.string().optional().describe("Thread ID, when requested"),
  reply_to: z.string().optional().describe("Reply target, when requested"),
}).strict();

export type MatrixSendArgs = z.output<typeof matrixSendInputSchema>;

export interface MatrixSendData {
  event_id: string;
  room_id: string;
  thread_id?: string;
  reply_to?: string;
}

export function formatMatrixSend(data: MatrixSendData): string {
  const lines = [
    "Message sent successfully.",
    `Room ID: ${singleLine(data.room_id, 1024)}`,
    `Event ID: ${singleLine(data.event_id, 2048)}`,
  ];
  if (data.thread_id !== undefined) {
    lines.push(`Thread ID: ${singleLine(data.thread_id, 2048)}`);
  }
  if (data.reply_to !== undefined) {
    lines.push(`Reply to: ${singleLine(data.reply_to, 2048)}`);
  }
  return lines.join("\n");
}

export async function handleMatrixSend(
  args: MatrixSendArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const token = ctx.session.config?.accessToken;
  const secrets = token ? [token] : [];
  try {
    const ready = await ctx.session.ready(ctx.signal);
    const content = buildMessageContent({
      text: args.text,
      sessionName: ready.sessionName,
      showPrefix: ready.config?.sessionPrefix ?? true,
      replyTo: args.reply_to,
      threadId: args.thread_id,
    });
    // sendMessage creates one fresh UUID transaction ID. Do not retry here:
    // retry policy belongs to the client and must preserve idempotency.
    const response = await ready.client.sendMessage(args.room_id, content, ctx.signal);
    if (response.event_id.length === 0) {
      throw new Error("Homeserver returned an empty event ID");
    }
    ctx.session.rememberSentEvent(response.event_id);
    ctx.session.inbox.removeAnswered({
      roomId: args.room_id,
      ...(args.reply_to === undefined ? {} : { replyTo: args.reply_to }),
      ...(args.thread_id === undefined ? {} : { threadId: args.thread_id }),
    });
    const data: MatrixSendData = {
      event_id: response.event_id,
      room_id: args.room_id,
      ...(args.thread_id === undefined ? {} : { thread_id: args.thread_id }),
      ...(args.reply_to === undefined ? {} : { reply_to: args.reply_to }),
    };
    return textResult(
      formatMatrixSend(data),
      data as unknown as Record<string, unknown>,
      secrets,
    );
  } catch (error) {
    if (error instanceof MessageContentError) {
      return errorResult(error.message, undefined, secrets);
    }
    return toolErrorResult(error, ctx, {
      roomId: args.room_id,
      action: "while sending a message",
    });
  }
}

export const matrixSendTool: ToolDefinition<MatrixSendArgs> = {
  name: "matrix_send",
  description:
    `Send a Matrix room message with optional reply and thread relations. To answer a pushed message, use its room_id, set reply_to to its event_id, and pass thread_id when present. Answered queued entries are removed after a successful send to prevent duplicate handling. Requires a room ID beginning with '!', not an alias; message text is limited to ${DEFAULT_MAX_TEXT_LENGTH} characters.`,
  inputSchema: matrixSendInputSchema,
  outputSchema: matrixSendOutputSchema,
  handler: handleMatrixSend,
};

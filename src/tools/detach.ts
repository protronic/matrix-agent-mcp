import * as z from "zod";
import { singleLine } from "./formatting.js";
import { SYNC_UNAUTHORIZED_MESSAGE, toolErrorResult } from "./matrix-errors.js";
import { textResult } from "./results.js";
import { roomIdSchema } from "./room-id.js";
import type { ToolContext, ToolDefinition, ToolResult } from "./types.js";

export const matrixDetachInputSchema = z.object({
  room_id: roomIdSchema,
}).strict();

export const matrixDetachOutputSchema = z.object({
  room_id: z.string(),
  attached: z.literal(false),
  was_attached: z.boolean(),
  warning: z.string().optional(),
}).strict();

export type MatrixDetachArgs = z.output<typeof matrixDetachInputSchema>;

export interface MatrixDetachData {
  room_id: string;
  attached: false;
  was_attached: boolean;
  warning?: string;
}

export function formatMatrixDetach(data: MatrixDetachData): string {
  const lines = [
    data.was_attached
      ? "Matrix room detached from this instance."
      : "Matrix room was not attached; no change was needed.",
    `Room ID: ${singleLine(data.room_id, 1024)}`,
  ];
  if (data.warning) {
    lines.push(`Warning: ${singleLine(data.warning, 1000)}`);
  }
  return lines.join("\n");
}

export async function handleMatrixDetach(
  args: MatrixDetachArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const token = ctx.session.config?.accessToken;
  const secrets = token ? [token] : [];
  try {
    await ctx.session.ready(ctx.signal);
    const wasAttached = ctx.session.attachedRooms.delete(args.room_id);
    const warning = ctx.session.syncState === "unauthorized"
      ? SYNC_UNAUTHORIZED_MESSAGE
      : undefined;
    const data: MatrixDetachData = {
      room_id: args.room_id,
      attached: false,
      was_attached: wasAttached,
      ...(warning === undefined ? {} : { warning }),
    };
    return textResult(
      formatMatrixDetach(data),
      data as unknown as Record<string, unknown>,
      secrets,
    );
  } catch (error) {
    return toolErrorResult(error, ctx, {
      roomId: args.room_id,
      action: "while detaching the room",
    });
  }
}

export const matrixDetachTool: ToolDefinition<MatrixDetachArgs> = {
  name: "matrix_detach",
  description:
    "Detach a room from this server instance so plain account mentions are no longer delivered. This is local, idempotent, and is not an error when the room was not attached.",
  inputSchema: matrixDetachInputSchema,
  outputSchema: matrixDetachOutputSchema,
  requiresHomeserver: false,
  handler: handleMatrixDetach,
};

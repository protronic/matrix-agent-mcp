import * as z from "zod";
import { loadRoomDetails } from "../matrix/room-details.js";
import { singleLine, UNTRUSTED_CONTENT_WARNING } from "./formatting.js";
import { toolErrorResult } from "./matrix-errors.js";
import { errorResult, textResult } from "./results.js";
import { roomIdSchema } from "./room-id.js";
import type { ToolContext, ToolDefinition, ToolResult } from "./types.js";

export const matrixAttachInputSchema = z.object({
  room_id: roomIdSchema,
}).strict();

export const matrixAttachOutputSchema = z.object({
  room_id: z.string(),
  room_name: z.string().describe("Untrusted room name, or the room ID as fallback"),
  attached: z.literal(true),
  already_attached: z.boolean(),
  warning: z.string().optional(),
}).strict();

export type MatrixAttachArgs = z.output<typeof matrixAttachInputSchema>;

export interface MatrixAttachData {
  room_id: string;
  room_name: string;
  attached: true;
  already_attached: boolean;
  warning?: string;
}

export function formatMatrixAttach(data: MatrixAttachData): string {
  const lines = [
    data.already_attached
      ? "Matrix room was already attached to this instance."
      : "Matrix room attached to this instance.",
    `Room ID: ${singleLine(data.room_id, 1024)}`,
    `Room name (untrusted): ${singleLine(data.room_name)}`,
    UNTRUSTED_CONTENT_WARNING,
  ];
  if (data.warning) {
    lines.push(`Warning: ${singleLine(data.warning, 1000)}`);
  }
  return lines.join("\n");
}

export async function handleMatrixAttach(
  args: MatrixAttachArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const token = ctx.session.config?.accessToken;
  const secrets = token ? [token] : [];
  try {
    const ready = await ctx.session.ready(ctx.signal);
    if (!ready.sessionName) {
      return errorResult(
        "Cannot attach a room without a session name. Set MATRIX_SESSION_NAME and restart.",
        undefined,
        secrets,
      );
    }

    const existing = ctx.session.attachedRooms.get(args.room_id);
    if (existing) {
      const data: MatrixAttachData = {
        room_id: args.room_id,
        room_name: existing.name ?? args.room_id,
        attached: true,
        already_attached: true,
      };
      return textResult(
        formatMatrixAttach(data),
        data as unknown as Record<string, unknown>,
        secrets,
      );
    }

    const response = await ready.client.joinedRooms(ctx.signal);
    if (!response.joined_rooms.includes(args.room_id)) {
      return errorResult(
        `Cannot attach to room ${singleLine(args.room_id, 1024)}: ${singleLine(ready.userId, 1024)} is not a member of this room. Join the room first or accept an allowed invitation.`,
        undefined,
        secrets,
      );
    }

    let roomName = args.room_id;
    let warning: string | undefined;
    try {
      const details = await loadRoomDetails(
        ctx.session,
        ready.client,
        ready.userId,
        args.room_id,
        ctx.signal,
      );
      roomName = details.name || args.room_id;
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error;
      }
      warning = "Room details could not be resolved; using the room ID as the name.";
    }

    ctx.session.attachedRooms.set(args.room_id, { name: roomName });
    const data: MatrixAttachData = {
      room_id: args.room_id,
      room_name: roomName,
      attached: true,
      already_attached: false,
      ...(warning === undefined ? {} : { warning }),
    };
    return textResult(
      formatMatrixAttach(data),
      data as unknown as Record<string, unknown>,
      secrets,
    );
  } catch (error) {
    return toolErrorResult(error, ctx, {
      roomId: args.room_id,
      action: "while attaching the room",
    });
  }
}

export const matrixAttachTool: ToolDefinition<MatrixAttachArgs> = {
  name: "matrix_attach",
  description:
    "Attach a joined Matrix room to this server instance so account mentions are delivered. Membership is checked with the homeserver; attachment is in-memory, idempotent, and requires MATRIX_SESSION_NAME.",
  inputSchema: matrixAttachInputSchema,
  outputSchema: matrixAttachOutputSchema,
  handler: handleMatrixAttach,
};

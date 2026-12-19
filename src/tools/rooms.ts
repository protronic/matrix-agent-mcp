import * as z from "zod";
import { MatrixError } from "../matrix/client.js";
import type { MatrixClient } from "../matrix/types.js";
import { mapWithConcurrency } from "./concurrency.js";
import {
  formatMatrixError,
  formatUnknownToolError,
  toolErrorResult,
} from "./matrix-errors.js";
import { singleLine, UNTRUSTED_CONTENT_WARNING } from "./formatting.js";
import { textResult } from "./results.js";
import { loadRoomDetails } from "./room-details.js";
import type { ToolContext, ToolDefinition, ToolResult } from "./types.js";

export const ROOM_QUERY_CONCURRENCY = 4;

export const matrixRoomsInputSchema = z.object({}).strict();

const matrixRoomSchema = z.object({
  roomId: z.string().describe("Matrix room ID"),
  name: z.string().describe("Computed room name; untrusted chat content"),
  memberCount: z.number().int().nonnegative().nullable()
    .describe("Number of joined members, or null when the query failed"),
  connected: z.boolean().describe("Whether the session is attached to this room"),
  encrypted: z.boolean().nullable()
    .describe("Whether m.room.encryption is set; null when unknown"),
  error: z.string().optional().describe("Room-specific query warning"),
}).strict();

export const matrixRoomsOutputSchema = z.object({
  rooms: z.array(matrixRoomSchema).describe("Joined rooms sorted by name and ID"),
  warning: z.string().describe("Warning about untrusted room metadata"),
}).strict();

export interface MatrixRoomEntry {
  roomId: string;
  name: string;
  memberCount: number | null;
  connected: boolean;
  encrypted: boolean | null;
  error?: string;
}

export interface MatrixRoomsData {
  rooms: MatrixRoomEntry[];
  warning: string;
}

/** Format room metadata without allowing names to forge additional lines. */
export function formatMatrixRooms(data: MatrixRoomsData): string {
  const lines = ["Matrix rooms:", UNTRUSTED_CONTENT_WARNING];
  if (data.rooms.length === 0) {
    lines.push("No joined rooms.");
    return lines.join("\n");
  }

  for (const [index, room] of data.rooms.entries()) {
    const marker = `Room ${index + 1}`;
    lines.push(
      "",
      `--- ${marker} ---`,
      `Room ID: ${singleLine(room.roomId, 1024)}`,
      `Name (untrusted): ${singleLine(room.name)}`,
      `Members: ${room.memberCount === null ? "unknown" : room.memberCount}`,
      `Session connected: ${room.connected ? "yes" : "no"}`,
      `Encryption: ${room.encrypted === null ? "unknown" : room.encrypted ? "encrypted, not supported" : "not encrypted"}`,
    );
    if (room.error) {
      lines.push(`Room query warning: ${singleLine(room.error, 1000)}`);
    }
    lines.push(`--- End ${marker} ---`);
  }
  return lines.join("\n");
}

function compareRooms(left: MatrixRoomEntry, right: MatrixRoomEntry): number {
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  if (left.roomId < right.roomId) return -1;
  if (left.roomId > right.roomId) return 1;
  return 0;
}

async function queryRoom(
  roomId: string,
  ctx: ToolContext,
  client: MatrixClient,
  ownUserId: string,
): Promise<MatrixRoomEntry> {
  const connected = ctx.session.attachedRooms.has(roomId);
  const [detailsResult, encryptionResult] = await Promise.allSettled([
    loadRoomDetails(ctx.session, client, ownUserId, roomId, ctx.signal),
    client.roomState(roomId, "m.room.encryption", "", ctx.signal),
  ]);

  if (ctx.signal.aborted) {
    ctx.signal.throwIfAborted();
  }

  const secrets = ctx.session.config?.accessToken;
  const redactSecrets = secrets ? [secrets] : [];
  const warnings: string[] = [];
  let name = roomId;
  let memberCount: number | null = null;
  if (detailsResult.status === "fulfilled") {
    name = detailsResult.value.name;
    memberCount = Object.keys(detailsResult.value.members).length;
  } else {
    const error = detailsResult.reason as unknown;
    warnings.push(error instanceof MatrixError
      ? formatMatrixError(error, { roomId, action: "while querying room details", secrets: redactSecrets })
      : formatUnknownToolError(error, redactSecrets));
  }

  let encrypted: boolean | null = null;
  if (encryptionResult.status === "fulfilled") {
    encrypted = encryptionResult.value !== null;
  } else {
    const error = encryptionResult.reason as unknown;
    warnings.push(error instanceof MatrixError
      ? formatMatrixError(error, { roomId, action: "while querying encryption state", secrets: redactSecrets })
      : formatUnknownToolError(error, redactSecrets));
  }

  return {
    roomId,
    name: singleLine(name),
    memberCount,
    connected,
    encrypted,
    ...(warnings.length > 0 ? { error: warnings.join(" | ") } : {}),
  };
}

export async function handleMatrixRooms(
  _args: Record<string, never>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const token = ctx.session.config?.accessToken;
  const secrets = token ? [token] : [];
  try {
    const ready = await ctx.session.ready(ctx.signal);
    const response = await ready.client.joinedRooms(ctx.signal);
    const rooms = await mapWithConcurrency(
      response.joined_rooms,
      ROOM_QUERY_CONCURRENCY,
      (roomId) => queryRoom(roomId, ctx, ready.client, ready.userId),
    );
    rooms.sort(compareRooms);
    const data: MatrixRoomsData = { rooms, warning: UNTRUSTED_CONTENT_WARNING };
    return textResult(
      formatMatrixRooms(data),
      data as unknown as Record<string, unknown>,
      secrets,
    );
  } catch (error) {
    return toolErrorResult(error, ctx, { action: "while listing rooms" });
  }
}

export const matrixRoomsTool: ToolDefinition<Record<string, never>> = {
  name: "matrix_rooms",
  description:
    "List joined Matrix rooms with ID, untrusted name, joined-member count, session connection state, and encryption support. Room aliases are not accepted by other tools; use these IDs.",
  inputSchema: matrixRoomsInputSchema,
  outputSchema: matrixRoomsOutputSchema,
  handler: handleMatrixRooms,
};

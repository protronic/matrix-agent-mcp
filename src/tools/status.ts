import * as z from "zod";
import { errorText, redact } from "../log.js";
import {
  SessionNotReadyError,
  sessionAddress,
  type ReadySession,
  type Session,
  type SyncState,
} from "../session.js";
import { errorResult, textResult } from "./results.js";
import type { ToolContext, ToolDefinition, ToolResult } from "./types.js";

export interface StatusRoom {
  roomId: string;
  name?: string;
}

export interface MatrixStatusData {
  homeserver: string | null;
  userId: string | null;
  sessionName: string | null;
  address: string | null;
  allowedSenders: string[];
  syncState: SyncState;
  syncStateDetail?: string;
  connectedRooms: StatusRoom[];
  pushPossible: boolean;
  pushHint: string;
  error?: string;
}

const syncStates = [
  "not_started",
  "starting",
  "running",
  "stopped",
  "unauthorized",
  "failed",
] as const;

export const matrixStatusInputSchema = z.object({}).strict();

export const matrixStatusOutputSchema = z.object({
  homeserver: z.string().nullable(),
  userId: z.string().nullable(),
  sessionName: z.string().nullable(),
  address: z.string().nullable(),
  allowedSenders: z.array(z.string()),
  syncState: z.enum(syncStates),
  syncStateDetail: z.string().optional(),
  connectedRooms: z.array(
    z.object({ roomId: z.string(), name: z.string().optional() }),
  ),
  pushPossible: z.boolean(),
  pushHint: z.string(),
  error: z.string().optional(),
});

function roomsOf(session: Session): StatusRoom[] {
  return [...session.attachedRooms].map(([roomId, room]) => ({
    roomId,
    ...(room.name === undefined ? {} : { name: room.name }),
  }));
}

function pushHint(sessionName: string | null, startingFailed: boolean): string {
  if (startingFailed) {
    return "Push is unavailable until Matrix startup succeeds.";
  }
  return sessionName
    ? "A session address is configured; push delivery starts with the sync worker."
    : "Set MATRIX_SESSION_NAME to enable a session address for push.";
}

/** Build the structured success view from a verified ready snapshot. */
export function statusDataForReady(
  ready: ReadySession,
  session: Session,
): MatrixStatusData {
  const sessionName = ready.sessionName ?? null;
  return {
    homeserver: ready.homeserverUrl,
    userId: ready.userId,
    sessionName,
    address: ready.address ?? null,
    allowedSenders: [...ready.allowedSenders],
    syncState: session.syncState,
    ...(session.syncStateDetail === undefined
      ? {}
      : { syncStateDetail: session.syncStateDetail }),
    connectedRooms: roomsOf(session),
    pushPossible: Boolean(sessionName && ready.address),
    pushHint: pushHint(sessionName, false),
  };
}

/** Build the best-effort view after configuration or whoami failed. */
export function statusDataForError(
  session: Session,
  reason: string,
): MatrixStatusData {
  const sessionName = session.sessionName ?? session.config?.sessionName ?? null;
  const address =
    session.address ??
    (session.localpart ? sessionAddress(session.localpart, sessionName ?? undefined) : null);
  return {
    homeserver: session.homeserverUrl ?? session.config?.homeserverUrl ?? null,
    userId: session.userId ?? null,
    sessionName,
    address: address ?? null,
    allowedSenders: [...session.allowedSenders],
    syncState: session.syncState,
    ...(session.syncStateDetail === undefined
      ? {}
      : { syncStateDetail: session.syncStateDetail }),
    connectedRooms: roomsOf(session),
    pushPossible: false,
    pushHint: pushHint(sessionName, true),
    error: reason,
  };
}

function syncStateLabel(state: SyncState): string {
  return state.replaceAll("_", " ");
}

/** Format the stable, human-readable representation used in content[0]. */
export function formatMatrixStatus(data: MatrixStatusData): string {
  const lines: string[] = [];
  if (data.error) {
    lines.push(`Matrix status unavailable: ${data.error}`);
  } else {
    lines.push("Matrix status:");
  }
  lines.push(
    `Homeserver: ${data.homeserver ?? "unknown"}`,
    `User ID: ${data.userId ?? "unknown"}`,
    `Session name: ${data.sessionName ?? "none"}`,
    `Address: ${data.address ?? "none"}`,
    `Allowed senders: ${data.allowedSenders.length > 0 ? data.allowedSenders.join(", ") : "none"}`,
    `Sync state: ${syncStateLabel(data.syncState)}${data.syncStateDetail ? ` (${data.syncStateDetail})` : ""}`,
    `Connected rooms: ${data.connectedRooms.length > 0 ? data.connectedRooms.map((room) => room.name ? `${room.roomId} (${room.name})` : room.roomId).join(", ") : "none"}`,
    `Push possible: ${data.pushPossible ? "yes" : "no"}`,
    `Push hint: ${data.pushHint}`,
  );
  return lines.join("\n");
}

/** Handler for matrix_status; it waits for the entry point's startup attempt. */
export async function handleMatrixStatus(
  _args: Record<string, never>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const secret = ctx.session.config?.accessToken;
  const secrets = secret ? [secret] : [];
  try {
    const ready = await ctx.session.ready(ctx.signal);
    const data = statusDataForReady(ready, ctx.session);
    return textResult(
      formatMatrixStatus(data),
      data as unknown as Record<string, unknown>,
      secrets,
    );
  } catch (error) {
    const reason = ctx.session.startupError ??
      (error instanceof SessionNotReadyError ? error.reason : errorText(error));
    const safeReason = redact(reason, secrets);
    const data = statusDataForError(ctx.session, safeReason);
    // Redact once here as this handler is also useful without the registry.
    return errorResult(
      formatMatrixStatus(data),
      data as unknown as Record<string, unknown>,
      secrets,
    );
  }
}

export const matrixStatusTool: ToolDefinition<Record<string, never>> = {
  name: "matrix_status",
  description:
    "Show Matrix connection, session addressing, sender allow-list, sync state, connected rooms, and push availability. Never returns the access token.",
  inputSchema: matrixStatusInputSchema,
  outputSchema: matrixStatusOutputSchema,
  handler: handleMatrixStatus,
};

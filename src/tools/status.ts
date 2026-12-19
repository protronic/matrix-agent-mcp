import * as z from "zod";
import { errorText, redact } from "../log.js";
import {
  SessionNotReadyError,
  sessionAddress,
  type ReadySession,
  type Session,
  type SyncState,
} from "../session.js";
import { SYNC_UNAUTHORIZED_MESSAGE } from "./matrix-errors.js";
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
  inboxCount: number;
  /** Whether message delivery and channel push are configured and startup succeeded. */
  pushPossible: boolean;
  pushHint: string;
  error?: string;
}

const syncStates = [
  "not_started",
  "running",
  "backoff",
  "unauthorized",
  "stopped",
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
  inboxCount: z.number().int().nonnegative(),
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
    return "Matrix startup must succeed before message delivery and channel push.";
  }
  return sessionName
    ? "Delivered messages are sent as channel push notifications if the client has loaded this server as a channel; the server cannot detect this, so poll matrix_inbox otherwise."
    : "Set MATRIX_SESSION_NAME to enable message delivery and channel push; without it no messages are delivered and only the tools work.";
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
    inboxCount: session.inbox.size,
    pushPossible: sessionName !== null,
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
    inboxCount: session.inbox.size,
    pushPossible: false,
    pushHint: pushHint(sessionName, true),
    error: reason,
  };
}

function syncStateLabel(state: SyncState): string {
  switch (state) {
    case "not_started":
      return "not started";
    case "running":
      return "running";
    case "backoff":
      return "waiting after error (backoff)";
    case "unauthorized":
      return "unauthorized (access token rejected)";
    case "stopped":
      return "stopped";
  }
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
    `Inbox entries waiting: ${data.inboxCount}`,
    `Push possible: ${data.pushPossible ? "yes" : "no"}`,
    `Push hint: ${data.pushHint}`,
  );
  if (data.syncState === "unauthorized") {
    lines.push(`Sync warning: ${SYNC_UNAUTHORIZED_MESSAGE}`);
  }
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
    const result = data.syncState === "unauthorized"
      ? errorResult(
          formatMatrixStatus(data),
          data as unknown as Record<string, unknown>,
          secrets,
        )
      : textResult(
          formatMatrixStatus(data),
          data as unknown as Record<string, unknown>,
          secrets,
        );
    return result;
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
    "Show Matrix connection, session addressing, sender allow-list, sync state, attached rooms, and waiting inbox count. Never returns the access token.",
  inputSchema: matrixStatusInputSchema,
  outputSchema: matrixStatusOutputSchema,
  requiresHomeserver: false,
  handler: handleMatrixStatus,
};

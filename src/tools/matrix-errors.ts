import { errorText, redact } from "../log.js";
import { MatrixError } from "../matrix/client.js";
import { SessionNotReadyError, type Session } from "../session.js";
import { singleLine } from "./formatting.js";
import { errorResult } from "./results.js";
import type { ToolContext, ToolResult } from "./types.js";

export interface MatrixErrorFormatOptions {
  roomId?: string;
  eventId?: string;
  action?: string;
  secrets?: readonly string[];
}

export interface ToolErrorOptions {
  roomId?: string;
  eventId?: string;
  action?: string;
}

export const SYNC_UNAUTHORIZED_MESSAGE =
  "The homeserver rejected the access token (HTTP 401); the Matrix sync has stopped. " +
  "Provide a valid MATRIX_ACCESS_TOKEN and restart.";

function secretsFor(session: Session): readonly string[] {
  const token = session.config?.accessToken;
  return token ? [token] : [];
}

function targetOf(options: MatrixErrorFormatOptions): string {
  if (options.eventId && options.roomId) {
    return `event ${singleLine(options.eventId, 2048)} in room ${singleLine(options.roomId, 1024)}`;
  }
  if (options.roomId) {
    return `room ${singleLine(options.roomId, 1024)}`;
  }
  if (options.eventId) {
    return `event ${singleLine(options.eventId, 2048)}`;
  }
  return "Matrix request";
}

function actionSuffix(options: MatrixErrorFormatOptions): string {
  return options.action ? ` ${singleLine(options.action, 160)}` : "";
}

function serverDetail(error: MatrixError): string {
  const prefix = `Matrix request failed: HTTP ${error.status} ${error.errcode}`;
  let detail = error.message;
  if (detail.startsWith(prefix)) {
    detail = detail.slice(prefix.length).replace(/^:\s*/, "");
  } else if (detail.startsWith("Homeserver not reachable:")) {
    detail = detail.slice("Homeserver not reachable:".length).trim();
  } else if (detail === "Matrix request aborted (ABORTED)") {
    detail = "";
  }
  return singleLine(detail, 300);
}

/** Translate a client error without including credentials or multiline data. */
export function formatMatrixError(
  error: MatrixError,
  options: MatrixErrorFormatOptions = {},
): string {
  const target = targetOf(options);
  const action = actionSuffix(options);
  let explanation: string;
  if (error.status === 401) {
    explanation = `The homeserver rejected the access token for ${target}${action}.`;
  } else if (error.status === 403 && error.errcode === "M_FORBIDDEN") {
    explanation = options.roomId
      ? `The account is not a member of room ${singleLine(options.roomId, 1024)} (or lacks permission)${action}.`
      : `The account lacks permission for ${target}${action}.`;
  } else if (error.status === 404) {
    explanation = options.eventId
      ? `The event was not found: ${target}${action}.`
      : `The room or resource was not found: ${target}${action}.`;
  } else if (error.status === 429) {
    explanation = `The homeserver rate limit was reached for ${target}${action}; retry later.`;
  } else if (error.status === 0 && error.errcode === "NETWORK_ERROR") {
    explanation = `The homeserver is not reachable for ${target}${action}.`;
  } else if (error.status === 0 && error.errcode === "ABORTED") {
    explanation = `The Matrix request for ${target}${action} was aborted.`;
  } else {
    explanation = `The homeserver request failed for ${target}${action}.`;
  }

  const status = `HTTP ${error.status} ${singleLine(error.errcode, 100)}`;
  const detail = serverDetail(error);
  return redact(
    `${explanation} (${status})${detail ? `: ${detail}` : ""}`,
    options.secrets ?? [],
  );
}

/** Normalize the entry point's recorded startup failure for tool callers. */
export function formatSessionNotReady(
  reason: string,
  secrets: readonly string[] = [],
): string {
  let normalized = reason;
  // The entry point intentionally stores a concise string rather than the
  // original error. Restore status details for its specific startup texts.
  if (
    normalized.includes("rejected the access token") &&
    normalized.includes("HTTP 401") &&
    !normalized.includes("M_UNKNOWN_TOKEN")
  ) {
    normalized = normalized.replace("HTTP 401", "HTTP 401 M_UNKNOWN_TOKEN");
  }
  if (
    normalized.includes("Homeserver not reachable") &&
    normalized.includes("NETWORK_ERROR") &&
    !normalized.includes("HTTP 0")
  ) {
    normalized = normalized.replace(
      "Homeserver not reachable",
      "Homeserver not reachable (HTTP 0)",
    );
  }
  return `Matrix session is not ready: ${redact(singleLine(normalized, 1000), secrets)}`;
}

export function formatUnknownToolError(
  error: unknown,
  secrets: readonly string[] = [],
): string {
  const detail = singleLine(redact(errorText(error), secrets), 500);
  return `Matrix tool failed: ${detail}`;
}

/** Convert handler failures to safe MCP error results. */
export function toolErrorResult(
  error: unknown,
  ctx: ToolContext,
  options: ToolErrorOptions = {},
): ToolResult {
  const secrets = secretsFor(ctx.session);
  const startupReason = ctx.session.startupError ??
    (error instanceof SessionNotReadyError ? error.reason : undefined);
  if (startupReason !== undefined) {
    return errorResult(formatSessionNotReady(startupReason, secrets), undefined, secrets);
  }
  if (ctx.session.syncState === "unauthorized") {
    return errorResult(SYNC_UNAUTHORIZED_MESSAGE, undefined, secrets);
  }
  if (error instanceof MatrixError) {
    return errorResult(
      formatMatrixError(error, { ...options, secrets }),
      undefined,
      secrets,
    );
  }
  return errorResult(formatUnknownToolError(error, secrets), undefined, secrets);
}

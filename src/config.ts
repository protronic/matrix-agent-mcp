import { DEFAULT_INBOX_LIMIT } from "./core/inbox.js";
import { DEFAULT_RATE_LIMIT_PER_MINUTE } from "./core/rate-limit.js";
import { DEFAULT_MAX_DELIVERED_LENGTH } from "./core/truncate.js";

export const DEFAULT_SYNC_TIMEOUT_MS = 30_000;
export const DEFAULT_SYNC_BACKOFF_MIN_MS = 1_000;
export const DEFAULT_SYNC_BACKOFF_MAX_MS = 60_000;

/** Configuration loaded from the process environment. */
export interface Config {
  homeserverUrl: string;
  accessToken: string;
  sessionName?: string;
  allowedSenders: string[];
  sessionPrefix: boolean;
  syncTimeoutMs: number;
  syncBackoffMinMs: number;
  syncBackoffMaxMs: number;
  rateLimitPerMinute: number;
  maxDeliveredLength: number;
  inboxLimit: number;
}

/** An error caused by an invalid or missing environment setting. */
export class ConfigError extends Error {
  readonly variable: string | undefined;

  constructor(message: string, variable?: string) {
    super(message);
    this.name = "ConfigError";
    this.variable = variable;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const SESSION_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MATRIX_USER_ID_PATTERN = /^@([^:@\s]+):([^@\s]+)$/;

/**
 * Check the deliberately small amount of Matrix ID syntax needed for sender
 * allow-list entries. Server names may contain a port or an IPv6 literal.
 */
export function isMatrixUserId(value: string): boolean {
  const match = MATRIX_USER_ID_PATTERN.exec(value);
  if (!match) {
    return false;
  }

  const localpart = match[1];
  const server = match[2];
  return Boolean(localpart && server && /[a-z0-9]/i.test(server));
}

function normalizeHomeserverUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(
      "MATRIX_HOMESERVER_URL must be a valid http(s) URL",
      "MATRIX_HOMESERVER_URL",
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(
      "MATRIX_HOMESERVER_URL must use the http or https scheme",
      "MATRIX_HOMESERVER_URL",
    );
  }

  // Credentials in a base URL would be reproduced by status output and could
  // also end up in client error messages. They are not needed for Matrix.
  if (parsed.username || parsed.password) {
    throw new ConfigError(
      "MATRIX_HOMESERVER_URL must not contain credentials",
      "MATRIX_HOMESERVER_URL",
    );
  }

  // URL#pathname retains any path prefix. Remove all trailing slashes while
  // preserving a possible query string or fragment.
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}${parsed.search}${parsed.hash}`;
}

export function parseSessionName(value: string | undefined): string | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }

  // A session name is a slug, not an arbitrary Matrix localpart. In
  // particular, leading/trailing hyphens are rejected so that the generated
  // address cannot acquire a confusing extra or trailing separator.
  if (!SESSION_NAME_PATTERN.test(value)) {
    throw new ConfigError(
      "MATRIX_SESSION_NAME must start and end with a lowercase letter or digit and contain only lowercase letters, digits, and hyphens",
      "MATRIX_SESSION_NAME",
    );
  }
  return value;
}

function parseAllowedSenders(value: string | undefined): string[] {
  if (value === undefined) {
    return [];
  }

  const senders: string[] = [];
  for (const [index, entry] of value.split(",").entries()) {
    const sender = entry.trim();
    if (!sender) {
      continue;
    }
    if (!isMatrixUserId(sender)) {
      throw new ConfigError(
        `MATRIX_ALLOWED_SENDERS entry ${index + 1} must be a Matrix ID in the form @localpart:server`,
        "MATRIX_ALLOWED_SENDERS",
      );
    }
    senders.push(sender);
  }
  return senders;
}

function parseSessionPrefix(value: string | undefined): boolean {
  if (value === undefined || value.trim() === "") {
    return true;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "0" || normalized === "false" || normalized === "off") {
    return false;
  }
  if (normalized === "1" || normalized === "true" || normalized === "on") {
    return true;
  }

  throw new ConfigError(
    "MATRIX_SESSION_PREFIX must be a boolean (1/0, true/false, or on/off)",
    "MATRIX_SESSION_PREFIX",
  );
}

function parsePositiveInteger(
  value: string | undefined,
  variable: string,
  defaultValue: number,
): number {
  if (value === undefined) {
    return defaultValue;
  }
  const normalized = value.trim();
  if (!/^[1-9]\d*$/.test(normalized)) {
    throw new ConfigError(`${variable} must be a positive integer`, variable);
  }
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${variable} must be a positive safe integer`, variable);
  }
  return parsed;
}

/** Load and validate configuration without performing any network I/O. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const rawHomeserverUrl = env.MATRIX_HOMESERVER_URL;
  if (rawHomeserverUrl === undefined || rawHomeserverUrl.trim() === "") {
    throw new ConfigError(
      "MATRIX_HOMESERVER_URL is required",
      "MATRIX_HOMESERVER_URL",
    );
  }

  const accessToken = env.MATRIX_ACCESS_TOKEN;
  if (accessToken === undefined || accessToken.trim() === "") {
    throw new ConfigError(
      "MATRIX_ACCESS_TOKEN is required and must not be empty",
      "MATRIX_ACCESS_TOKEN",
    );
  }

  const homeserverUrl = normalizeHomeserverUrl(rawHomeserverUrl.trim());
  const sessionName = parseSessionName(env.MATRIX_SESSION_NAME);
  const allowedSenders = parseAllowedSenders(env.MATRIX_ALLOWED_SENDERS);
  const sessionPrefix = parseSessionPrefix(env.MATRIX_SESSION_PREFIX);
  const syncTimeoutMs = parsePositiveInteger(
    env.MATRIX_SYNC_TIMEOUT_MS,
    "MATRIX_SYNC_TIMEOUT_MS",
    DEFAULT_SYNC_TIMEOUT_MS,
  );
  const syncBackoffMinMs = parsePositiveInteger(
    env.MATRIX_SYNC_BACKOFF_MIN_MS,
    "MATRIX_SYNC_BACKOFF_MIN_MS",
    DEFAULT_SYNC_BACKOFF_MIN_MS,
  );
  const syncBackoffMaxMs = parsePositiveInteger(
    env.MATRIX_SYNC_BACKOFF_MAX_MS,
    "MATRIX_SYNC_BACKOFF_MAX_MS",
    DEFAULT_SYNC_BACKOFF_MAX_MS,
  );
  const rateLimitPerMinute = parsePositiveInteger(
    env.MATRIX_RATE_LIMIT_PER_MINUTE,
    "MATRIX_RATE_LIMIT_PER_MINUTE",
    DEFAULT_RATE_LIMIT_PER_MINUTE,
  );
  const maxDeliveredLength = parsePositiveInteger(
    env.MATRIX_MAX_DELIVERED_LENGTH,
    "MATRIX_MAX_DELIVERED_LENGTH",
    DEFAULT_MAX_DELIVERED_LENGTH,
  );
  const inboxLimit = parsePositiveInteger(
    env.MATRIX_INBOX_LIMIT,
    "MATRIX_INBOX_LIMIT",
    DEFAULT_INBOX_LIMIT,
  );

  return {
    homeserverUrl,
    accessToken,
    ...(sessionName === undefined ? {} : { sessionName }),
    allowedSenders,
    sessionPrefix,
    syncTimeoutMs,
    syncBackoffMinMs,
    syncBackoffMaxMs,
    rateLimitPerMinute,
    maxDeliveredLength,
    inboxLimit,
  };
}

import { isMatrixUserId, type Config } from "./config.js";
import { redact } from "./log.js";
import type { MatrixClient } from "./matrix/types.js";

/** States owned by the sync worker; the initial server only uses not_started. */
export type SyncState =
  | "not_started"
  | "starting"
  | "running"
  | "stopped"
  | "unauthorized"
  | "failed";

export interface AttachedRoom {
  name?: string;
}

export interface ReadySession {
  config?: Config;
  client: MatrixClient;
  homeserverUrl: string;
  userId: string;
  localpart: string;
  sessionName?: string;
  address?: string;
  allowedSenders: string[];
  attachedRooms: Map<string, AttachedRoom>;
}

export interface SessionInit {
  config?: Config;
  client?: MatrixClient;
  homeserverUrl?: string;
  userId?: string;
  localpart?: string;
  sessionName?: string;
  address?: string;
  allowedSenders?: string[];
  attachedRooms?: Map<string, AttachedRoom>;
  syncState?: SyncState;
  syncStateDetail?: string;
  startupError?: string;
  startupPromise?: Promise<void>;
}

/** An error that can be returned directly as a tool error result. */
export class SessionNotReadyError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    const safeReason = redact(reason);
    super(`Matrix session is not ready: ${safeReason}`);
    this.name = "SessionNotReadyError";
    this.reason = safeReason;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Extract the localpart from a Matrix user ID without contacting a server. */
export function localpartOf(userId: string): string {
  if (!isMatrixUserId(userId)) {
    throw new Error("Invalid Matrix user ID returned by whoami");
  }
  const separator = userId.indexOf(":", 1);
  return userId.slice(1, separator);
}

/** Return the per-session address, or undefined when no session name is set. */
export function sessionAddress(
  localpart: string,
  sessionName: string | undefined,
): string | undefined {
  return sessionName ? `@${localpart}-${sessionName}` : undefined;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

/**
 * Mutable state shared by the entry point and all tools. Network and MCP
 * concerns stay outside this class; startupPromise only coordinates callers.
 */
export class Session {
  config?: Config;
  client?: MatrixClient;
  homeserverUrl?: string;
  userId?: string;
  localpart?: string;
  sessionName?: string;
  address?: string;
  allowedSenders: string[];
  attachedRooms: Map<string, AttachedRoom>;
  syncState: SyncState;
  syncStateDetail?: string;
  startupError?: string;
  startupPromise?: Promise<void>;

  constructor(init: SessionInit = {}) {
    this.config = init.config;
    this.client = init.client;
    this.homeserverUrl = init.homeserverUrl ?? init.config?.homeserverUrl;
    this.userId = init.userId;
    this.localpart = init.localpart;
    this.sessionName = init.sessionName ?? init.config?.sessionName;
    this.address =
      init.address ??
      (this.localpart ? sessionAddress(this.localpart, this.sessionName) : undefined);
    this.allowedSenders = [
      ...(init.allowedSenders ?? init.config?.allowedSenders ?? []),
    ];
    this.attachedRooms = init.attachedRooms ?? new Map<string, AttachedRoom>();
    this.syncState = init.syncState ?? "not_started";
    this.syncStateDetail = init.syncStateDetail;
    this.startupError = init.startupError;
    this.startupPromise = init.startupPromise;
  }

  /** Populate all configuration-derived fields in one place. */
  applyConfig(config: Config): void {
    this.config = config;
    this.homeserverUrl = config.homeserverUrl;
    this.sessionName = config.sessionName;
    this.allowedSenders = [...config.allowedSenders];
    this.address = this.localpart
      ? sessionAddress(this.localpart, this.sessionName)
      : undefined;
  }

  /**
   * Return the usable identity/client snapshot or throw the recorded startup
   * reason. Tool handlers call this only after waitForStartup().
   */
  requireReady(): ReadySession {
    if (this.startupError) {
      const token = this.config?.accessToken;
      throw new SessionNotReadyError(
        redact(this.startupError, token ? [token] : []),
      );
    }

    const homeserverUrl = this.homeserverUrl ?? this.config?.homeserverUrl;
    if (!this.client || !this.userId || !this.localpart || !homeserverUrl) {
      throw new SessionNotReadyError(
        this.startupPromise
          ? "startup has not completed"
          : "configuration or whoami has not completed",
      );
    }

    const sessionName = this.sessionName ?? this.config?.sessionName;
    const address = this.address ?? sessionAddress(this.localpart, sessionName);
    return {
      ...(this.config ? { config: this.config } : {}),
      client: this.client,
      homeserverUrl,
      userId: this.userId,
      localpart: this.localpart,
      ...(sessionName ? { sessionName } : {}),
      ...(address ? { address } : {}),
      allowedSenders: [...this.allowedSenders],
      attachedRooms: this.attachedRooms,
    };
  }

  /** Wait for the entry point's startup attempt, with optional cancellation. */
  async waitForStartup(signal?: AbortSignal): Promise<void> {
    const pending = this.startupPromise;
    if (!pending) {
      signal?.throwIfAborted();
      return;
    }
    if (!signal) {
      await pending;
      return;
    }
    if (signal.aborted) {
      throw abortReason(signal);
    }

    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(abortReason(signal));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([pending, aborted]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  /** Wait for startup and then return the same snapshot as requireReady(). */
  async ready(signal?: AbortSignal): Promise<ReadySession> {
    await this.waitForStartup(signal);
    return this.requireReady();
  }
}

/** Convenience factory for callers that prefer a function over new Session(). */
export function createSession(init: SessionInit = {}): Session {
  return new Session(init);
}

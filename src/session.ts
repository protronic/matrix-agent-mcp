import { isMatrixUserId, type Config } from "./config.js";
import { Inbox } from "./core/inbox.js";
import type { EventSourceState } from "./events/source.js";
import { redact } from "./log.js";
import type { MatrixClient } from "./matrix/types.js";

/** Backwards-compatible name for the state owned by the event source. */
export type SyncState = EventSourceState;

export interface AttachedRoom {
  name?: string;
}

export interface CachedRoomDetails {
  name: string;
  members: Readonly<Record<string, { display_name?: string | null }>>;
}

interface RoomDetailsCacheEntry {
  details: CachedRoomDetails;
  expiresAt: number;
}

export const ROOM_DETAILS_CACHE_TTL_MS = 45_000;
export const ROOM_DETAILS_CACHE_MAX_ENTRIES = 100;
export const SENT_EVENT_HISTORY_LIMIT = 1000;

/** A per-session, bounded TTL/LRU cache for room names and joined members. */
export class RoomDetailsCache {
  private readonly entries = new Map<string, RoomDetailsCacheEntry>();

  constructor(
    private readonly ttlMs = ROOM_DETAILS_CACHE_TTL_MS,
    private readonly maxEntries = ROOM_DETAILS_CACHE_MAX_ENTRIES,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("Room details cache TTL must be positive");
    }
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error("Room details cache size must be a positive integer");
    }
  }

  get(roomId: string): CachedRoomDetails | undefined {
    const entry = this.entries.get(roomId);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(roomId);
      return undefined;
    }
    // Refresh recency without extending the original TTL.
    this.entries.delete(roomId);
    this.entries.set(roomId, entry);
    return entry.details;
  }

  set(roomId: string, details: CachedRoomDetails): void {
    this.entries.delete(roomId);
    this.entries.set(roomId, {
      details: { name: details.name, members: { ...details.members } },
      expiresAt: this.now() + this.ttlMs,
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    const now = this.now();
    for (const [roomId, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(roomId);
      }
    }
    return this.entries.size;
  }

  /** Invalidate one room after a membership change. */
  invalidate(roomId: string): void {
    this.entries.delete(roomId);
  }

  clear(): void {
    this.entries.clear();
  }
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
  roomDetailsCache?: RoomDetailsCache;
  inbox?: Inbox;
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
  readonly roomDetailsCache: RoomDetailsCache;
  readonly inbox: Inbox;
  private readonly sentEventIds = new Set<string>();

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
    this.roomDetailsCache = init.roomDetailsCache ?? new RoomDetailsCache();
    this.inbox = init.inbox ?? new Inbox(this.config?.inboxLimit);
  }

  /** Remember an event sent by this instance, evicting the oldest IDs first. */
  rememberSentEvent(eventId: string): void {
    if (eventId.length === 0) {
      return;
    }
    this.sentEventIds.delete(eventId);
    this.sentEventIds.add(eventId);
    while (this.sentEventIds.size > SENT_EVENT_HISTORY_LIMIT) {
      const oldest = this.sentEventIds.values().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      this.sentEventIds.delete(oldest);
    }
  }

  wasSentByThisSession(eventId: string): boolean {
    return this.sentEventIds.has(eventId);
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

import { setTimeout as delay } from "node:timers/promises";

import {
  decideDelivery,
  needsReplyLookup,
  type DeliveryContext,
  type ReplyTarget,
  type ReplyTargetState,
} from "./core/addressing.js";
import type {
  InviteEvent,
  MessageEvent,
  SimpleEvent,
} from "./core/events.js";
import { Inbox, type InboxEntry } from "./core/inbox.js";
import { SESSION_FIELD } from "./core/message-content.js";
import { SenderRateLimiter } from "./core/rate-limit.js";
import { isAllowedSender } from "./core/senders.js";
import { truncateForDelivery } from "./core/truncate.js";
import type { EventSource } from "./events/source.js";
import { errorText, log as defaultLog, redact } from "./log.js";
import { MatrixError } from "./matrix/client.js";
import { loadRoomDetails } from "./matrix/room-details.js";
import type {
  CachedRoomDetails,
  Session,
} from "./session.js";
import type { MatrixClient, MatrixEvent } from "./matrix/types.js";

const DEFAULT_REPLY_CACHE_LIMIT = 256;
const DEFAULT_JOIN_ATTEMPTS = 3;
const DEFAULT_JOIN_RETRY_DELAY_MS = 100;

export type DeliveryClient = Pick<
  MatrixClient,
  "getEvent" | "join" | "joinedRooms" | "roomState" | "joinedMembers"
>;

export type DeliveredListener = (entry: InboxEntry) => void | Promise<void>;

export interface DeliveryOptions {
  session: Session;
  client: DeliveryClient;
  /** The event source to connect. eventSource is accepted as a descriptive alias. */
  source?: EventSource;
  eventSource?: EventSource;
  /** Aborts lookups, name resolution, joins, and retry waits. */
  signal?: AbortSignal;
  inbox?: Inbox;
  rateLimiter?: Pick<SenderRateLimiter, "tryAcquire">;
  rateLimitPerMinute?: number;
  maxDeliveredLength?: number;
  now?: () => number;
  replyCacheLimit?: number;
  joinAttempts?: number;
  joinRetryDelayMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: (message: string) => void;
}

export interface DeliveryController {
  /** Start the connected event source. Calling this twice has no effect. */
  start(): void;
  /** Stop delivery and the source, cancelling pending work. */
  stop(): Promise<void>;
  /** Subscribe to entries after they have been accepted by the inbox. */
  onDelivered(listener: DeliveredListener): () => void;
  /** Process a batch in order; exposed for alternative sources and unit tests. */
  handleEvents(events: readonly SimpleEvent[]): Promise<void>;
  /** Process one event in order. */
  handleEvent(event: SimpleEvent): Promise<void>;
}

/** Alias for callers that prefer the shorter controller name. */
export type Delivery = DeliveryController;

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

/**
 * Connect Matrix events to sender checks, addressing, protection limits, and the
 * session inbox. This module deliberately knows nothing about external consumers.
 */
export function createDelivery(options: DeliveryOptions): DeliveryController {
  const candidateSource = options.source ?? options.eventSource;
  if (!candidateSource) {
    throw new Error("Delivery requires an event source");
  }
  const source: EventSource = candidateSource;

  const { session, client } = options;
  const inbox = options.inbox ?? session.inbox;
  const controller = new AbortController();
  const requestSignal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const writeLog = options.log ?? defaultLog;
  const sleep = options.sleep ?? abortableSleep;
  const rateLimiter = options.rateLimiter ?? new SenderRateLimiter({
    limit: options.rateLimitPerMinute,
    now: options.now,
  });
  const maxDeliveredLength = positiveInteger(
    options.maxDeliveredLength,
    session.config?.maxDeliveredLength ?? 4000,
  );
  const replyCacheLimit = positiveInteger(
    options.replyCacheLimit,
    DEFAULT_REPLY_CACHE_LIMIT,
  );
  const joinAttempts = positiveInteger(options.joinAttempts, DEFAULT_JOIN_ATTEMPTS);
  const joinRetryDelayMs = nonNegativeInteger(
    options.joinRetryDelayMs,
    DEFAULT_JOIN_RETRY_DELAY_MS,
  );

  const deliveredListeners = new Set<DeliveredListener>();
  const replyCache = new Map<string, ReplyTarget>();
  const joinedRooms = new Set<string>();
  const joinsInFlight = new Map<string, Promise<boolean>>();
  let queue: Promise<void> = Promise.resolve();
  let started = false;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;

  const unsubscribeEvents = source.onEvents((events) => handleEvents(events));
  const unsubscribeStatus = source.onStatus((status) => {
    session.syncState = status.state;
    if (status.detail === undefined) {
      delete session.syncStateDetail;
    } else {
      session.syncStateDetail = status.detail;
    }
  });
  session.syncState = source.status.state;
  if (source.status.detail === undefined) {
    delete session.syncStateDetail;
  } else {
    session.syncStateDetail = source.status.detail;
  }

  function secrets(): readonly string[] {
    const token = session.config?.accessToken;
    return token ? [token] : [];
  }

  function safeMetadata(value: unknown, maxLength = 300): string {
    const normalized = String(value ?? "")
      .toWellFormed()
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    return redact(normalized.slice(0, maxLength), secrets());
  }

  function cleanDetail(error: unknown): string {
    return safeMetadata(redact(errorText(error), secrets()), 240) || "Unknown error";
  }

  function diagnostic(message: string): void {
    try {
      writeLog(redact(message.trim().replace(/\s+/g, " "), secrets()));
    } catch {
      // Diagnostics must never interrupt event delivery.
    }
  }

  function replyKey(roomId: string, eventId: string): string {
    return JSON.stringify([roomId, eventId]);
  }

  function cachedReply(key: string): ReplyTarget | undefined {
    if (!replyCache.has(key)) {
      return undefined;
    }
    const value = replyCache.get(key);
    replyCache.delete(key);
    if (value !== undefined) {
      replyCache.set(key, value);
    }
    return value;
  }

  function rememberReply(key: string, target: ReplyTarget): void {
    replyCache.delete(key);
    replyCache.set(key, target);
    while (replyCache.size > replyCacheLimit) {
      const oldest = replyCache.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      replyCache.delete(oldest);
    }
  }

  function contextFor(message: MessageEvent): DeliveryContext {
    const replyTo = message.replyTo;
    const key = replyTo ? replyKey(message.roomId, replyTo) : undefined;
    return {
      userId: session.userId ?? "",
      localpart: session.localpart ?? "",
      ...(session.sessionName ? { sessionName: session.sessionName } : {}),
      allowedSenders: session.allowedSenders,
      attachedRooms: session.attachedRooms,
      replyTarget(eventId: string): ReplyTargetState {
        if (session.wasSentByThisSession(eventId)) {
          return "this_session";
        }
        if (key !== undefined && eventId === replyTo) {
          return cachedReply(key) ?? "unknown";
        }
        return "unknown";
      },
    };
  }

  function classifyReplyEvent(event: MatrixEvent, message: MessageEvent): ReplyTarget {
    const sessionName = session.sessionName;
    if (!sessionName || event.event_id !== message.replyTo) {
      return "none";
    }
    if (event.room_id !== undefined && event.room_id !== message.roomId) {
      return "none";
    }
    if (event.sender !== session.userId || typeof event.content !== "object" || event.content === null) {
      return "none";
    }
    const targetSession = event.content[SESSION_FIELD];
    if (typeof targetSession !== "string" || targetSession.length === 0) {
      return "none";
    }
    return targetSession === sessionName ? "this_session" : "other_session";
  }

  async function lookupReply(message: MessageEvent, replyTo: string): Promise<ReplyTarget> {
    try {
      const event = await client.getEvent(message.roomId, replyTo, requestSignal);
      return classifyReplyEvent(event, message);
    } catch (error) {
      if (!requestSignal.aborted && !stopped) {
        diagnostic(
          `Reply lookup failed for event ${safeMetadata(replyTo, 200)}; treating it as not own: ${cleanDetail(error)}`,
        );
      }
      return "none";
    }
  }

  async function resolveDetails(roomId: string): Promise<CachedRoomDetails | undefined> {
    const cached = session.roomDetailsCache.get(roomId);
    if (cached) {
      return cached;
    }
    if (!session.userId) {
      return undefined;
    }
    return loadRoomDetails(session, client, session.userId, roomId, requestSignal);
  }

  async function makeEntry(message: MessageEvent, text: string): Promise<InboxEntry> {
    let details: CachedRoomDetails | undefined;
    try {
      details = await resolveDetails(message.roomId);
    } catch (error) {
      if (!requestSignal.aborted && !stopped) {
        diagnostic(
          `Room detail lookup failed for event ${safeMetadata(message.eventId, 200)}; using ID fallbacks: ${cleanDetail(error)}`,
        );
      }
    }

    const attachedName = session.attachedRooms.get(message.roomId)?.name;
    const roomName = details?.name || attachedName || message.roomId;
    if (details?.name && session.attachedRooms.has(message.roomId)) {
      session.attachedRooms.set(message.roomId, { name: details.name });
    }
    const displayName = details?.members[message.sender]?.display_name;
    const senderName = typeof displayName === "string" && displayName.length > 0
      ? displayName
      : message.sender;
    const timestamp = Number.isFinite(message.timestamp) && message.timestamp >= 0
      ? message.timestamp
      : 0;

    return {
      room_id: message.roomId,
      room_name: roomName,
      sender: message.sender,
      sender_name: senderName,
      event_id: message.eventId,
      ...(message.threadId === undefined ? {} : { thread_id: message.threadId }),
      timestamp,
      text,
    };
  }

  async function notifyDelivered(entry: InboxEntry): Promise<void> {
    for (const listener of [...deliveredListeners]) {
      try {
        await listener(entry);
      } catch {
        // Do not reflect listener-controlled error text into the log: it could
        // contain the untrusted message body.
        diagnostic(`Delivery listener failed for event ${safeMetadata(entry.event_id, 200)}`);
      }
    }
  }

  async function processMessage(message: MessageEvent): Promise<void> {
    const context = contextFor(message);
    let decision = decideDelivery(message, context);

    // The inbox remembers IDs after drain and after answered entries are
    // removed. Check only after the pure addressing decision and before any
    // network lookup or protection-limit consumption.
    if (inbox.has(message.eventId)) {
      return;
    }

    const replyTo = message.replyTo;
    if (replyTo && needsReplyLookup(message, context)) {
      const key = replyKey(message.roomId, replyTo);
      if (cachedReply(key) === undefined) {
        const target = await lookupReply(message, replyTo);
        if (!requestSignal.aborted && !stopped) {
          // Negative results and lookup failures are cached too, so one target
          // causes at most one request for this delivery instance.
          rememberReply(key, target);
        }
      }
      // A structured mention can be provisionally deliverable before the lookup;
      // always evaluate again because another session's target withdraws it.
      decision = decideDelivery(message, contextFor(message));
    }

    if (!decision.deliver || inbox.has(message.eventId)) {
      return;
    }
    if (!rateLimiter.tryAcquire(message.sender)) {
      diagnostic(
        `Delivery rate limit exceeded; dropped event ${safeMetadata(message.eventId, 200)} from ${safeMetadata(message.sender, 200)}`,
      );
      return;
    }

    const truncated = truncateForDelivery(message.body, maxDeliveredLength);
    const entry = await makeEntry(message, truncated.text);
    if (stopped || requestSignal.aborted || !inbox.add(entry)) {
      return;
    }
    await notifyDelivered(entry);
  }

  async function membershipConfirmed(roomId: string): Promise<boolean> {
    const response = await client.joinedRooms(requestSignal);
    return Array.isArray(response.joined_rooms) && response.joined_rooms.includes(roomId);
  }

  async function performJoin(roomId: string): Promise<boolean> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= joinAttempts; attempt += 1) {
      if (stopped || requestSignal.aborted) {
        return false;
      }
      try {
        await client.join(roomId, requestSignal);
        joinedRooms.add(roomId);
        session.roomDetailsCache.invalidate(roomId);
        diagnostic(`Matrix delivery joined room ${safeMetadata(roomId, 300)}`);
        return true;
      } catch (error) {
        lastError = error;
        if (stopped || requestSignal.aborted) {
          return false;
        }
        if (error instanceof MatrixError && error.unauthorized) {
          diagnostic(
            `Matrix join was rejected for room ${safeMetadata(roomId, 300)}: ${cleanDetail(error)}`,
          );
          return false;
        }
        if (error instanceof MatrixError && error.errcode === "ABORTED") {
          return false;
        }

        // A second instance may have consumed the same invitation and joined
        // between our /sync and /join. Membership, not the join status code,
        // decides whether that race is success.
        try {
          if (await membershipConfirmed(roomId)) {
            joinedRooms.add(roomId);
            session.roomDetailsCache.invalidate(roomId);
            diagnostic(
              `Matrix delivery confirmed existing membership in room ${safeMetadata(roomId, 300)}`,
            );
            return true;
          }
        } catch (membershipError) {
          lastError = membershipError;
          if (stopped || requestSignal.aborted) {
            return false;
          }
          if (membershipError instanceof MatrixError && membershipError.unauthorized) {
            diagnostic(
              `Matrix membership check was rejected for room ${safeMetadata(roomId, 300)}: ${cleanDetail(membershipError)}`,
            );
            return false;
          }
        }
      }

      if (attempt < joinAttempts) {
        try {
          await sleep(joinRetryDelayMs, requestSignal);
        } catch (error) {
          if (!requestSignal.aborted && !stopped) {
            diagnostic(`Matrix join retry wait failed: ${cleanDetail(error)}`);
          }
          return false;
        }
      }
    }

    if (!stopped && !requestSignal.aborted) {
      diagnostic(
        `Matrix join failed for room ${safeMetadata(roomId, 300)} after ${joinAttempts} attempts: ${cleanDetail(lastError)}`,
      );
    }
    return false;
  }

  function joinRoom(roomId: string): Promise<boolean> {
    if (joinedRooms.has(roomId)) {
      return Promise.resolve(true);
    }
    const pending = joinsInFlight.get(roomId);
    if (pending) {
      return pending;
    }
    const joining = performJoin(roomId).finally(() => {
      joinsInFlight.delete(roomId);
    });
    joinsInFlight.set(roomId, joining);
    return joining;
  }

  async function processInvite(invite: InviteEvent): Promise<void> {
    if (stopped || requestSignal.aborted) {
      return;
    }
    if (!isAllowedSender(invite.inviter ?? "", session.allowedSenders)) {
      return;
    }
    await joinRoom(invite.roomId);
  }

  function processLeave(roomId: string): void {
    session.attachedRooms.delete(roomId);
    session.roomDetailsCache.invalidate(roomId);
    joinedRooms.delete(roomId);
  }

  async function processBatch(events: readonly SimpleEvent[]): Promise<void> {
    for (const event of events) {
      if (stopped || requestSignal.aborted) {
        return;
      }
      try {
        if (event.kind === "message") {
          await processMessage(event);
        } else if (event.kind === "invite") {
          await processInvite(event);
        } else {
          processLeave(event.roomId);
        }
      } catch (error) {
        // A malformed event or an unexpected dependency failure must not kill
        // the sync loop or prevent later events in the batch from being handled.
        if (!stopped && !requestSignal.aborted) {
          diagnostic(`Matrix delivery event failed: ${cleanDetail(error)}`);
        }
      }
    }
  }

  function handleEvents(events: readonly SimpleEvent[]): Promise<void> {
    const result = queue
      .then(() => processBatch(events))
      .catch((error: unknown) => {
        if (!stopped && !requestSignal.aborted) {
          diagnostic(`Matrix delivery batch failed: ${cleanDetail(error)}`);
        }
      });
    queue = result;
    return result;
  }

  function handleEvent(event: SimpleEvent): Promise<void> {
    return handleEvents([event]);
  }

  function start(): void {
    if (started || stopped || requestSignal.aborted) {
      return;
    }
    started = true;
    source.start();
  }

  function stop(): Promise<void> {
    if (stopPromise) {
      return stopPromise;
    }
    stopped = true;
    controller.abort();
    stopPromise = (async () => {
      try {
        await source.stop();
        await queue;
      } finally {
        unsubscribeEvents();
        unsubscribeStatus();
      }
    })();
    return stopPromise;
  }

  return {
    start,
    stop,
    handleEvents,
    handleEvent,
    onDelivered(listener: DeliveredListener): () => void {
      deliveredListeners.add(listener);
      return () => deliveredListeners.delete(listener);
    },
  };
}

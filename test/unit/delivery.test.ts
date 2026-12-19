import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../../src/config.js";
import type { MessageEvent, SimpleEvent } from "../../src/core/events.js";
import { SESSION_FIELD } from "../../src/core/message-content.js";
import {
  createDelivery,
  type DeliveryClient,
  type DeliveryController,
  type DeliveryOptions,
} from "../../src/delivery.js";
import type {
  EventListener,
  EventSource,
  EventSourceStatus,
  StatusListener,
} from "../../src/events/source.js";
import { clearRegisteredSecrets } from "../../src/log.js";
import { MatrixError } from "../../src/matrix/client.js";
import type { MatrixEvent } from "../../src/matrix/types.js";
import { Session } from "../../src/session.js";

const BOT = "@bot:example.org";
const ALICE = "@alice:example.org";
const MALLORY = "@mallory:example.org";
const ROOM = "!room:example.org";
const TOKEN = "delivery-unit-secret-token";

class FakeEventSource implements EventSource {
  status: EventSourceStatus = { state: "not_started" };
  startCalls = 0;
  stopCalls = 0;
  private readonly eventListeners = new Set<EventListener>();
  private readonly statusListeners = new Set<StatusListener>();

  start(): void {
    this.startCalls += 1;
    this.setStatus({ state: "running" });
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
    this.setStatus({ state: "stopped" });
  }

  onEvents(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  setStatus(status: EventSourceStatus): void {
    this.status = status;
    for (const listener of [...this.statusListeners]) {
      listener({ ...status });
    }
  }

  async emit(events: SimpleEvent[]): Promise<void> {
    for (const listener of [...this.eventListeners]) {
      await listener(events);
    }
  }
}

function message(overrides: Partial<MessageEvent> = {}): MessageEvent {
  return {
    kind: "message",
    roomId: ROOM,
    eventId: "$event",
    sender: ALICE,
    timestamp: 1_700_000_000_000,
    eventType: "m.room.message",
    msgtype: "m.text",
    body: "hello @bot-web",
    replyIsFallback: false,
    isEdit: false,
    mentionedUserIds: [],
    ...overrides,
  };
}

function ownEvent(eventId: string, sessionName = "web"): MatrixEvent {
  return {
    type: "m.room.message",
    event_id: eventId,
    room_id: ROOM,
    sender: BOT,
    origin_server_ts: 1_700_000_000_000,
    content: { msgtype: "m.text", body: "own", [SESSION_FIELD]: sessionName },
  };
}

function mentionedReply(eventId: string, replyTo = "$target", body = "structured reply"): MessageEvent {
  return message({
    eventId,
    body,
    mentionedUserIds: [BOT],
    replyTo,
  });
}

const controllers: DeliveryController[] = [];

afterEach(async () => {
  await Promise.all(controllers.splice(0).map((controller) => controller.stop()));
  clearRegisteredSecrets();
  vi.restoreAllMocks();
});

function fixture(options: {
  sessionName?: string;
  client?: DeliveryClient;
  delivery?: Partial<DeliveryOptions>;
  cacheDetails?: boolean;
} = {}) {
  const config = loadConfig({
    MATRIX_HOMESERVER_URL: "https://matrix.example.org",
    MATRIX_ACCESS_TOKEN: TOKEN,
    ...(options.sessionName === undefined
      ? { MATRIX_SESSION_NAME: "web" }
      : options.sessionName === ""
        ? {}
        : { MATRIX_SESSION_NAME: options.sessionName }),
    MATRIX_ALLOWED_SENDERS: ALICE,
  });
  const session = new Session({
    config,
    userId: BOT,
    localpart: "bot",
  });
  if (options.cacheDetails !== false) {
    session.roomDetailsCache.set(ROOM, {
      name: "Cached room",
      members: { [ALICE]: { display_name: "Alice" } },
    });
  }
  const client = options.client ?? {
    getEvent: vi.fn(async () => ownEvent("$target")),
    join: vi.fn(async (roomId: string) => ({ room_id: roomId })),
    joinedRooms: vi.fn(async () => ({ joined_rooms: [] })),
    roomState: vi.fn(async () => null),
    joinedMembers: vi.fn(async () => ({ joined: {} })),
  } as unknown as DeliveryClient;
  const source = new FakeEventSource();
  const log = vi.fn();
  const controller = createDelivery({
    session,
    client,
    source,
    log,
    joinRetryDelayMs: 0,
    sleep: vi.fn(async () => undefined),
    ...options.delivery,
  });
  controllers.push(controller);
  return { session, client, source, log, controller };
}

describe("delivery message pipeline", () => {
  it("starts the source once and mirrors its status into the session", async () => {
    const { controller, source, session } = fixture();
    controller.start();
    controller.start();
    expect(source.startCalls).toBe(1);
    expect(session.syncState).toBe("running");
    source.setStatus({ state: "backoff", detail: "temporary" });
    expect(session.syncState).toBe("backoff");
    expect(session.syncStateDetail).toBe("temporary");
    await controller.stop();
    expect(session.syncState).toBe("stopped");
  });

  it("checks sender and exclusions before lookup or rate limiting", async () => {
    const getEvent = vi.fn();
    const tryAcquire = vi.fn(() => true);
    const client = { getEvent } as unknown as DeliveryClient;
    const { controller, session } = fixture({
      client,
      delivery: { rateLimiter: { tryAcquire } },
    });
    const listener = vi.fn();
    controller.onDelivered(listener);
    session.allowedSenders.push(BOT);

    await controller.handleEvent(message({
      sender: MALLORY,
      replyTo: "$target",
      body: "reply",
    }));
    await controller.handleEvent(message({
      eventId: "$own",
      sender: BOT,
      replyTo: "$target",
    }));
    await controller.handleEvent(message({
      eventId: "$notice",
      msgtype: "m.notice",
      replyTo: "$target",
    }));

    expect(getEvent).not.toHaveBeenCalled();
    expect(tryAcquire).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(session.inbox.size).toBe(0);
  });

  it("drops and logs a rate-limited message without delivering its text", async () => {
    const { controller, session, log } = fixture({
      delivery: { rateLimiter: { tryAcquire: () => false } },
    });
    const listener = vi.fn();
    controller.onDelivered(listener);
    const secretBody = "hello @bot-web very private text";

    await controller.handleEvent(message({ body: secretBody }));

    expect(session.inbox.size).toBe(0);
    expect(listener).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("rate limit"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("$event"));
    expect(JSON.stringify(log.mock.calls)).not.toContain(secretBody);
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });

  it("truncates after addressing and includes the read hint", async () => {
    const { controller, session } = fixture({
      delivery: { maxDeliveredLength: 5 },
    });
    const body = "@bot-web abcdefgh";
    await controller.handleEvent(message({ body }));

    const entry = session.inbox.drain().entries[0];
    expect(entry?.text.startsWith("@bot-\n")).toBe(true);
    expect(entry?.text).toContain("truncated");
    expect(entry?.text).toContain(String(body.length));
    expect(entry?.text).toContain("matrix_read");
  });

  it("uses remembered event IDs before any reply lookup", async () => {
    const getEvent = vi.fn();
    const { controller, session } = fixture({
      client: { getEvent } as unknown as DeliveryClient,
    });
    session.rememberSentEvent("$own");

    await controller.handleEvent(message({ body: "reply", replyTo: "$own" }));

    expect(getEvent).not.toHaveBeenCalled();
    expect(session.inbox.size).toBe(1);
  });

  it("delivers a reply after getEvent proves the same account and session", async () => {
    const getEvent = vi.fn(async () => ownEvent("$target", "web"));
    const { controller, session } = fixture({
      client: { getEvent } as unknown as DeliveryClient,
    });

    await controller.handleEvent(message({
      eventId: "$reply-1",
      body: "first reply",
      replyTo: "$target",
    }));
    await controller.handleEvent(message({
      eventId: "$reply-2",
      body: "second reply",
      replyTo: "$target",
    }));

    expect(getEvent).toHaveBeenCalledTimes(1);
    expect(getEvent).toHaveBeenCalledWith(ROOM, "$target", expect.any(AbortSignal));
    expect(session.inbox.drain().entries.map((entry) => entry.event_id)).toEqual([
      "$reply-1",
      "$reply-2",
    ]);
  });

  it("caches negative reply results for another session of the same account", async () => {
    const getEvent = vi.fn(async () => ownEvent("$target", "other"));
    const { controller, session } = fixture({
      client: { getEvent } as unknown as DeliveryClient,
    });

    for (const eventId of ["$reply-1", "$reply-2"]) {
      await controller.handleEvent(message({
        eventId,
        body: "reply",
        replyTo: "$target",
      }));
    }

    expect(getEvent).toHaveBeenCalledTimes(1);
    expect(session.inbox.size).toBe(0);
  });

  it("suppresses structured mentions for another session and caches the target", async () => {
    const getEvent = vi.fn(async () => ownEvent("$target", "other"));
    const { controller, session } = fixture({
      client: { getEvent } as unknown as DeliveryClient,
    });
    session.attachedRooms.set(ROOM, {});

    await controller.handleEvent(mentionedReply("$reply-1"));
    await controller.handleEvent(mentionedReply("$reply-2"));

    expect(getEvent).toHaveBeenCalledTimes(1);
    expect(session.inbox.size).toBe(0);
  });

  it("delivers structured mentions when the reply target has no session field", async () => {
    const target = ownEvent("$target", "other");
    delete target.content[SESSION_FIELD];
    const getEvent = vi.fn(async () => target);
    const { controller, session } = fixture({
      client: { getEvent } as unknown as DeliveryClient,
    });
    session.attachedRooms.set(ROOM, {});

    await controller.handleEvent(mentionedReply("$reply-1"));
    await controller.handleEvent(mentionedReply("$reply-2"));

    expect(getEvent).toHaveBeenCalledTimes(1);
    expect(session.inbox.drain().entries.map((entry) => entry.event_id)).toEqual([
      "$reply-1",
      "$reply-2",
    ]);
  });

  it("delivers structured mentions when the reply target has a foreign sender", async () => {
    const getEvent = vi.fn(async () => ({
      ...ownEvent("$target", "other"),
      sender: ALICE,
    }));
    const { controller, session } = fixture({
      client: { getEvent } as unknown as DeliveryClient,
    });
    session.attachedRooms.set(ROOM, {});

    await controller.handleEvent(mentionedReply("$reply"));

    expect(session.inbox.size).toBe(1);
  });

  it("delivers structured mentions after a reply lookup fails and caches the failure", async () => {
    const getEvent = vi.fn(async () => {
      throw new MatrixError(`failed for ${TOKEN}`, 500, "M_UNKNOWN");
    });
    const { controller, session, log } = fixture({
      client: { getEvent } as unknown as DeliveryClient,
    });
    session.attachedRooms.set(ROOM, {});

    await controller.handleEvent(mentionedReply("$reply-1"));
    await controller.handleEvent(mentionedReply("$reply-2"));

    expect(getEvent).toHaveBeenCalledTimes(1);
    expect(session.inbox.drain().entries.map((entry) => entry.event_id)).toEqual([
      "$reply-1",
      "$reply-2",
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Reply lookup failed"));
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });

  it("does not look up a target when text or session addressing already delivers", async () => {
    const getEvent = vi.fn(async () => ownEvent("$target", "other"));
    const { controller, session } = fixture({
      client: { getEvent } as unknown as DeliveryClient,
    });
    session.attachedRooms.set(ROOM, {});

    await controller.handleEvent(mentionedReply("$text", "$target", "reply @bot"));
    await controller.handleEvent(mentionedReply("$address", "$target", "reply @bot-web"));

    expect(getEvent).not.toHaveBeenCalled();
    expect(session.inbox.size).toBe(2);
  });

  it("treats and caches lookup errors as not own without leaking the token", async () => {
    const getEvent = vi.fn(async () => {
      throw new MatrixError(`failed for ${TOKEN}`, 500, "M_UNKNOWN");
    });
    const { controller, session, log } = fixture({
      client: { getEvent } as unknown as DeliveryClient,
    });
    for (const eventId of ["$reply-1", "$reply-2"]) {
      await controller.handleEvent(message({ eventId, body: "reply", replyTo: "$target" }));
    }

    expect(getEvent).toHaveBeenCalledTimes(1);
    expect(session.inbox.size).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Reply lookup failed"));
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });

  it("does not look up fallback replies", async () => {
    const getEvent = vi.fn();
    const { controller, session } = fixture({
      client: { getEvent } as unknown as DeliveryClient,
    });
    await controller.handleEvent(message({
      body: "fallback",
      replyTo: "$target",
      replyIsFallback: true,
      threadId: "$thread",
    }));
    expect(getEvent).not.toHaveBeenCalled();
    expect(session.inbox.size).toBe(0);
  });

  it("resolves room and sender names and all entry fields", async () => {
    const roomState = vi.fn(async (_roomId: string, type: string) =>
      type === "m.room.name" ? { name: "Resolved room" } : null
    );
    const joinedMembers = vi.fn(async () => ({
      joined: { [ALICE]: { display_name: "Alice Example" } },
    }));
    const client = { roomState, joinedMembers } as unknown as DeliveryClient;
    const { controller, session } = fixture({ client, cacheDetails: false });
    const listener = vi.fn();
    controller.onDelivered(listener);

    await controller.handleEvent(message({
      eventId: "$names",
      threadId: "$thread",
    }));

    const entry = session.inbox.drain().entries[0];
    expect(entry).toEqual({
      room_id: ROOM,
      room_name: "Resolved room",
      sender: ALICE,
      sender_name: "Alice Example",
      event_id: "$names",
      thread_id: "$thread",
      timestamp: 1_700_000_000_000,
      text: "hello @bot-web",
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(entry);
  });

  it("falls back to IDs when name resolution fails", async () => {
    const client = {
      roomState: vi.fn(async () => {
        throw new MatrixError("state failed", 500, "M_UNKNOWN");
      }),
      joinedMembers: vi.fn(async () => ({ joined: {} })),
    } as unknown as DeliveryClient;
    const { controller, session } = fixture({ client, cacheDetails: false });

    await controller.handleEvent(message({ eventId: "$fallback" }));

    expect(session.inbox.drain().entries[0]).toMatchObject({
      room_name: ROOM,
      sender_name: ALICE,
      event_id: "$fallback",
    });
  });

  it("notifies each listener once per unique event and isolates listener errors", async () => {
    const { controller, session, log } = fixture();
    const first = vi.fn(() => {
      throw new Error("listener controlled text");
    });
    const second = vi.fn();
    controller.onDelivered(first);
    controller.onDelivered(second);
    const event = message({ eventId: "$unique", body: "hello @bot-web unique body" });

    await Promise.all([
      controller.handleEvent(event),
      controller.handleEvent(event),
      controller.handleEvent(event),
    ]);

    expect(session.inbox.size).toBe(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("listener failed"));
    expect(JSON.stringify(log.mock.calls)).not.toContain("unique body");
    expect(JSON.stringify(log.mock.calls)).not.toContain("listener controlled text");
  });

  it("delivers nothing without a session name", async () => {
    const getEvent = vi.fn();
    const { controller, session } = fixture({
      sessionName: "",
      client: { getEvent } as unknown as DeliveryClient,
      delivery: { rateLimiter: { tryAcquire: vi.fn(() => true) } },
    });
    session.rememberSentEvent("$own");
    await controller.handleEvent(message({
      body: "@bot @bot-web",
      mentionedUserIds: [BOT],
      replyTo: "$own",
    }));
    expect(session.inbox.size).toBe(0);
    expect(getEvent).not.toHaveBeenCalled();
  });
});

describe("delivery invitations and leaves", () => {
  it("joins only invitations from allowed senders, even without a session name", async () => {
    const join = vi.fn(async (roomId: string) => ({ room_id: roomId }));
    const { controller, session } = fixture({
      sessionName: "",
      client: { join } as unknown as DeliveryClient,
    });

    await controller.handleEvent({ kind: "invite", roomId: ROOM, inviter: MALLORY });
    expect(join).not.toHaveBeenCalled();
    await controller.handleEvent({ kind: "invite", roomId: ROOM, inviter: ALICE });
    await controller.handleEvent({ kind: "invite", roomId: ROOM, inviter: ALICE });

    expect(join).toHaveBeenCalledTimes(1);
    expect(session.inbox.size).toBe(0);
  });

  it("bounds failed join retries and uses injectable waits", async () => {
    const join = vi.fn(async () => {
      throw new MatrixError("temporary", 500, "M_UNKNOWN");
    });
    const joinedRooms = vi.fn(async () => ({ joined_rooms: [] }));
    const sleep = vi.fn(async () => undefined);
    const { controller, log } = fixture({
      client: { join, joinedRooms } as unknown as DeliveryClient,
      delivery: { joinAttempts: 3, joinRetryDelayMs: 7, sleep },
    });

    await controller.handleEvent({ kind: "invite", roomId: ROOM, inviter: ALICE });

    expect(join).toHaveBeenCalledTimes(3);
    expect(joinedRooms).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(7, expect.any(AbortSignal));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("after 3 attempts"));
  });

  it("does not retry a 401 join", async () => {
    const join = vi.fn(async () => {
      throw new MatrixError("bad token", 401, "M_UNKNOWN_TOKEN");
    });
    const joinedRooms = vi.fn();
    const sleep = vi.fn();
    const { controller } = fixture({
      client: { join, joinedRooms } as unknown as DeliveryClient,
      delivery: { sleep },
    });

    await controller.handleEvent({ kind: "invite", roomId: ROOM, inviter: ALICE });

    expect(join).toHaveBeenCalledTimes(1);
    expect(joinedRooms).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("counts membership confirmed after a failed join as success", async () => {
    const join = vi.fn(async () => {
      throw new MatrixError("already joined", 403, "M_FORBIDDEN");
    });
    const joinedRooms = vi.fn(async () => ({ joined_rooms: [ROOM] }));
    const sleep = vi.fn();
    const { controller, log } = fixture({
      client: { join, joinedRooms } as unknown as DeliveryClient,
      delivery: { sleep },
    });

    await controller.handleEvent({ kind: "invite", roomId: ROOM, inviter: ALICE });
    await controller.handleEvent({ kind: "invite", roomId: ROOM, inviter: ALICE });

    expect(join).toHaveBeenCalledTimes(1);
    expect(joinedRooms).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("confirmed existing membership"));
  });

  it("detaches a left room and invalidates its cached details", async () => {
    const { controller, session } = fixture();
    session.attachedRooms.set(ROOM, { name: "Cached room" });
    expect(session.roomDetailsCache.get(ROOM)).toBeDefined();

    await controller.handleEvent({ kind: "leave", roomId: ROOM });

    expect(session.attachedRooms.has(ROOM)).toBe(false);
    expect(session.roomDetailsCache.get(ROOM)).toBeUndefined();
  });
});

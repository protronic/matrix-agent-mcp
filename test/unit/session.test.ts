import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { clearRegisteredSecrets } from "../../src/log.js";
import type { MatrixClient } from "../../src/matrix/types.js";
import {
  localpartOf,
  RoomDetailsCache,
  SENT_EVENT_HISTORY_LIMIT,
  Session,
  SessionNotReadyError,
  sessionAddress,
} from "../../src/session.js";

const TOKEN = "syt_SECRET_TOKEN_do_not_leak_123";
const client = {
  whoami: async () => ({ user_id: "@mistral:example.org" }),
} as unknown as MatrixClient;

function config(sessionName?: string) {
  return loadConfig({
    MATRIX_HOMESERVER_URL: "https://matrix.example.org/",
    MATRIX_ACCESS_TOKEN: TOKEN,
    ...(sessionName ? { MATRIX_SESSION_NAME: sessionName } : {}),
    MATRIX_ALLOWED_SENDERS: "@alice:example.org",
  });
}

afterEach(() => {
  clearRegisteredSecrets();
});

describe("session helpers", () => {
  it("derives localparts and addresses from the authenticated account", () => {
    expect(localpartOf("@mistral:example.org")).toBe("mistral");
    expect(localpartOf("@some_bot:matrix.example.org:8448")).toBe("some_bot");
    expect(sessionAddress("mistral", "work")).toBe("@mistral-work");
    expect(sessionAddress("mistral", undefined)).toBeUndefined();
    expect(() => localpartOf("not-a-matrix-id")).toThrow(/Matrix user ID/);
  });

  it("returns a ready snapshot without hard-coding an account name", () => {
    const session = new Session({
      config: config("work"),
      client,
      userId: "@mistral:example.org",
      localpart: "mistral",
    });
    const ready = session.requireReady();
    expect(ready.client).toBe(client);
    expect(ready.userId).toBe("@mistral:example.org");
    expect(ready.localpart).toBe("mistral");
    expect(ready.address).toBe("@mistral-work");
    expect(ready.allowedSenders).toEqual(["@alice:example.org"]);
    expect(ready.attachedRooms.size).toBe(0);
  });

  it("throws the recorded startup reason and does not expose the token", () => {
    const session = new Session({
      config: config(),
      startupError: `whoami failed for ${TOKEN}`,
    });
    expect(() => session.requireReady()).toThrow(SessionNotReadyError);
    try {
      session.requireReady();
    } catch (error) {
      expect((error as Error).message).toContain("whoami failed");
      expect((error as Error).message).not.toContain(TOKEN);
    }
  });

  it("waits for a pending startup promise", async () => {
    let finish: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const session = new Session({ startupPromise: pending });
    let completed = false;
    const waiting = session.waitForStartup().then(() => {
      completed = true;
    });
    await Promise.resolve();
    expect(completed).toBe(false);
    finish?.();
    await waiting;
    expect(completed).toBe(true);
  });
});

describe("per-session tool state", () => {
  it("evicts the oldest remembered sent event IDs at the fixed bound", () => {
    const session = new Session();
    for (let index = 0; index < SENT_EVENT_HISTORY_LIMIT + 5; index += 1) {
      session.rememberSentEvent(`$event-${index}`);
    }

    expect(session.wasSentByThisSession("$event-0")).toBe(false);
    expect(session.wasSentByThisSession("$event-4")).toBe(false);
    expect(session.wasSentByThisSession("$event-5")).toBe(true);
    expect(session.wasSentByThisSession(`$event-${SENT_EVENT_HISTORY_LIMIT + 4}`)).toBe(true);

    // Re-remembering refreshes recency; the next insert evicts the new oldest.
    session.rememberSentEvent(`$event-${SENT_EVENT_HISTORY_LIMIT + 4}`);
    session.rememberSentEvent("$new-event");
    expect(session.wasSentByThisSession("$event-5")).toBe(false);
    expect(session.wasSentByThisSession(`$event-${SENT_EVENT_HISTORY_LIMIT + 4}`)).toBe(true);
    expect(session.wasSentByThisSession("$new-event")).toBe(true);
  });

  it("does not share sent event IDs or room caches between sessions", () => {
    const first = new Session();
    const second = new Session();
    first.rememberSentEvent("$first");
    first.roomDetailsCache.set("!room:test", { name: "First", members: {} });

    expect(first.wasSentByThisSession("$first")).toBe(true);
    expect(second.wasSentByThisSession("$first")).toBe(false);
    expect(second.roomDetailsCache.get("!room:test")).toBeUndefined();
  });

  it("owns an independent inbox and applies the configured bound at construction", () => {
    const first = new Session();
    const second = new Session();
    expect(first.inbox).not.toBe(second.inbox);
    const entry = {
      room_id: "!room:test",
      room_name: "Room",
      sender: "@alice:test",
      sender_name: "Alice",
      event_id: "$first",
      timestamp: 1,
      text: "hello",
    };
    first.inbox.add(entry);
    expect(first.inbox.size).toBe(1);
    expect(second.inbox.size).toBe(0);

    const limited = new Session({ config: { ...config("work"), inboxLimit: 1 } });
    limited.inbox.add(entry);
    limited.inbox.add({ ...entry, event_id: "$second" });
    expect(limited.inbox.size).toBe(1);
    expect(limited.inbox.dropped).toBe(1);
  });

  it("invalidates only the requested room details", () => {
    const cache = new RoomDetailsCache();
    cache.set("!a:test", { name: "A", members: {} });
    cache.set("!b:test", { name: "B", members: {} });
    cache.invalidate("!a:test");
    expect(cache.get("!a:test")).toBeUndefined();
    expect(cache.get("!b:test")?.name).toBe("B");
  });

  it("expires room details at the TTL", () => {
    let now = 1000;
    const cache = new RoomDetailsCache(50, 2, () => now);
    cache.set("!room:test", { name: "Room", members: {} });
    now += 49;
    expect(cache.get("!room:test")?.name).toBe("Room");
    now += 1;
    expect(cache.get("!room:test")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("bounds room details with LRU eviction", () => {
    const cache = new RoomDetailsCache(1000, 2, () => 0);
    cache.set("!a:test", { name: "A", members: {} });
    cache.set("!b:test", { name: "B", members: {} });
    expect(cache.get("!a:test")?.name).toBe("A");
    cache.set("!c:test", { name: "C", members: {} });

    expect(cache.get("!b:test")).toBeUndefined();
    expect(cache.get("!a:test")?.name).toBe("A");
    expect(cache.get("!c:test")?.name).toBe("C");
    expect(cache.size).toBe(2);
  });
});

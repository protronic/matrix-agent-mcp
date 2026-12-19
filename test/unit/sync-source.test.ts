import { afterEach, describe, expect, it, vi } from "vitest";

import type { SimpleEvent } from "../../src/core/events.js";
import {
  createSyncSource,
  INITIAL_SYNC_FILTER,
  SYNC_FILTER,
} from "../../src/events/sync-source.js";
import type {
  EventSource,
  EventSourceStatus,
} from "../../src/events/source.js";
import { clearRegisteredSecrets, registerSecret } from "../../src/log.js";
import { MatrixError } from "../../src/matrix/client.js";
import type {
  MatrixEvent,
  SyncOptions,
  SyncResponse,
} from "../../src/matrix/types.js";

const OWN_USER_ID = "@bot:example.org";
const SENDER = "@alice:example.org";
const ROOM_ID = "!room:example.org";
const INVITE_ROOM_ID = "!invite:example.org";
const LEFT_ROOM_ID = "!left:example.org";
const SECRET = "sync-source-unit-test-secret";

interface RecordedCall {
  options: SyncOptions | undefined;
  signal: AbortSignal | undefined;
}

const sources: EventSource[] = [];

afterEach(async () => {
  await Promise.all(sources.splice(0).map((source) => source.stop()));
  clearRegisteredSecrets();
  vi.restoreAllMocks();
});

function track(source: EventSource): EventSource {
  sources.push(source);
  return source;
}

function messageEvent(eventId: string, body = eventId): MatrixEvent {
  return {
    type: "m.room.message",
    event_id: eventId,
    sender: SENDER,
    origin_server_ts: 1_700_000_000_000,
    content: { msgtype: "m.text", body },
  };
}

function syncResponse(
  nextBatch: string,
  events: MatrixEvent[] = [],
  limited = false,
): SyncResponse {
  return {
    next_batch: nextBatch,
    rooms: {
      join: {
        [ROOM_ID]: {
          timeline: { events, ...(limited ? { limited: true } : {}) },
        },
      },
    },
  };
}

function pendingOnAbort<T>(signal: AbortSignal | undefined): Promise<T> {
  const rejectAborted = () => new MatrixError("Matrix request aborted (ABORTED)", 0, "ABORTED");
  if (signal === undefined) {
    return Promise.reject(new Error("Expected an abort signal"));
  }
  if (signal.aborted) {
    return Promise.reject(rejectAborted());
  }
  return new Promise<T>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(rejectAborted()), { once: true });
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function firstMessageId(events: SimpleEvent[]): string {
  const first = events[0];
  return first?.kind === "message" ? first.eventId : "none";
}

describe("sync source filters", () => {
  it("limits event types and uses an empty timeline inclusion list initially", () => {
    const regular = {
      presence: { types: [] },
      account_data: { types: [] },
      room: {
        include_leave: true,
        timeline: { types: ["m.room.message", "m.room.encrypted"] },
        state: {
          types: ["m.room.name", "m.room.canonical_alias", "m.room.member"],
          lazy_load_members: true,
        },
        ephemeral: { types: [] },
        account_data: { types: [] },
      },
    };

    expect(SYNC_FILTER).toEqual(regular);
    expect(INITIAL_SYNC_FILTER).toEqual({
      ...regular,
      room: { ...regular.room, timeline: { types: [] } },
    });
    expect(INITIAL_SYNC_FILTER.room?.timeline?.limit).toBeUndefined();
  });
});

describe("createSyncSource", () => {
  it("starts from now, discards initial messages, and never backfills a limited response", async () => {
    const calls: RecordedCall[] = [];
    const log = vi.fn();
    const initial: SyncResponse = {
      next_batch: "batch-1",
      rooms: {
        join: {
          [ROOM_ID]: { timeline: { events: [messageEvent("$old", "old")] } },
        },
        invite: {
          [INVITE_ROOM_ID]: {
            invite_state: {
              events: [{
                type: "m.room.member",
                state_key: OWN_USER_ID,
                sender: SENDER,
                content: { membership: "invite" },
              }],
            },
          },
        },
        leave: { [LEFT_ROOM_ID]: {} },
      },
    };
    const sync = vi.fn((options?: SyncOptions, signal?: AbortSignal): Promise<SyncResponse> => {
      calls.push({ options, signal });
      if (calls.length === 1) {
        return Promise.resolve(initial);
      }
      if (calls.length === 2) {
        return Promise.resolve(syncResponse("batch-2", [messageEvent("$new", "new")], true));
      }
      return pendingOnAbort(signal);
    });
    const source = track(createSyncSource({
      client: { sync },
      userId: OWN_USER_ID,
      timeoutMs: 1234,
      sleep: vi.fn(async () => undefined),
      random: () => 1,
      log,
    }));
    const batches: SimpleEvent[][] = [];
    source.onEvents((events) => {
      batches.push(events);
    });

    source.start();
    source.start();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(3);
      expect(batches).toHaveLength(2);
    });

    expect(calls[0]?.options).toEqual({ timeout: 0, filter: INITIAL_SYNC_FILTER });
    expect(calls[0]?.options).not.toHaveProperty("since");
    expect(calls[1]?.options).toEqual({
      since: "batch-1",
      timeout: 1234,
      filter: SYNC_FILTER,
    });
    expect(calls[2]?.options).toEqual({
      since: "batch-2",
      timeout: 1234,
      filter: SYNC_FILTER,
    });
    expect(batches[0]).toEqual([{
      kind: "invite",
      roomId: INVITE_ROOM_ID,
      inviter: SENDER,
    }]);
    expect(firstMessageId(batches[1] ?? [])).toBe("$new");
    expect(batches.flat().some((event) =>
      event.kind === "message" && event.eventId === "$old"
    )).toBe(false);
    expect(batches.flat().some((event) => event.kind === "leave")).toBe(false);
    expect(source.status.state).toBe("running");

    const stopping = source.stop();
    expect(calls[2]?.signal?.aborted).toBe(true);
    await stopping;
    expect(source.status).toEqual({ state: "stopped" });
    expect(log).not.toHaveBeenCalled();
    source.start();
    expect(calls).toHaveLength(3);
  });

  it("stays not_started until the first response and skips empty batches", async () => {
    const first = deferred<SyncResponse>();
    const calls: RecordedCall[] = [];
    const sync = vi.fn((options?: SyncOptions, signal?: AbortSignal): Promise<SyncResponse> => {
      calls.push({ options, signal });
      return calls.length === 1 ? first.promise : pendingOnAbort(signal);
    });
    const source = track(createSyncSource({
      client: { sync },
      userId: OWN_USER_ID,
      sleep: vi.fn(async () => undefined),
    }));
    const onEvents = vi.fn();
    source.onEvents(onEvents);

    source.start();
    source.start();
    expect(source.status).toEqual({ state: "not_started" });
    expect(calls).toHaveLength(1);

    first.resolve(syncResponse("batch-1"));
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
      expect(source.status.state).toBe("running");
    });
    expect(calls[1]?.options?.since).toBe("batch-1");
    expect(onEvents).not.toHaveBeenCalled();
    await source.stop();
  });

  it("grows exponential backoff to its cap and keeps since across errors", async () => {
    const external = new AbortController();
    const calls: RecordedCall[] = [];
    const waits: number[] = [];
    const sleepSignals: AbortSignal[] = [];
    const statuses: EventSourceStatus[] = [];
    const random = vi.fn(() => 1);
    const sync = vi.fn((options?: SyncOptions, signal?: AbortSignal): Promise<SyncResponse> => {
      calls.push({ options, signal });
      if (calls.length === 1) {
        return Promise.resolve(syncResponse("batch-1"));
      }
      return Promise.reject(new MatrixError(`failure-${calls.length}`, 500, "M_UNKNOWN"));
    });
    const source = track(createSyncSource({
      client: { sync },
      userId: OWN_USER_ID,
      signal: external.signal,
      backoffMinMs: 100,
      backoffMaxMs: 250,
      random,
      sleep: vi.fn(async (ms: number, signal: AbortSignal) => {
        waits.push(ms);
        sleepSignals.push(signal);
        if (waits.length === 4) {
          external.abort();
        }
      }),
      log: vi.fn(),
    }));
    source.onStatus((status) => statuses.push(status));

    source.start();
    await vi.waitFor(() => expect(waits).toHaveLength(4));
    await source.stop();

    expect(waits).toEqual([100, 200, 250, 250]);
    expect(random).toHaveBeenCalledTimes(4);
    expect(calls).toHaveLength(5);
    expect(calls.slice(1).every((call) => call.options?.since === "batch-1")).toBe(true);
    expect(statuses.some((status) =>
      status.state === "backoff" && status.detail === "failure-2"
    )).toBe(true);
    expect(statuses.some((status) =>
      status.state === "backoff" && status.detail === "failure-5"
    )).toBe(true);
    expect(sleepSignals.every((signal) => signal.aborted)).toBe(true);
  });

  it("applies jitter and waits at least retryAfterMs for a 429", async () => {
    const external = new AbortController();
    const waits: number[] = [];
    const statuses: EventSourceStatus[] = [];
    const sync = vi.fn((_options?: SyncOptions, _signal?: AbortSignal): Promise<SyncResponse> =>
      Promise.reject(new MatrixError("rate limited", 429, "M_LIMIT_EXCEEDED", 80))
    );
    const source = track(createSyncSource({
      client: { sync },
      userId: OWN_USER_ID,
      signal: external.signal,
      backoffMinMs: 100,
      backoffMaxMs: 1000,
      random: () => 0.5,
      sleep: vi.fn(async (ms: number) => {
        waits.push(ms);
        external.abort();
      }),
      log: vi.fn(),
    }));
    source.onStatus((status) => statuses.push(status));

    source.start();
    await vi.waitFor(() => expect(waits).toHaveLength(1));
    await source.stop();

    // Full jitter would wait 50 ms; the server's 80 ms minimum wins.
    expect(waits).toEqual([80]);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(statuses.some((status) =>
      status.state === "backoff" && status.detail === "rate limited"
    )).toBe(true);
  });

  it("resets backoff after a success and aborts a pending backoff sleep on stop", async () => {
    const calls: RecordedCall[] = [];
    const waits: number[] = [];
    const sleepSignals: AbortSignal[] = [];
    const statuses: EventSourceStatus[] = [];
    const log = vi.fn();
    const sync = vi.fn((options?: SyncOptions, signal?: AbortSignal): Promise<SyncResponse> => {
      calls.push({ options, signal });
      if (calls.length === 1) {
        return Promise.resolve(syncResponse("batch-1"));
      }
      if (calls.length === 2) {
        return Promise.reject(new Error("first failure"));
      }
      if (calls.length === 3) {
        return Promise.resolve(syncResponse("batch-3"));
      }
      if (calls.length === 4) {
        return Promise.reject(new Error("second failure"));
      }
      return pendingOnAbort(signal);
    });
    const source = track(createSyncSource({
      client: { sync },
      userId: OWN_USER_ID,
      backoffMinMs: 100,
      backoffMaxMs: 1000,
      random: () => 1,
      sleep: vi.fn((ms: number, signal: AbortSignal): Promise<void> => {
        waits.push(ms);
        sleepSignals.push(signal);
        return waits.length === 1 ? Promise.resolve() : pendingOnAbort<void>(signal);
      }),
      log,
    }));
    source.onStatus((status) => statuses.push(status));

    source.start();
    await vi.waitFor(() => expect(waits).toHaveLength(2));

    expect(waits).toEqual([100, 100]);
    expect(calls).toHaveLength(4);
    expect(calls[2]?.options?.since).toBe("batch-1");
    expect(calls[3]?.options?.since).toBe("batch-3");
    expect(statuses.map((status) => status.state)).toEqual([
      "running",
      "backoff",
      "running",
      "backoff",
    ]);

    const stopping = source.stop();
    expect(sleepSignals[1]?.aborted).toBe(true);
    await stopping;
    expect(calls).toHaveLength(4);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("first failure"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("second failure"));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("ABORTED"));
  });

  it("ends permanently on 401 and redacts the status detail", async () => {
    registerSecret(SECRET);
    const sleep = vi.fn(async () => undefined);
    const log = vi.fn();
    const sync = vi.fn((_options?: SyncOptions, _signal?: AbortSignal): Promise<SyncResponse> =>
      Promise.reject(new MatrixError(
        `rejected ${SECRET}\nplease sign in again`,
        401,
        "M_UNKNOWN_TOKEN",
      ))
    );
    const source = track(createSyncSource({
      client: { sync },
      userId: OWN_USER_ID,
      sleep,
      log,
    }));

    source.start();
    await vi.waitFor(() => expect(source.status.state).toBe("unauthorized"));

    expect(source.status.detail).toContain("[redacted]");
    expect(source.status.detail).not.toContain(SECRET);
    expect(source.status.detail).not.toMatch(/[\r\n]/);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("[redacted]"));
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();

    source.start();
    await source.stop();
    expect(source.status.state).toBe("unauthorized");
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it("isolates listener failures and awaits async listeners before the next poll", async () => {
    const calls: RecordedCall[] = [];
    const order: string[] = [];
    const log = vi.fn();
    const sleep = vi.fn(async () => undefined);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sync = vi.fn((options?: SyncOptions, signal?: AbortSignal): Promise<SyncResponse> => {
      calls.push({ options, signal });
      if (calls.length === 1) {
        return Promise.resolve(syncResponse("batch-1"));
      }
      if (calls.length === 2) {
        return Promise.resolve(syncResponse("batch-2", [messageEvent("$first")]));
      }
      if (calls.length === 3) {
        return Promise.resolve(syncResponse("batch-3", [messageEvent("$second")]));
      }
      return pendingOnAbort(signal);
    });
    const source = track(createSyncSource({
      client: { sync },
      userId: OWN_USER_ID,
      sleep,
      log,
    }));
    source.onEvents(async (events) => {
      const id = firstMessageId(events);
      order.push(`rejecting:${id}`);
      await Promise.resolve();
      if (id === "$first") {
        throw new Error("listener failure");
      }
    });
    source.onEvents(async (events) => {
      const id = firstMessageId(events);
      order.push(`start:${id}`);
      if (id === "$first") {
        await gate;
      }
      order.push(`end:${id}`);
    });

    source.start();
    await vi.waitFor(() => expect(order).toContain("start:$first"));
    expect(calls).toHaveLength(2);
    expect(order).toEqual(["rejecting:$first", "start:$first"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Event listener failed"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("listener failure"));

    release();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(4);
      expect(order).toContain("end:$second");
    });
    expect(order).toEqual([
      "rejecting:$first",
      "start:$first",
      "end:$first",
      "rejecting:$second",
      "start:$second",
      "end:$second",
    ]);
    expect(sleep).not.toHaveBeenCalled();
    await source.stop();
  });

  it("aborts a pending long-poll when the external signal aborts", async () => {
    const external = new AbortController();
    const calls: RecordedCall[] = [];
    const log = vi.fn();
    const sync = vi.fn((options?: SyncOptions, signal?: AbortSignal): Promise<SyncResponse> => {
      calls.push({ options, signal });
      return calls.length === 1
        ? Promise.resolve(syncResponse("batch-1"))
        : pendingOnAbort(signal);
    });
    const source = track(createSyncSource({
      client: { sync },
      userId: OWN_USER_ID,
      signal: external.signal,
      sleep: vi.fn(async () => undefined),
      log,
    }));

    source.start();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    external.abort();

    expect(calls[1]?.signal?.aborted).toBe(true);
    expect(source.status).toEqual({ state: "stopped" });
    await source.stop();
    source.start();
    expect(calls).toHaveLength(2);
    expect(log).not.toHaveBeenCalled();
  });

  it("keeps independent cursors for independent source instances", async () => {
    async function makeSource(prefix: string) {
      const calls: RecordedCall[] = [];
      const sync = vi.fn((options?: SyncOptions, signal?: AbortSignal): Promise<SyncResponse> => {
        calls.push({ options, signal });
        return calls.length === 1
          ? Promise.resolve(syncResponse(`${prefix}-1`))
          : pendingOnAbort(signal);
      });
      const source = track(createSyncSource({
        client: { sync },
        userId: OWN_USER_ID,
        sleep: vi.fn(async () => undefined),
      }));
      source.start();
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      return { source, calls };
    }

    const left = await makeSource("left");
    const right = await makeSource("right");

    expect(left.calls[1]?.options?.since).toBe("left-1");
    expect(right.calls[1]?.options?.since).toBe("right-1");
    await Promise.all([left.source.stop(), right.source.stop()]);
  });
});

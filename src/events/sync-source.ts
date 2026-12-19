import { setTimeout as delay } from "node:timers/promises";

import { parseSyncResponse } from "../core/sync-parse.js";
import type { SimpleEvent } from "../core/events.js";
import { errorText, log as defaultLog, redact } from "../log.js";
import { MatrixError } from "../matrix/client.js";
import type {
  MatrixClient,
  RoomEventFilter,
  SyncFilter,
  SyncOptions,
  SyncResponse,
} from "../matrix/types.js";
import type {
  EventListener,
  EventSource,
  EventSourceState,
  EventSourceStatus,
  StatusListener,
} from "./source.js";

export interface SyncSourceOptions {
  client: Pick<MatrixClient, "sync">;
  userId: string;
  /** Aborting ends the source (state "stopped") and cancels a pending long-poll. */
  signal?: AbortSignal;
  timeoutMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  random?: () => number;
  /** Abortable sleep, injectable for tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: (message: string) => void;
}

function createSyncFilter(timeline: RoomEventFilter): SyncFilter {
  return {
    presence: { types: [] },
    account_data: { types: [] },
    room: {
      // The spec defaults include_leave to false; leave updates are needed for
      // LeaveEvent delivery.
      include_leave: true,
      timeline,
      state: {
        types: ["m.room.name", "m.room.canonical_alias", "m.room.member"],
        lazy_load_members: true,
      },
      ephemeral: { types: [] },
      account_data: { types: [] },
    },
  };
}

export const SYNC_FILTER: SyncFilter = createSyncFilter({
  types: ["m.room.message", "m.room.encrypted"],
});

export const INITIAL_SYNC_FILTER: SyncFilter = createSyncFilter({
  // The filtering section defines types as the event types to include and
  // requires limit to be greater than zero. An empty inclusion list selects no
  // timeline events without relying on an invalid limit: 0.
  // https://spec.matrix.org/latest/client-server-api/#filtering
  types: [],
});

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

function cleanDetail(error: unknown): string {
  const singleLine = redact(errorText(error)).trim().replace(/\s+/g, " ");
  return (singleLine || "Sync failed").slice(0, 300);
}

function readNextBatch(response: SyncResponse): string {
  if (
    typeof response !== "object" ||
    response === null ||
    typeof response.next_batch !== "string" ||
    response.next_batch.length === 0
  ) {
    throw new Error("Matrix sync response is missing a valid next_batch");
  }
  return response.next_batch;
}

export function createSyncSource(options: SyncSourceOptions): EventSource {
  const timeoutMs = Math.max(0, options.timeoutMs ?? 30_000);
  const backoffMinMs = Math.max(0, options.backoffMinMs ?? 1_000);
  const backoffMaxMs = Math.max(backoffMinMs, options.backoffMaxMs ?? 60_000);
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? abortableSleep;
  const writeLog = options.log ?? defaultLog;
  const controller = new AbortController();
  const eventListeners = new Set<EventListener>();
  const statusListeners = new Set<StatusListener>();

  let currentStatus: EventSourceStatus = { state: "not_started" };
  let startCalled = false;
  let stopRequested = false;
  let initialized = false;
  let since: string | undefined;
  let nextBackoffMs = backoffMinMs;
  let loopPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;

  function diagnostic(message: string): void {
    try {
      writeLog(redact(message).trim().replace(/\s+/g, " "));
    } catch {
      // A diagnostic sink must not terminate event delivery.
    }
  }

  function setStatus(state: EventSourceState, detail?: string): void {
    if (currentStatus.state === state && currentStatus.detail === detail) {
      return;
    }
    currentStatus = detail === undefined ? { state } : { state, detail };
    for (const listener of [...statusListeners]) {
      try {
        listener({ ...currentStatus });
      } catch (error) {
        diagnostic(`Status listener failed: ${cleanDetail(error)}`);
      }
    }
  }

  async function emit(events: SimpleEvent[]): Promise<void> {
    for (const listener of [...eventListeners]) {
      try {
        await listener(events);
      } catch (error) {
        diagnostic(`Event listener failed: ${cleanDetail(error)}`);
      }
    }
  }

  function onExternalAbort(): void {
    void stop();
  }

  function removeExternalAbortListener(): void {
    options.signal?.removeEventListener("abort", onExternalAbort);
  }

  function stop(): Promise<void> {
    if (stopPromise !== undefined) {
      return stopPromise;
    }
    if (currentStatus.state === "unauthorized") {
      return loopPromise ?? Promise.resolve();
    }

    stopRequested = true;
    controller.abort();
    setStatus("stopped");
    removeExternalAbortListener();
    stopPromise = loopPromise ?? Promise.resolve();
    return stopPromise;
  }

  async function run(): Promise<void> {
    try {
      while (!controller.signal.aborted) {
        const initial = !initialized;
        const syncOptions: SyncOptions = initial
          ? { timeout: 0, filter: INITIAL_SYNC_FILTER }
          : { since, timeout: timeoutMs, filter: SYNC_FILTER };

        try {
          const response = await options.client.sync(syncOptions, controller.signal);
          if (controller.signal.aborted) {
            break;
          }

          since = readNextBatch(response);
          const parsed = parseSyncResponse(response, options.userId);
          initialized = true;
          nextBackoffMs = backoffMinMs;
          setStatus("running");

          // An initial sync establishes the cursor. Even if a server ignores
          // the empty timeline filter, only its open invitations are useful.
          const events = initial
            ? parsed.filter((event) => event.kind === "invite")
            : parsed;
          if (events.length > 0 && !controller.signal.aborted) {
            await emit(events);
          }
        } catch (error) {
          if (controller.signal.aborted || stopRequested) {
            break;
          }
          if (error instanceof MatrixError && error.unauthorized) {
            const detail = cleanDetail(error);
            diagnostic(`Sync authorization failed: ${detail}`);
            setStatus("unauthorized", detail);
            break;
          }

          const detail = cleanDetail(error);
          diagnostic(`Sync request failed: ${detail}`);
          const backoffCeiling = nextBackoffMs;
          nextBackoffMs = Math.min(
            backoffMaxMs,
            Math.max(backoffMinMs, nextBackoffMs * 2),
          );
          const sample = random();
          const fraction = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0;
          // Full jitter keeps the exponential ceiling capped while varying the
          // actual delay between zero and that ceiling.
          let waitMs = Math.floor(backoffCeiling * fraction);
          if (error instanceof MatrixError && error.status === 429 &&
            typeof error.retryAfterMs === "number" &&
            Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0) {
            waitMs = Math.max(waitMs, error.retryAfterMs);
          }

          setStatus("backoff", detail);
          try {
            await sleep(waitMs, controller.signal);
          } catch (sleepError) {
            if (controller.signal.aborted || stopRequested) {
              break;
            }
            diagnostic(`Sync backoff sleep failed: ${cleanDetail(sleepError)}`);
          }
        }
      }
    } finally {
      removeExternalAbortListener();
    }
  }

  function start(): void {
    if (
      startCalled ||
      currentStatus.state === "stopped" ||
      currentStatus.state === "unauthorized" ||
      controller.signal.aborted
    ) {
      return;
    }
    startCalled = true;
    // Deliberately remain not_started until the first response succeeds.
    loopPromise = run();
  }

  if (options.signal?.aborted) {
    stop();
  } else {
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  }

  return {
    start,
    stop,
    onEvents(listener: EventListener): () => void {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onStatus(listener: StatusListener): () => void {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    get status(): EventSourceStatus {
      return { ...currentStatus };
    },
  };
}

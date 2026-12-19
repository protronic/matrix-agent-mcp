import type { SimpleEvent } from "../core/events.js";

/**
 * State of an event source:
 * - not_started: start() has not been called
 * - running: connected and receiving
 * - backoff: waiting after an error before the next attempt
 * - unauthorized: the access token was rejected; the source ended for good
 * - stopped: ended by stop() or the abort signal
 */
export type EventSourceState =
  | "not_started"
  | "running"
  | "backoff"
  | "unauthorized"
  | "stopped";

export interface EventSourceStatus {
  state: EventSourceState;
  /** Short, token-free, single-line explanation (for example the last error). */
  detail?: string;
}

export type EventListener = (events: SimpleEvent[]) => void | Promise<void>;
export type StatusListener = (status: EventSourceStatus) => void;

/**
 * Small interface for receiving Matrix events. Nothing outside the concrete
 * implementation knows how events are obtained.
 */
export interface EventSource {
  /** Begin receiving; returns immediately. Calling it twice has no effect. */
  start(): void;
  /** End receiving and resolve once no request is pending anymore. */
  stop(): Promise<void>;
  /** Register a listener for batches of events; returns an unsubscribe function. */
  onEvents(listener: EventListener): () => void;
  /** Register a listener for status changes; returns an unsubscribe function. */
  onStatus(listener: StatusListener): () => void;
  readonly status: EventSourceStatus;
}

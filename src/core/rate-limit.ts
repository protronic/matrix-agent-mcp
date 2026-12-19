export const DEFAULT_RATE_LIMIT_PER_MINUTE = 10;

const DEFAULT_WINDOW_MS = 60_000;

/** A sliding-window delivery limiter with independent state per sender. */
export class SenderRateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly deliveries = new Map<string, number[]>();

  constructor(options?: { limit?: number; windowMs?: number; now?: () => number }) {
    this.limit = options?.limit ?? DEFAULT_RATE_LIMIT_PER_MINUTE;
    this.windowMs = options?.windowMs ?? DEFAULT_WINDOW_MS;
    this.now = options?.now ?? Date.now;
  }

  /** Record and allow a delivery, or reject it without recording the attempt. */
  tryAcquire(sender: string): boolean {
    const now = this.now();
    const cutoff = now - this.windowMs;

    // Clean every sender so idle sender keys do not accumulate indefinitely.
    for (const [key, timestamps] of this.deliveries) {
      const recent = timestamps.filter(
        (timestamp) => timestamp > cutoff && timestamp <= now,
      );
      if (recent.length === 0) {
        this.deliveries.delete(key);
      } else {
        this.deliveries.set(key, recent);
      }
    }

    const timestamps = this.deliveries.get(sender) ?? [];
    if (timestamps.length >= this.limit) {
      return false;
    }
    timestamps.push(now);
    this.deliveries.set(sender, timestamps);
    return true;
  }
}

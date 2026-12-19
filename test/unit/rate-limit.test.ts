import { describe, expect, it } from "vitest";
import {
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  SenderRateLimiter,
} from "../../src/core/rate-limit.js";

const ALICE = "@alice:example.org";
const BOB = "@bob:example.org";

describe("SenderRateLimiter", () => {
  it("enforces the limit independently for each sender", () => {
    let now = 0;
    const limiter = new SenderRateLimiter({
      limit: 1,
      windowMs: 1000,
      now: () => now,
    });

    expect(limiter.tryAcquire(ALICE)).toBe(true);
    expect(limiter.tryAcquire(BOB)).toBe(true);
    expect(limiter.tryAcquire(ALICE)).toBe(false);
    expect(limiter.tryAcquire(BOB)).toBe(false);

    now = 1000;
    expect(limiter.tryAcquire(ALICE)).toBe(true);
    expect(limiter.tryAcquire(BOB)).toBe(true);
  });

  it("uses a sliding window and expires entries at the window boundary", () => {
    let now = 0;
    const limiter = new SenderRateLimiter({
      limit: 1,
      windowMs: 1000,
      now: () => now,
    });

    expect(limiter.tryAcquire(ALICE)).toBe(true);
    now = 999;
    expect(limiter.tryAcquire(ALICE)).toBe(false);
    now = 1000;
    expect(limiter.tryAcquire(ALICE)).toBe(true);
  });

  it("does not record rejected attempts", () => {
    let now = 0;
    const limiter = new SenderRateLimiter({
      limit: 2,
      windowMs: 1000,
      now: () => now,
    });

    expect(limiter.tryAcquire(ALICE)).toBe(true);
    now = 100;
    expect(limiter.tryAcquire(ALICE)).toBe(true);
    now = 200;
    expect(limiter.tryAcquire(ALICE)).toBe(false);

    // The first delivery expires. Only the second is still active; recording
    // the rejected attempt at 200 would incorrectly fill both slots.
    now = 1000;
    expect(limiter.tryAcquire(ALICE)).toBe(true);
  });

  it("uses ten deliveries per 60000 ms by default", () => {
    let now = 0;
    const limiter = new SenderRateLimiter({ now: () => now });

    expect(DEFAULT_RATE_LIMIT_PER_MINUTE).toBe(10);
    for (let index = 0; index < DEFAULT_RATE_LIMIT_PER_MINUTE; index += 1) {
      expect(limiter.tryAcquire(ALICE)).toBe(true);
    }
    expect(limiter.tryAcquire(ALICE)).toBe(false);

    now = 59_999;
    expect(limiter.tryAcquire(ALICE)).toBe(false);
    now = 60_000;
    expect(limiter.tryAcquire(ALICE)).toBe(true);
  });

  it("allows no deliveries with a zero limit", () => {
    const limiter = new SenderRateLimiter({ limit: 0, now: () => 0 });
    expect(limiter.tryAcquire(ALICE)).toBe(false);
  });
});

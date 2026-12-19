import { describe, expect, it } from "vitest";
import { mapWithConcurrency } from "../../src/tools/concurrency.js";

describe("mapWithConcurrency", () => {
  it("bounds parallel work and preserves input order", async () => {
    let active = 0;
    let maximumActive = 0;
    const values = [30, 1, 20, 2, 10];

    const results = await mapWithConcurrency(values, 2, async (value, index) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, value));
      active -= 1;
      return `${index}:${value}`;
    });

    expect(maximumActive).toBe(2);
    expect(results).toEqual(["0:30", "1:1", "2:20", "3:2", "4:10"]);
  });

  it("handles empty input and rejects invalid limits", async () => {
    await expect(mapWithConcurrency([], 4, async () => "unused")).resolves.toEqual([]);
    await expect(mapWithConcurrency([1], 0, async () => "unused"))
      .rejects.toThrow("positive integer");
  });
});

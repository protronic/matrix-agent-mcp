import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_DELIVERED_LENGTH,
  truncateForDelivery,
} from "../../src/core/truncate.js";

describe("truncateForDelivery", () => {
  it("leaves short text and text at the limit unchanged", () => {
    expect(truncateForDelivery("hello", 10)).toEqual({
      text: "hello",
      truncated: false,
    });
    expect(truncateForDelivery("hello", 5)).toEqual({
      text: "hello",
      truncated: false,
    });
  });

  it("cuts long text and appends an English hint with the original length", () => {
    const result = truncateForDelivery("abcdefgh", 5);

    expect(result.truncated).toBe(true);
    expect(result.text.startsWith("abcde\n")).toBe(true);
    expect(result.text).toContain("truncated");
    expect(result.text).toContain("8");
    expect(result.text).toContain("matrix_read");
  });

  it("uses the default limit of 4000 characters", () => {
    const text = "a".repeat(DEFAULT_MAX_DELIVERED_LENGTH + 1);
    const result = truncateForDelivery(text);
    const [prefix] = result.text.split("\n");

    expect(DEFAULT_MAX_DELIVERED_LENGTH).toBe(4000);
    expect(result.truncated).toBe(true);
    expect(prefix).toHaveLength(DEFAULT_MAX_DELIVERED_LENGTH);
    expect(result.text).toContain("4001");
  });

  it("does not split a surrogate pair at the cut", () => {
    const result = truncateForDelivery(`${"a".repeat(4)}😀z`, 5);
    const [prefix] = result.text.split("\n");

    expect(prefix).toBe("aaaa");
    expect(result.truncated).toBe(true);
  });

  it("keeps a surrogate pair that ends exactly at the cut", () => {
    const result = truncateForDelivery(`${"a".repeat(4)}😀z`, 6);
    const [prefix] = result.text.split("\n");

    expect(prefix).toBe(`${"a".repeat(4)}😀`);
  });

  it("handles a zero limit", () => {
    const result = truncateForDelivery("text", 0);
    expect(result.truncated).toBe(true);
    expect(result.text.startsWith("\n")).toBe(true);
    expect(result.text).toContain("matrix_read");
  });
});

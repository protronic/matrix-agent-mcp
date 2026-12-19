import { describe, expect, it } from "vitest";
import { isAllowedSender } from "../../src/core/senders.js";

const ALICE = "@alice:example.org";

describe("isAllowedSender", () => {
  it("accepts an exact full user ID", () => {
    expect(isAllowedSender(ALICE, ["@bob:example.org", ALICE])).toBe(true);
  });

  it("rejects case changes, whitespace, localparts, and non-matching servers", () => {
    for (const sender of [
      "@Alice:example.org",
      "@alice:EXAMPLE.org",
      ` ${ALICE}`,
      `${ALICE} `,
      "alice",
      "@alice:other.example",
    ]) {
      expect(isAllowedSender(sender, [ALICE]), sender).toBe(false);
    }
    expect(isAllowedSender(ALICE, [` ${ALICE}`])).toBe(false);
    expect(isAllowedSender(ALICE, [`${ALICE} `])).toBe(false);
  });

  it("does not interpret wildcards", () => {
    expect(isAllowedSender(ALICE, ["*"])).toBe(false);
    expect(isAllowedSender(ALICE, ["@*:example.org"])).toBe(false);
    expect(isAllowedSender("*", ["*"])).toBe(true);
  });

  it("allows nobody when the list is empty", () => {
    expect(isAllowedSender(ALICE, [])).toBe(false);
    expect(isAllowedSender("", [])).toBe(false);
  });
});

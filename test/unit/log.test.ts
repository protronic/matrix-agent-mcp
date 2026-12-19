import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRegisteredSecrets,
  redact,
  redactValue,
  registerSecret,
  log,
  logSingleLine,
} from "../../src/log.js";

const TOKEN = "syt_SECRET_TOKEN_do_not_leak_123";

describe("log redaction", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
  });

  afterEach(() => {
    clearRegisteredSecrets();
    vi.restoreAllMocks();
  });

  it("leaves text unchanged when no secret is registered", () => {
    expect(redact("ordinary diagnostic")).toBe("ordinary diagnostic");
  });

  it("redacts every occurrence and supports regexp characters", () => {
    const unregister = registerSecret(TOKEN);
    expect(redact(`before ${TOKEN} middle ${TOKEN} after`)).toBe(
      "before [redacted] middle [redacted] after",
    );
    unregister();
    expect(redact(TOKEN)).toBe(TOKEN);

    registerSecret("a+b?[x]");
    expect(redact("a+b?[x] and a+b?[x]")).toBe("[redacted] and [redacted]");
  });

  it("also redacts URL-encoded secrets and explicit additional secrets", () => {
    registerSecret(TOKEN);
    expect(redact(encodeURIComponent(TOKEN))).toBe("[redacted]");
    expect(redact("value", ["value"])).toBe("[redacted]");
  });

  it("redacts nested tool data, including object keys", () => {
    const result = redactValue(
      { [TOKEN]: { nested: [`${TOKEN}-suffix`] } },
      [TOKEN],
    );
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).toContain("[redacted]");
  });

  it("writes diagnostics only to stderr and redacts them", () => {
    registerSecret(TOKEN);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    log(`failed with ${TOKEN}`);

    expect(stderr).toHaveBeenCalledWith("failed with [redacted]\n");
    expect(stdout).not.toHaveBeenCalled();
  });

  it("writes and returns the same redacted text as exactly one line", () => {
    registerSecret(TOKEN);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const line = logSingleLine(`  first line ${TOKEN}\nsecond\tline  `);

    expect(line).toBe("first line [redacted] second line");
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith("first line [redacted] second line\n");
    expect(stdout).not.toHaveBeenCalled();
  });
});

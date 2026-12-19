import { describe, expect, it } from "vitest";
import type { Config } from "../../src/config.js";
import { MatrixError } from "../../src/matrix/client.js";
import { Session, SessionNotReadyError } from "../../src/session.js";
import {
  formatMatrixError,
  formatSessionNotReady,
  formatUnknownToolError,
  toolErrorResult,
} from "../../src/tools/matrix-errors.js";

const TOKEN = "syt_SECRET_TOKEN_unit_test_123";

describe("Matrix tool error text", () => {
  it("explains room permission failures with status and errcode", () => {
    const text = formatMatrixError(
      new MatrixError(
        "Matrix request failed: HTTP 403 M_FORBIDDEN: User is not a member.",
        403,
        "M_FORBIDDEN",
      ),
      { roomId: "!room:test", action: "while reading messages" },
    );
    expect(text).toContain("The account is not a member of room !room:test (or lacks permission)");
    expect(text).toContain("HTTP 403 M_FORBIDDEN");
    expect(text).toContain("User is not a member.");
  });

  it("explains rejected tokens and redacts an echoed token", () => {
    const text = formatMatrixError(
      new MatrixError(
        `Matrix request failed: HTTP 401 M_UNKNOWN_TOKEN: echoed ${TOKEN}`,
        401,
        "M_UNKNOWN_TOKEN",
      ),
      { secrets: [TOKEN] },
    );
    expect(text).toContain("The homeserver rejected the access token");
    expect(text).toContain("HTTP 401 M_UNKNOWN_TOKEN");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(TOKEN);
  });

  it("distinguishes missing events, rate limits, and network failures", () => {
    expect(formatMatrixError(
      new MatrixError("Matrix request failed: HTTP 404 M_NOT_FOUND: Event not found.", 404, "M_NOT_FOUND"),
      { roomId: "!room:test", eventId: "$event" },
    )).toContain("The event was not found");

    const rateLimit = formatMatrixError(
      new MatrixError("Matrix request failed: HTTP 429 M_LIMIT_EXCEEDED: Slow down.", 429, "M_LIMIT_EXCEEDED"),
    );
    expect(rateLimit).toContain("rate limit");
    expect(rateLimit).toContain("HTTP 429 M_LIMIT_EXCEEDED");

    const network = formatMatrixError(
      new MatrixError("Homeserver not reachable: connection refused (ECONNREFUSED)", 0, "NETWORK_ERROR"),
    );
    expect(network).toContain("not reachable");
    expect(network).toContain("HTTP 0 NETWORK_ERROR");
    expect(network).toContain("ECONNREFUSED");
  });

  it("redacts arbitrary failures and normalizes startup 401 text", () => {
    expect(formatUnknownToolError(new Error(`failure ${TOKEN}`), [TOKEN]))
      .not.toContain(TOKEN);
    const startup = formatSessionNotReady(
      `Matrix whoami failed: the homeserver rejected the access token (HTTP 401) ${TOKEN}`,
      [TOKEN],
    );
    expect(startup).toContain("Matrix session is not ready:");
    expect(startup).toContain("HTTP 401 M_UNKNOWN_TOKEN");
    expect(startup).not.toContain(TOKEN);

    const network = formatSessionNotReady(
      "Matrix whoami failed: Homeserver not reachable: connection refused (NETWORK_ERROR)",
    );
    expect(network).toContain("HTTP 0");
    expect(network).toContain("NETWORK_ERROR");
  });

  it("returns a safe isError result for a session that is not ready", () => {
    const config: Config = {
      homeserverUrl: "https://matrix.test",
      accessToken: TOKEN,
      allowedSenders: [],
      sessionPrefix: true,
      syncTimeoutMs: 30_000,
      syncBackoffMinMs: 1_000,
      syncBackoffMaxMs: 60_000,
      rateLimitPerMinute: 10,
      maxDeliveredLength: 4000,
      inboxLimit: 50,
    };
    const session = new Session({
      config,
      startupError: `Matrix whoami failed: the homeserver rejected the access token (HTTP 401) ${TOKEN}`,
    });
    const result = toolErrorResult(
      new SessionNotReadyError("not ready"),
      { session, signal: new AbortController().signal },
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("HTTP 401 M_UNKNOWN_TOKEN");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });
});

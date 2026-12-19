import { describe, expect, it } from "vitest";

import { createMatrixClient, MatrixError } from "../../src/matrix/client.js";

const TOKEN = "unit-test-token";

function clientWithResponse(response: () => Response) {
  return createMatrixClient({
    homeserverUrl: "https://matrix.invalid",
    accessToken: TOKEN,
    fetch: async () => response(),
  });
}

async function getError(promise: Promise<unknown>): Promise<MatrixError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MatrixError);
    return error as MatrixError;
  }
  throw new Error("Expected the request to reject");
}

describe("MatrixClient rate-limit retry metadata", () => {
  it("prefers retry_after_ms from a 429 error body over Retry-After", async () => {
    const client = clientWithResponse(() => new Response(JSON.stringify({
      errcode: "M_LIMIT_EXCEEDED",
      error: "Slow down",
      retry_after_ms: 2500,
    }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "9" },
    }));

    const error = await getError(client.whoami());

    expect(error).toMatchObject({
      status: 429,
      errcode: "M_LIMIT_EXCEEDED",
      retryAfterMs: 2500,
    });
  });

  it("reads Retry-After seconds when the body has no numeric retry_after_ms", async () => {
    const client = clientWithResponse(() => new Response(JSON.stringify({
      errcode: "M_LIMIT_EXCEEDED",
      retry_after_ms: "invalid",
    }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "0.25" },
    }));

    const error = await getError(client.whoami());

    expect(error.retryAfterMs).toBe(250);
  });

  it("leaves retryAfterMs undefined without valid 429 metadata", async () => {
    const rateLimit = await getError(clientWithResponse(() => new Response(JSON.stringify({
      errcode: "M_LIMIT_EXCEEDED",
    }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "not-a-number" },
    })).whoami());
    const serverError = await getError(clientWithResponse(() => new Response(JSON.stringify({
      errcode: "M_UNKNOWN",
      retry_after_ms: 1000,
    }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Retry-After": "2" },
    })).whoami());

    expect(rateLimit.retryAfterMs).toBeUndefined();
    expect(serverError.retryAfterMs).toBeUndefined();
  });
});

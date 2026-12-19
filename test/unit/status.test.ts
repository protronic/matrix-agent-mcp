import { afterEach, describe, expect, it } from "vitest";
import * as z from "zod";
import { loadConfig } from "../../src/config.js";
import { clearRegisteredSecrets } from "../../src/log.js";
import type { MatrixClient } from "../../src/matrix/types.js";
import { Session } from "../../src/session.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import {
  handleMatrixStatus,
  matrixStatusTool,
} from "../../src/tools/status.js";
import type { ToolDefinition, ToolResult } from "../../src/tools/types.js";

const TOKEN = "syt_SECRET_TOKEN_do_not_leak_123";
const client = {
  whoami: async () => ({ user_id: "@mistral:example.org" }),
} as unknown as MatrixClient;

function config(sessionName?: string) {
  return loadConfig({
    MATRIX_HOMESERVER_URL: "https://matrix.example.org/",
    MATRIX_ACCESS_TOKEN: TOKEN,
    ...(sessionName ? { MATRIX_SESSION_NAME: sessionName } : {}),
    MATRIX_ALLOWED_SENDERS: "@alice:example.org",
  });
}

function readySession(sessionName?: string): Session {
  return new Session({
    config: config(sessionName),
    client,
    userId: "@mistral:example.org",
    localpart: "mistral",
  });
}

function context(session: Session) {
  return { session, signal: new AbortController().signal };
}

function textOf(result: ToolResult): string {
  const first = result.content[0];
  if (!first || first.type !== "text") {
    throw new Error("Expected a text tool result");
  }
  return first.text;
}

afterEach(() => {
  clearRegisteredSecrets();
});

describe("matrix_status", () => {
  it("reports a ready session without a session name", async () => {
    const result = await handleMatrixStatus({}, context(readySession()));
    const text = textOf(result);
    expect(result.isError).not.toBe(true);
    expect(text).toContain("Homeserver: https://matrix.example.org");
    expect(text).toContain("User ID: @mistral:example.org");
    expect(text).toContain("Sync state: not started");
    expect(text).toContain("Connected rooms: none");
    expect(text).toContain("Push possible: no");
    expect(result.structuredContent).toMatchObject({
      homeserver: "https://matrix.example.org",
      userId: "@mistral:example.org",
      sessionName: null,
      address: null,
      allowedSenders: ["@alice:example.org"],
      syncState: "not_started",
      connectedRooms: [],
      inboxCount: 0,
      pushPossible: false,
      pushHint: "Set MATRIX_SESSION_NAME to enable message delivery and channel push; without it no messages are delivered and only the tools work.",
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("derives the address and describes conditional channel push", async () => {
    const result = await handleMatrixStatus({}, context(readySession("work")));
    expect(textOf(result)).toContain("Address: @mistral-work");
    expect(textOf(result)).toContain("Push possible: yes");
    expect(result.structuredContent).toMatchObject({
      sessionName: "work",
      address: "@mistral-work",
      inboxCount: 0,
      pushPossible: true,
      pushHint: "Delivered messages are sent as channel push notifications if the client has loaded this server as a channel; the server cannot detect this, so poll matrix_inbox otherwise.",
    });
  });

  it("returns an isError result with the startup reason and known settings", async () => {
    const session = new Session({
      config: config("work"),
      startupError: `whoami failed for ${TOKEN}`,
    });
    const result = await handleMatrixStatus({}, context(session));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Matrix status unavailable:");
    expect(textOf(result)).toContain("whoami failed");
    expect(textOf(result)).toContain("Homeserver: https://matrix.example.org");
    expect(result.structuredContent).toMatchObject({
      homeserver: "https://matrix.example.org",
      sessionName: "work",
      pushPossible: false,
      pushHint: "Matrix startup must succeed before message delivery and channel push.",
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("emits object schemas and validates tool arguments", async () => {
    const session = readySession();
    const registry = createToolRegistry([matrixStatusTool]);
    const listed = registry.list()[0];
    expect(listed?.inputSchema.type).toBe("object");
    expect(listed?.outputSchema?.type).toBe("object");

    const invalid = await registry.call("matrix_status", { unexpected: true }, context(session));
    expect(invalid.isError).toBe(true);
    expect(textOf(invalid)).toContain("Invalid arguments");

    const unknown = await registry.call("does_not_exist", {}, context(session));
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain("Unknown tool");
  });

  it("redacts thrown handler errors using the session token as a safety net", async () => {
    const definition: ToolDefinition<Record<string, never>> = {
      name: "test_failure",
      description: "test fixture",
      inputSchema: z.object({}).strict(),
      handler: () => {
        throw new Error(`failure containing ${TOKEN}`);
      },
    };
    const registry = createToolRegistry([definition]);
    const result = await registry.call("test_failure", {}, context(readySession()));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(textOf(result)).toContain("[redacted]");
  });
});

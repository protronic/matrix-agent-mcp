import {
  spawn,
  type ChildProcessByStdio,
} from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from "node:http";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import {
  startMockHomeserver,
  type MockHomeserver,
} from "../mock-homeserver/index.js";

const DIST_ENTRY = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const USER_ID = "@claude:mock.test";
const OTHER_USER_ID = "@mistral:mock.test";
const TOKEN = "syt_SECRET_TOKEN_do_not_leak_0123456789";
const OTHER_TOKEN = "syt_SECOND_SECRET_TOKEN_do_not_leak_0123456789";
const WRONG_TOKEN = "syt_WRONG_SECRET_TOKEN_do_not_leak_0123456789";
const ALLOWED_SENDERS = "@alice:mock.test, @bob:mock.test";
const WHOAMI_PATH = "/_matrix/client/v3/account/whoami";
const PROCESS_EXIT_TIMEOUT_MS = 3_000;

interface ToolResultView {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

interface RunningClient {
  client: Client;
  transport: StdioClientTransport;
  token: string | undefined;
  outputs: unknown[];
  notifications: unknown[];
  errors: unknown[];
  stderrText: () => string;
  close: () => Promise<void>;
}

interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface DirectProcess {
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  closed: Promise<ExitResult>;
  errors: unknown[];
  stderrText: () => string;
}

interface JsonLineReader {
  next: () => Promise<Record<string, unknown>>;
  finish: () => Promise<Record<string, unknown>[]>;
}

let homeserver: MockHomeserver;
const runningClients = new Set<RunningClient>();
const directProcesses = new Set<DirectProcess>();
const httpServers = new Set<HttpServer>();
const readlineInterfaces = new Set<ReadlineInterface>();

beforeAll(() => {
  if (!existsSync(DIST_ENTRY)) {
    throw new Error(
      `Built server entry point is missing at ${DIST_ENTRY}. Run pnpm run build before the integration tests.`,
    );
  }
});

beforeEach(async () => {
  homeserver = await startMockHomeserver();
  homeserver.addUser(USER_ID, TOKEN);
  homeserver.addUser(OTHER_USER_ID, OTHER_TOKEN);
});

afterEach(async () => {
  const cleanupErrors: unknown[] = [];
  const capture = async (operation: () => Promise<void>): Promise<void> => {
    try {
      await operation();
    } catch (error) {
      cleanupErrors.push(error);
    }
  };

  for (const running of runningClients) {
    await capture(running.close);
  }
  runningClients.clear();

  for (const direct of directProcesses) {
    await capture(async () => {
      if (direct.child.exitCode === null && direct.child.signalCode === null) {
        direct.child.kill("SIGKILL");
      }
      await within(direct.closed, PROCESS_EXIT_TIMEOUT_MS, "child process did not exit during cleanup");
    });
  }
  directProcesses.clear();

  for (const readline of readlineInterfaces) {
    readline.close();
  }
  readlineInterfaces.clear();

  for (const server of httpServers) {
    await capture(async () => {
      if (server.listening) {
        const closed = new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
        server.closeAllConnections();
        await closed;
      }
    });
  }
  httpServers.clear();

  await capture(async () => {
    await homeserver?.close();
  });

  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, "Integration test cleanup failed");
  }
});

describe("built MCP stdio server", () => {
  it("lists all Matrix tools with object input schemas", async () => {
    const running = await startClient(matrixEnv());

    const listed = await listTools(running);
    const status = listed.tools.find((tool) => tool.name === "matrix_status");

    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      "matrix_attach",
      "matrix_detach",
      "matrix_inbox",
      "matrix_read",
      "matrix_rooms",
      "matrix_send",
      "matrix_status",
    ]);
    for (const tool of listed.tools) {
      expect(tool.inputSchema).toMatchObject({ type: "object" });
    }
    expect(status).toBeDefined();
    expect(running.client.getServerVersion()).toMatchObject({
      name: "matrix-agent-mcp",
      version: "0.1.0",
    });
    await assertTokenHygiene(running, TOKEN, { whoami: "present" });
  });

  it("reports the authenticated account, session address, senders, and running sync", async () => {
    const running = await startClient(matrixEnv({ MATRIX_SESSION_NAME: "web1" }));

    const result = await callStatusForState(running, "running");
    const text = textOf(result);

    expect(result.isError).not.toBe(true);
    expect(text).toContain(`User ID: ${USER_ID}`);
    expect(text).toContain("Address: @claude-web1");
    expect(text).toContain(`Homeserver: ${homeserver.baseUrl}`);
    expect(text).toContain("Allowed senders: @alice:mock.test, @bob:mock.test");
    expect(text).toContain("Sync state: running");
    expect(text).toContain("Connected rooms: none");
    expect(text).toContain("Inbox entries waiting: 0");
    expect(text).toContain("Push possible: yes");
    expect(text).toContain("client has loaded this server as a channel");
    expect(result.structuredContent).toMatchObject({
      homeserver: homeserver.baseUrl,
      userId: USER_ID,
      sessionName: "web1",
      address: "@claude-web1",
      allowedSenders: ["@alice:mock.test", "@bob:mock.test"],
      syncState: "running",
      connectedRooms: [],
      inboxCount: 0,
      pushPossible: true,
    });
    await assertTokenHygiene(running, TOKEN, { whoami: "present" });
  });

  it("derives the address from a different authenticated localpart", async () => {
    const running = await startClient(matrixEnv({
      MATRIX_ACCESS_TOKEN: OTHER_TOKEN,
      MATRIX_SESSION_NAME: "ops-2",
    }));

    const result = await callStatus(running);

    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toContain(`User ID: ${OTHER_USER_ID}`);
    expect(textOf(result)).toContain("Address: @mistral-ops-2");
    expect(result.structuredContent).toMatchObject({
      userId: OTHER_USER_ID,
      sessionName: "ops-2",
      address: "@mistral-ops-2",
      pushPossible: true,
    });
    await assertTokenHygiene(running, OTHER_TOKEN, { whoami: "present" });
  });

  it("reports no address and no push when the session name is absent", async () => {
    const running = await startClient(matrixEnv({ MATRIX_SESSION_NAME: undefined }));

    const result = await callStatus(running);

    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toContain("Session name: none");
    expect(textOf(result)).toContain("Address: none");
    expect(textOf(result)).toContain("Push possible: no");
    expect(result.structuredContent).toMatchObject({
      sessionName: null,
      address: null,
      pushPossible: false,
      pushHint: "Set MATRIX_SESSION_NAME to enable message delivery and channel push; without it no messages are delivered and only the tools work.",
    });
    await assertTokenHygiene(running, TOKEN, { whoami: "present" });
  });

  it("keeps serving after a missing MATRIX_ACCESS_TOKEN configuration error", async () => {
    const running = await startClient(matrixEnv({ MATRIX_ACCESS_TOKEN: undefined }));

    await expectStartupFailure(running, ["MATRIX_ACCESS_TOKEN"]);
    expect(homeserver.requests).toHaveLength(0);
    await running.close();
  });

  it("keeps serving after an invalid session name without leaking the configured token", async () => {
    const running = await startClient(matrixEnv({ MATRIX_SESSION_NAME: "Invalid_Name" }));

    await expectStartupFailure(running, ["MATRIX_SESSION_NAME"]);
    await assertTokenHygiene(running, TOKEN, { whoami: "absent" });
  });

  it("keeps serving after the homeserver rejects the token with HTTP 401", async () => {
    const running = await startClient(matrixEnv({
      MATRIX_ACCESS_TOKEN: WRONG_TOKEN,
      MATRIX_SESSION_NAME: "web1",
    }));

    await expectStartupFailure(running, ["rejected the access token", "HTTP 401"]);
    await assertTokenHygiene(running, WRONG_TOKEN, { whoami: "present" });
  });

  it("returns understandable startup errors from all room tools without leaking the token", async () => {
    const running = await startClient(matrixEnv({ MATRIX_ACCESS_TOKEN: WRONG_TOKEN }));
    const calls = [
      ["matrix_rooms", {}],
      ["matrix_read", { room_id: "!room:mock.test" }],
      ["matrix_send", { room_id: "!room:mock.test", text: "hello" }],
    ] as const;

    for (const [name, args] of calls) {
      const result = await callTool(running, name, args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Matrix session is not ready:");
      expect(textOf(result)).toContain("rejected the access token");
      expect(textOf(result)).toContain("HTTP 401 M_UNKNOWN_TOKEN");
      expect(textOf(result)).not.toContain(WRONG_TOKEN);
    }
    await assertTokenHygiene(running, WRONG_TOKEN, { whoami: "present" });
  });

  it("checks token hygiene for success and echoed errors from all room tools", async () => {
    const roomId = homeserver.createRoom({
      roomId: "!token-room:mock.test",
      name: "Token room",
      members: [USER_ID],
    });
    homeserver.postMessage(roomId, USER_ID, "hello");
    const running = await startClient(matrixEnv({ MATRIX_SESSION_NAME: "web1" }));

    const successes = [
      ["matrix_rooms", {}],
      ["matrix_read", { room_id: roomId, limit: 5 }],
      ["matrix_send", { room_id: roomId, text: "success" }],
    ] as const;
    for (const [name, args] of successes) {
      const result = await callTool(running, name, args);
      expect(result.isError).not.toBe(true);
    }

    const failures = [
      {
        name: "matrix_rooms",
        args: {},
        match: ({ path }: { method: string; path: string }) => path.endsWith("/joined_rooms"),
      },
      {
        name: "matrix_read",
        args: { room_id: roomId, limit: 5 },
        match: ({ path }: { method: string; path: string }) => path.endsWith("/messages"),
      },
      {
        name: "matrix_send",
        args: { room_id: roomId, text: "failure" },
        match: ({ method, path }: { method: string; path: string }) =>
          method === "PUT" && path.includes("/send/m.room.message/"),
      },
    ];
    for (const failure of failures) {
      homeserver.failNext(
        { status: 500, errcode: "M_UNKNOWN", error: `echoed ${TOKEN}` },
        { match: failure.match },
      );
      const result = await callTool(running, failure.name, failure.args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("HTTP 500 M_UNKNOWN");
      expect(textOf(result)).toContain("[redacted]");
      expect(textOf(result)).not.toContain(TOKEN);
    }

    await assertTokenHygiene(running, TOKEN, { whoami: "present" });
  });

  it("keeps serving after the homeserver answers whoami with HTTP 500", async () => {
    homeserver.failNext(
      { status: 500, errcode: "M_UNKNOWN", error: "temporary failure" },
      { match: ({ path }) => path === WHOAMI_PATH },
    );
    const running = await startClient(matrixEnv({ MATRIX_SESSION_NAME: "web1" }));

    await expectStartupFailure(running, ["HTTP 500", "temporary failure"]);
    await assertTokenHygiene(running, TOKEN, { whoami: "present" });
  });

  it("keeps serving after the homeserver port is unreachable", async () => {
    const unreachableUrl = homeserver.baseUrl;
    await homeserver.close();
    const running = await startClient(matrixEnv({
      MATRIX_HOMESERVER_URL: unreachableUrl,
      MATRIX_SESSION_NAME: "web1",
    }));

    await expectStartupFailure(running, ["Homeserver not reachable", "NETWORK_ERROR"]);
    await assertTokenHygiene(running, TOKEN, { whoami: "absent" });
  });

  it("writes exactly one safe stderr line for a rejected token and keeps stdout JSON-RPC", async () => {
    await expectDirectStartupFailure(
      matrixEnv({ MATRIX_ACCESS_TOKEN: WRONG_TOKEN }),
      WRONG_TOKEN,
      ["rejected the access token", "HTTP 401"],
    );
  });

  it("writes exactly one safe stderr line for an unreachable homeserver and keeps stdout JSON-RPC", async () => {
    const unreachableUrl = homeserver.baseUrl;
    await homeserver.close();

    await expectDirectStartupFailure(
      matrixEnv({ MATRIX_HOMESERVER_URL: unreachableUrl }),
      TOKEN,
      ["Homeserver not reachable", "NETWORK_ERROR"],
    );
  });

  it("writes exactly one safe stderr line for invalid configuration and keeps stdout JSON-RPC", async () => {
    await expectDirectStartupFailure(
      matrixEnv({ MATRIX_HOMESERVER_URL: "not a valid URL" }),
      TOKEN,
      ["Configuration error:", "MATRIX_HOMESERVER_URL"],
    );
  });

  it("writes only newline-delimited JSON-RPC messages to stdout while a channel notification arrives", async () => {
    const roomId = homeserver.createRoom({
      roomId: "!stdout:mock.test",
      name: "Stdout room",
      members: [USER_ID, "@alice:mock.test"],
    });
    const direct = spawnDirect(matrixEnv({ MATRIX_SESSION_NAME: "web1" }));
    const reader = await initializeDirect(direct);
    let nextId = 2;
    const call = async (
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<Record<string, unknown>> => {
      const id = nextId;
      nextId += 1;
      await writeJson(direct, {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });
      while (true) {
        const message = await within(
          reader.next(),
          5_000,
          `timed out waiting for ${name} response`,
        );
        if (message.id === id) {
          return message;
        }
      }
    };

    const deadline = Date.now() + 4_000;
    let syncRunning = false;
    while (!syncRunning) {
      const response = await call("matrix_status");
      expect(response).toMatchObject({ jsonrpc: "2.0" });
      expect(response).toHaveProperty("result");
      const result = response.result as {
        structuredContent?: { syncState?: string };
      };
      syncRunning = result.structuredContent?.syncState === "running";
      if (!syncRunning) {
        if (Date.now() >= deadline) {
          throw new Error("timed out waiting for the raw stdio client sync to run");
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    const event = homeserver.postMessage(
      roomId,
      "@alice:mock.test",
      "hello @claude-web1 stdout",
    );
    const notification = await within(
      reader.next(),
      5_000,
      "timed out waiting for the raw channel notification",
    );
    expect(notification).toMatchObject({
      jsonrpc: "2.0",
      method: "notifications/claude/channel",
      params: {
        content: "hello @claude-web1 stdout",
        meta: { event_id: event.event_id, room_id: roomId },
      },
    });

    const inbox = await call("matrix_inbox");
    const inboxResult = inbox.result as {
      structuredContent?: { entries?: Array<{ event_id: string }> };
    };
    expect(inboxResult.structuredContent?.entries?.map((entry) => entry.event_id))
      .toContain(event.event_id);

    direct.child.stdin.end();
    expect(await within(direct.closed, PROCESS_EXIT_TIMEOUT_MS, "child did not exit after stdin closed"))
      .toEqual({ code: 0, signal: null });
    const messages = await reader.finish();

    expect(messages.length).toBeGreaterThanOrEqual(4);
    expect(messages.filter((message) =>
      message.method === "notifications/claude/channel"
    )).toHaveLength(1);
    expect(JSON.stringify(messages)).not.toContain(TOKEN);
    expect(direct.stderrText()).not.toContain(TOKEN);
    expect(direct.errors).toEqual([]);
    expect(homeserver.requests.map((request) => request.url).join("\n")).not.toContain(TOKEN);
    expect(whoamiRequests().map((request) => request.headers.authorization)).toEqual([
      `Bearer ${TOKEN}`,
    ]);
  });

  it("exits with code 0 when stdin closes", async () => {
    const direct = spawnDirect(matrixEnv({ MATRIX_SESSION_NAME: "web1" }));
    const reader = await initializeDirect(direct);

    direct.child.stdin.end();

    expect(await within(direct.closed, PROCESS_EXIT_TIMEOUT_MS, "child did not exit after stdin closed"))
      .toEqual({ code: 0, signal: null });
    await reader.finish();
    expect(direct.errors).toEqual([]);
  });

  it("handles SIGTERM through the installed shutdown handler and exits with code 0", async () => {
    const direct = spawnDirect(matrixEnv({ MATRIX_SESSION_NAME: "web1" }));
    const reader = await initializeDirect(direct);

    expect(direct.child.kill("SIGTERM")).toBe(true);

    expect(await within(direct.closed, PROCESS_EXIT_TIMEOUT_MS, "child did not exit after SIGTERM"))
      .toEqual({ code: 0, signal: null });
    await reader.finish();
    expect(direct.errors).toEqual([]);
  });

  it("closes stdin promptly while whoami is still pending", async () => {
    let markRequestPending: (() => void) | undefined;
    const requestPending = new Promise<void>((resolve) => {
      markRequestPending = resolve;
    });
    const hangingServer = createHttpServer(() => {
      // Deliberately never write a response; shutdown must cancel whoami.
      markRequestPending?.();
    });
    httpServers.add(hangingServer);
    hangingServer.listen(0, "127.0.0.1");
    await once(hangingServer, "listening");
    const address = hangingServer.address();
    if (address === null || typeof address === "string") {
      throw new Error("Hanging test server did not bind to a TCP port");
    }

    const direct = spawnDirect(matrixEnv({
      MATRIX_HOMESERVER_URL: `http://127.0.0.1:${address.port}`,
      MATRIX_SESSION_NAME: "web1",
    }));
    const reader = await initializeDirect(direct);
    await within(requestPending, PROCESS_EXIT_TIMEOUT_MS, "whoami request did not reach the hanging server");

    direct.child.stdin.end();

    expect(await within(direct.closed, PROCESS_EXIT_TIMEOUT_MS, "child did not exit while whoami was pending"))
      .toEqual({ code: 0, signal: null });
    await reader.finish();
    expect(direct.errors).toEqual([]);
    expect(direct.stderrText()).toBe("");
  });
});

function matrixEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    MATRIX_HOMESERVER_URL: homeserver.baseUrl,
    MATRIX_ACCESS_TOKEN: TOKEN,
    MATRIX_ALLOWED_SENDERS: ALLOWED_SENDERS,
    ...overrides,
  };
}

function definedEnv(
  values: Record<string, string | undefined>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

async function startClient(
  env: Record<string, string | undefined>,
): Promise<RunningClient> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_ENTRY],
    env: definedEnv(env),
    stderr: "pipe",
  });
  const client = new Client(
    { name: "matrix-agent-integration-test", version: "1.0.0" },
    { capabilities: {} },
  );
  const notifications: unknown[] = [];
  client.fallbackNotificationHandler = async (notification) => {
    notifications.push(notification);
  };
  let stderr = "";
  let stderrDone: Promise<void> = Promise.resolve();
  const stderrStream = transport.stderr;
  if (stderrStream) {
    stderrDone = new Promise<void>((resolve) => {
      stderrStream.once("end", resolve);
      stderrStream.once("close", resolve);
    });
    stderrStream.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
  }

  const running: RunningClient = {
    client,
    transport,
    token: env.MATRIX_ACCESS_TOKEN,
    outputs: [],
    notifications,
    errors: [],
    stderrText: () => stderr,
    close: () => Promise.resolve(),
  };
  let closePromise: Promise<void> | undefined;
  running.close = () => {
    closePromise ??= (async () => {
      try {
        await client.close();
      } finally {
        try {
          await transport.close();
        } finally {
          await within(stderrDone, PROCESS_EXIT_TIMEOUT_MS, "child stderr did not close");
        }
      }
    })();
    return closePromise;
  };
  client.onerror = (error) => {
    running.errors.push(error);
  };
  runningClients.add(running);

  try {
    await client.connect(transport);
  } catch (error) {
    running.errors.push(error);
    assertErrorTokenAbsent(error, running.token);
    throw error;
  }
  return running;
}

async function observe<T>(running: RunningClient, operation: Promise<T>): Promise<T> {
  try {
    const value = await operation;
    running.outputs.push(value);
    return value;
  } catch (error) {
    running.errors.push(error);
    assertErrorTokenAbsent(error, running.token);
    throw error;
  }
}

async function listTools(running: RunningClient) {
  return await observe(running, running.client.listTools());
}

async function callTool(
  running: RunningClient,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResultView> {
  const result = await observe(
    running,
    running.client.callTool({ name, arguments: args }),
  );
  expect(result).toHaveProperty("content");
  return result as ToolResultView;
}

async function callStatus(running: RunningClient): Promise<ToolResultView> {
  return await callTool(running, "matrix_status", {});
}

async function callStatusForState(
  running: RunningClient,
  state: string,
): Promise<ToolResultView> {
  const deadline = Date.now() + PROCESS_EXIT_TIMEOUT_MS;
  let result = await callStatus(running);
  while (result.structuredContent?.syncState !== state && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    result = await callStatus(running);
  }
  expect(result.structuredContent?.syncState).toBe(state);
  return result;
}

function textOf(result: ToolResultView): string {
  const first = result.content[0];
  expect(first?.type).toBe("text");
  expect(first?.text).toEqual(expect.any(String));
  return first?.text ?? "";
}

async function expectStartupFailure(
  running: RunningClient,
  reasons: string[],
): Promise<void> {
  const listed = await listTools(running);
  expect(listed.tools.some((tool) => tool.name === "matrix_status")).toBe(true);

  const result = await callStatus(running);
  const text = textOf(result);
  expect(result.isError).toBe(true);
  expect(text).toContain("Matrix status unavailable:");
  expect(text).toContain("Matrix startup must succeed before message delivery and channel push.");
  expect(result.structuredContent?.pushPossible).toBe(false);
  for (const reason of reasons) {
    expect(text).toContain(reason);
    expect(String(result.structuredContent?.error)).toContain(reason);
  }
  expect(running.transport.pid).not.toBeNull();
}

async function expectDirectStartupFailure(
  env: Record<string, string | undefined>,
  token: string,
  reasons: string[],
): Promise<void> {
  const direct = spawnDirect(env);
  const reader = await initializeDirect(direct);
  await writeJson(direct, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "matrix_status", arguments: {} },
  });
  const response = await within(
    reader.next(),
    5_000,
    "timed out waiting for matrix_status after startup failure",
  );
  expect(response).toMatchObject({ jsonrpc: "2.0", id: 2 });
  const result = response.result as ToolResultView;
  const startupError = result.structuredContent?.error;
  if (typeof startupError !== "string" || startupError.trim().length === 0) {
    throw new Error("matrix_status did not return a non-empty startup error");
  }
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain(startupError);
  for (const reason of reasons) {
    expect(startupError).toContain(reason);
  }

  direct.child.stdin.end();
  expect(await within(direct.closed, PROCESS_EXIT_TIMEOUT_MS, "child did not exit after stdin closed"))
    .toEqual({ code: 0, signal: null });
  const messages = await reader.finish();

  // Evaluate stderr only after process shutdown so late diagnostics are included.
  expect(direct.stderrText().split("\n")).toEqual([startupError, ""]);
  expect(direct.stderrText()).not.toContain(token);
  expect(direct.stderrText()).not.toContain(encodeURIComponent(token));
  expect(messages.length).toBeGreaterThanOrEqual(2);
  for (const message of messages) {
    expect(message).toMatchObject({ jsonrpc: "2.0" });
  }
  expect(JSON.stringify(messages)).not.toContain(token);
  expect(JSON.stringify(messages)).not.toContain(encodeURIComponent(token));
  expect(direct.errors).toEqual([]);
}

async function assertTokenHygiene(
  running: RunningClient,
  token: string,
  options: { whoami: "present" | "absent" },
): Promise<void> {
  expect(running.transport.pid).not.toBeNull();
  await running.close();

  const encodedToken = encodeURIComponent(token);
  const renderings = [
    running.stderrText(),
    ...running.outputs.map((output) => renderJson(output)),
    ...running.notifications.map((notification) => renderJson(notification)),
    renderJson(running.client.getServerVersion()),
    renderJson(running.client.getServerCapabilities()),
    renderJson(running.client.getInstructions()),
    ...running.errors.map((error) => renderError(error)),
  ];
  for (const rendering of renderings) {
    expect(rendering).not.toContain(token);
    expect(rendering).not.toContain(encodedToken);
  }

  const requests = whoamiRequests();
  for (const request of homeserver.requests) {
    expect(request.url).not.toContain(token);
    expect(request.url).not.toContain(encodedToken);
  }
  if (options.whoami === "present") {
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${token}`);
  } else {
    expect(requests).toHaveLength(0);
  }
}

function whoamiRequests() {
  return homeserver.requests.filter((request) => request.path === WHOAMI_PATH);
}

function renderJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function renderError(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
    : String(error);
}

function assertErrorTokenAbsent(error: unknown, token: string | undefined): void {
  if (!token) {
    return;
  }
  const rendering = renderError(error);
  expect(rendering).not.toContain(token);
  expect(rendering).not.toContain(encodeURIComponent(token));
}

function spawnDirect(env: Record<string, string | undefined>): DirectProcess {
  const child = spawn(process.execPath, [DIST_ENTRY], {
    env: { ...getDefaultEnvironment(), ...definedEnv(env) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  const errors: unknown[] = [];
  child.stderr.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  child.on("error", (error) => errors.push(error));
  child.stdin.on("error", (error) => errors.push(error));
  child.stdout.on("error", (error) => errors.push(error));
  child.stderr.on("error", (error) => errors.push(error));
  const closed = new Promise<ExitResult>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const direct: DirectProcess = {
    child,
    closed,
    errors,
    stderrText: () => stderr,
  };
  directProcesses.add(direct);
  return direct;
}

async function writeJson(
  direct: DirectProcess,
  message: Record<string, unknown>,
): Promise<void> {
  if (!direct.child.stdin.write(`${JSON.stringify(message)}\n`)) {
    await once(direct.child.stdin, "drain");
  }
}

async function initializeDirect(direct: DirectProcess): Promise<JsonLineReader> {
  const reader = createJsonLineReader(direct);
  await writeJson(direct, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "raw-stdio-integration-test", version: "1.0.0" },
    },
  });
  const response = await within(reader.next(), 5_000, "timed out waiting for initialize response");
  expect(response).toMatchObject({
    jsonrpc: "2.0",
    id: 1,
    result: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      serverInfo: { name: "matrix-agent-mcp", version: "0.1.0" },
    },
  });
  await writeJson(direct, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  return reader;
}

function createJsonLineReader(direct: DirectProcess): JsonLineReader {
  const readline = createInterface({
    input: direct.child.stdout,
    crlfDelay: Infinity,
  });
  readlineInterfaces.add(readline);
  const lineEvents = new EventEmitter();
  const lines: string[] = [];
  const messages: Record<string, unknown>[] = [];
  let cursor = 0;
  const closed = once(readline, "close").then(() => undefined);
  readline.on("line", (line) => {
    // Keep empty lines too: every raw stdout line must be valid JSON-RPC.
    lines.push(line);
    lineEvents.emit("line");
  });

  const parse = (line: string): Record<string, unknown> => {
    const message = JSON.parse(line) as Record<string, unknown>;
    expect(message).toMatchObject({ jsonrpc: "2.0" });
    messages.push(message);
    return message;
  };
  const nextLine = async (): Promise<string> => {
    while (cursor >= lines.length) {
      await Promise.race([
        once(lineEvents, "line"),
        closed.then(() => {
          throw new Error("stdout closed before another JSON-RPC line arrived");
        }),
      ]);
    }
    const line = lines[cursor];
    cursor += 1;
    if (line === undefined) {
      throw new Error("Missing buffered stdout line");
    }
    return line;
  };

  return {
    next: async () => parse(await nextLine()),
    finish: async () => {
      await closed;
      while (cursor < lines.length) {
        const line = lines[cursor];
        cursor += 1;
        if (line !== undefined) {
          parse(line);
        }
      }
      return messages;
    },
  };
}

async function within<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

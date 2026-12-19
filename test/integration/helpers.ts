import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect } from "vitest";

import type { MockHomeserver } from "../mock-homeserver/index.js";

export const DIST_ENTRY = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
export const EXIT_TIMEOUT_MS = 3_000;
export const POLL_TIMEOUT_MS = 4_000;

export const TEST_BOT = "@claude:mock.test";
export const TEST_MISTRAL = "@mistral:mock.test";
export const TEST_ALICE = "@alice:mock.test";
export const TEST_MALLORY = "@mallory:mock.test";
export const TEST_TOKEN = "syt_INTEGRATION_SECRET_TOKEN_do_not_leak_0123456789";
export const TEST_MISTRAL_TOKEN = "syt_INTEGRATION_MISTRAL_SECRET_do_not_leak_0123456789";
export const TEST_ALICE_TOKEN = "syt_INTEGRATION_ALICE_TOKEN_0123456789";
export const TEST_MALLORY_TOKEN = "syt_INTEGRATION_MALLORY_TOKEN_0123456789";

export interface ToolResultView {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

export interface ReceivedNotification {
  method: string;
  params?: {
    content?: unknown;
    meta?: Record<string, unknown>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface RunningClient {
  client: Client;
  transport: StdioClientTransport;
  token: string | undefined;
  notifications: ReceivedNotification[];
  stderrText: () => string;
  outputs: string[];
  errors: unknown[];
  close: () => Promise<void>;
}

export interface InboxEntryView {
  event_id: string;
  room_id: string;
  room_name: string;
  sender: string;
  sender_name: string;
  thread_id?: string;
  time: string;
  text: string;
}

export interface InboxData {
  entries: InboxEntryView[];
  dropped: number;
  syncState: string;
  warning: string;
  syncWarning?: string;
}

export interface StatusData {
  syncState: string;
  syncStateDetail?: string;
  connectedRooms: Array<{ roomId: string; name?: string }>;
  inboxCount: number;
  pushPossible: boolean;
  [key: string]: unknown;
}

export interface RoomsData {
  rooms: Array<{
    roomId: string;
    name: string;
    connected: boolean;
    [key: string]: unknown;
  }>;
  warning: string;
}

export interface SendData {
  event_id: string;
  room_id: string;
  thread_id?: string;
  reply_to?: string;
}

const runningClients = new Set<RunningClient>();

export function assertBuiltServer(): void {
  if (!existsSync(DIST_ENTRY)) {
    throw new Error(`Built server entry point is missing at ${DIST_ENTRY}. Run pnpm run build first.`);
  }
}

export function definedEnv(
  values: Record<string, string | undefined>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

export async function startClient(
  homeserver: MockHomeserver,
  overrides: Record<string, string | undefined> = {},
): Promise<RunningClient> {
  const env = definedEnv({
    MATRIX_HOMESERVER_URL: homeserver.baseUrl,
    MATRIX_ACCESS_TOKEN: TEST_TOKEN,
    MATRIX_ALLOWED_SENDERS: TEST_ALICE,
    MATRIX_SESSION_NAME: "web1",
    MATRIX_SYNC_TIMEOUT_MS: "150",
    MATRIX_SYNC_BACKOFF_MIN_MS: "20",
    MATRIX_SYNC_BACKOFF_MAX_MS: "50",
    ...overrides,
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_ENTRY],
    env,
    stderr: "pipe",
  });
  const client = new Client(
    { name: "matrix-channel-integration-test", version: "1.0.0" },
    { capabilities: {} },
  );
  const notifications: ReceivedNotification[] = [];
  client.fallbackNotificationHandler = async (notification) => {
    notifications.push(notification as unknown as ReceivedNotification);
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
    notifications,
    stderrText: () => stderr,
    outputs: [],
    errors: [],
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
          await within(stderrDone, EXIT_TIMEOUT_MS, "child stderr did not close");
        }
      }
    })();
    return closePromise;
  };
  client.onerror = (error) => running.errors.push(error);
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

export async function closeAllClients(): Promise<void> {
  const errors: unknown[] = [];
  for (const running of runningClients) {
    try {
      await running.close();
    } catch (error) {
      errors.push(error);
    }
  }
  runningClients.clear();
  if (errors.length > 0) {
    throw new AggregateError(errors, "Integration client cleanup failed");
  }
}

export async function listTools(running: RunningClient) {
  try {
    const result = await running.client.listTools();
    running.outputs.push(JSON.stringify(result));
    return result;
  } catch (error) {
    running.errors.push(error);
    assertErrorTokenAbsent(error, running.token);
    throw error;
  }
}

export async function callTool(
  running: RunningClient,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResultView> {
  try {
    const result = await running.client.callTool({ name, arguments: args });
    expect(result).toHaveProperty("content");
    const view = result as ToolResultView;
    running.outputs.push(JSON.stringify(view));
    return view;
  } catch (error) {
    running.errors.push(error);
    assertErrorTokenAbsent(error, running.token);
    throw error;
  }
}

export function textOf(result: ToolResultView): string {
  const first = result.content[0];
  expect(first?.type).toBe("text");
  expect(first?.text).toEqual(expect.any(String));
  return first?.text ?? "";
}

export function dataOf<T>(result: ToolResultView): T {
  expect(result.structuredContent).toBeTypeOf("object");
  return result.structuredContent as T;
}

export async function within<T>(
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

function shortDelay(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

export async function poll<T>(
  operation: () => Promise<T>,
  predicate: (value: T) => boolean,
  message: string,
  timeoutMs = POLL_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await operation();
    if (predicate(value)) {
      return value;
    }
    await shortDelay();
  }
  throw new Error(`Timed out: ${message}`);
}

export async function waitForStatus(
  running: RunningClient,
  predicate: (data: StatusData) => boolean,
): Promise<{ result: ToolResultView; data: StatusData }> {
  return poll(
    async () => {
      const result = await callTool(running, "matrix_status");
      return { result, data: dataOf<StatusData>(result) };
    },
    ({ data }) => predicate(data),
    "matrix_status condition",
  );
}

export async function waitRunning(running: RunningClient): Promise<void> {
  await waitForStatus(running, (data) => data.syncState === "running");
}

export async function waitInboxCount(
  running: RunningClient,
  count: number,
): Promise<StatusData> {
  return (await waitForStatus(running, (data) => data.inboxCount >= count)).data;
}

export async function collectUntil(
  running: RunningClient,
  predicate: (entries: InboxEntryView[]) => boolean,
): Promise<{ entries: InboxEntryView[]; dropped: number }> {
  const entries: InboxEntryView[] = [];
  let dropped = 0;
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await callTool(running, "matrix_inbox");
    expect(result.isError).not.toBe(true);
    const data = dataOf<InboxData>(result);
    entries.push(...data.entries);
    dropped += data.dropped;
    if (predicate(entries)) {
      return { entries, dropped };
    }
    await shortDelay();
  }
  throw new Error(`Timed out waiting for inbox entries; accumulated ${entries.length}`);
}

export async function waitForRoom(
  running: RunningClient,
  roomId: string,
  present = true,
): Promise<RoomsData> {
  return poll(
    async () => dataOf<RoomsData>(await callTool(running, "matrix_rooms")),
    (data) => data.rooms.some((room) => room.roomId === roomId) === present,
    `room ${roomId} membership presence=${present}`,
  );
}

export async function waitForStderr(
  running: RunningClient,
  predicate: (text: string) => boolean,
): Promise<string> {
  return poll(
    async () => running.stderrText(),
    predicate,
    "child stderr condition",
  );
}

export function channelNotifications(running: RunningClient): ReceivedNotification[] {
  return running.notifications.filter(
    (notification) => notification.method === "notifications/claude/channel",
  );
}

export async function waitForChannelNotification(
  running: RunningClient,
  predicate: (notification: ReceivedNotification) => boolean,
): Promise<ReceivedNotification> {
  const notifications = await poll(
    async () => channelNotifications(running),
    (candidates) => candidates.some(predicate),
    `channel notification; received ${JSON.stringify(running.notifications)}`,
  );
  const notification = notifications.find(predicate);
  if (!notification) {
    throw new Error("Matched channel notification disappeared");
  }
  return notification;
}

export async function waitForEventNotification(
  running: RunningClient,
  eventId: string,
): Promise<ReceivedNotification> {
  return waitForChannelNotification(
    running,
    (notification) => notification.params?.meta?.event_id === eventId,
  );
}

export interface ChannelMeta {
  room_id: string;
  room_name: string;
  sender: string;
  sender_name: string;
  event_id: string;
  thread_id?: string;
  [key: string]: string | undefined;
}

export function channelContent(notification: ReceivedNotification): string {
  expect(notification.method).toBe("notifications/claude/channel");
  expect(notification.params?.content).toEqual(expect.any(String));
  return notification.params?.content as string;
}

export function channelMeta(notification: ReceivedNotification): ChannelMeta {
  expect(notification.method).toBe("notifications/claude/channel");
  expect(notification.params?.meta).toBeTypeOf("object");
  const meta = notification.params?.meta ?? {};
  for (const [key, value] of Object.entries(meta)) {
    expect(value, `meta.${key} must be a string`).toEqual(expect.any(String));
  }
  expect(meta).toMatchObject({
    room_id: expect.any(String),
    room_name: expect.any(String),
    sender: expect.any(String),
    sender_name: expect.any(String),
    event_id: expect.any(String),
  });
  return meta as ChannelMeta;
}

export function expectChannelNotification(
  notification: ReceivedNotification,
  expected: { content: string; meta: Record<string, string> },
): void {
  expect(channelContent(notification)).toBe(expected.content);
  const meta = channelMeta(notification);
  expect(meta).toEqual(expected.meta);
  for (const key of ["room_name", "sender_name"]) {
    expect(meta[key], `meta.${key} must not contain controls`).not.toMatch(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u,
    );
  }
}

export function isSyncRequest({ path }: { method: string; path: string }): boolean {
  return path.endsWith("/sync");
}

export function syncRequestCount(homeserver: MockHomeserver): number {
  return homeserver.requests.filter((request) => isSyncRequest(request)).length;
}

export async function waitForPendingSync(
  homeserver: MockHomeserver,
  count = 1,
): Promise<void> {
  await poll(
    async () => homeserver.pendingSyncCount(),
    (pending) => pending === count,
    `pending sync count ${count}`,
  );
}

export async function waitForNextSync(
  homeserver: MockHomeserver,
  previousCount: number,
): Promise<void> {
  await poll(
    async () => syncRequestCount(homeserver),
    (count) => count > previousCount,
    "the next sync request after the previous response was processed",
  );
}

export async function assertTokenHygiene(
  running: RunningClient,
  homeserver: MockHomeserver,
  token: string,
): Promise<void> {
  expect(running.transport.pid).not.toBeNull();
  await running.close();

  const encodedToken = encodeURIComponent(token);
  const renderings = [
    running.stderrText(),
    ...running.outputs,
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
  for (const request of homeserver.requests) {
    expect(request.url).not.toContain(token);
    expect(request.url).not.toContain(encodedToken);
  }
}

export function renderJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function renderError(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
    : String(error);
}

export function assertErrorTokenAbsent(error: unknown, token: string | undefined): void {
  if (!token) {
    return;
  }
  const rendering = renderError(error);
  expect(rendering).not.toContain(token);
  expect(rendering).not.toContain(encodeURIComponent(token));
}

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { SESSION_FIELD } from "../../src/core/message-content.js";
import type { MatrixEvent } from "../../src/matrix/types.js";
import {
  startMockHomeserver,
  type MockHomeserver,
} from "../mock-homeserver/index.js";

const DIST_ENTRY = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const BOT = "@claude:mock.test";
const MISTRAL = "@mistral:mock.test";
const ALICE = "@alice:mock.test";
const MALLORY = "@mallory:mock.test";
const TOKEN = "syt_DELIVERY_SECRET_TOKEN_do_not_leak_0123456789";
const MISTRAL_TOKEN = "syt_MISTRAL_DELIVERY_SECRET_do_not_leak_0123456789";
const ALICE_TOKEN = "syt_ALICE_DELIVERY_TOKEN_0123456789";
const MALLORY_TOKEN = "syt_MALLORY_DELIVERY_TOKEN_0123456789";
const EXIT_TIMEOUT_MS = 3_000;
const POLL_TIMEOUT_MS = 4_000;

interface ToolResultView {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

interface RunningClient {
  client: Client;
  transport: StdioClientTransport;
  stderrText: () => string;
  outputs: string[];
  errors: unknown[];
  close: () => Promise<void>;
}

interface InboxEntryView {
  event_id: string;
  room_id: string;
  room_name: string;
  sender: string;
  sender_name: string;
  thread_id?: string;
  time: string;
  text: string;
}

interface InboxData {
  entries: InboxEntryView[];
  dropped: number;
  syncState: string;
  warning: string;
  syncWarning?: string;
}

interface StatusData {
  syncState: string;
  syncStateDetail?: string;
  connectedRooms: Array<{ roomId: string; name?: string }>;
  inboxCount: number;
  pushPossible: boolean;
  [key: string]: unknown;
}

interface RoomsData {
  rooms: Array<{
    roomId: string;
    name: string;
    connected: boolean;
    [key: string]: unknown;
  }>;
  warning: string;
}

interface SendData {
  event_id: string;
  room_id: string;
  thread_id?: string;
  reply_to?: string;
}

let homeserver: MockHomeserver;
const runningClients = new Set<RunningClient>();

beforeAll(() => {
  if (!existsSync(DIST_ENTRY)) {
    throw new Error(`Built server entry point is missing at ${DIST_ENTRY}. Run pnpm run build first.`);
  }
});

beforeEach(async () => {
  homeserver = await startMockHomeserver();
  homeserver.addUser(BOT, TOKEN, "Delivery Bot");
  homeserver.addUser(MISTRAL, MISTRAL_TOKEN, "Mistral Bot");
  homeserver.addUser(ALICE, ALICE_TOKEN, "Alice Example");
  homeserver.addUser(MALLORY, MALLORY_TOKEN, "Mallory");
});

afterEach(async () => {
  const errors: unknown[] = [];
  for (const running of runningClients) {
    try {
      await running.close();
    } catch (error) {
      errors.push(error);
    }
  }
  runningClients.clear();
  try {
    await homeserver?.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Delivery integration test cleanup failed");
  }
});

function definedEnv(values: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

async function startClient(
  overrides: Record<string, string | undefined> = {},
): Promise<RunningClient> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_ENTRY],
    env: definedEnv({
      MATRIX_HOMESERVER_URL: homeserver.baseUrl,
      MATRIX_ACCESS_TOKEN: TOKEN,
      MATRIX_ALLOWED_SENDERS: ALICE,
      MATRIX_SESSION_NAME: "web1",
      MATRIX_SYNC_TIMEOUT_MS: "150",
      MATRIX_SYNC_BACKOFF_MIN_MS: "20",
      MATRIX_SYNC_BACKOFF_MAX_MS: "50",
      ...overrides,
    }),
    stderr: "pipe",
  });
  const client = new Client(
    { name: "matrix-delivery-integration-test", version: "1.0.0" },
    { capabilities: {} },
  );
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
    throw error;
  }
  return running;
}

async function callTool(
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
    throw error;
  }
}

function textOf(result: ToolResultView): string {
  const first = result.content[0];
  expect(first?.type).toBe("text");
  expect(first?.text).toEqual(expect.any(String));
  return first?.text ?? "";
}

function dataOf<T>(result: ToolResultView): T {
  expect(result.structuredContent).toBeTypeOf("object");
  return result.structuredContent as T;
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

function shortDelay(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

async function poll<T>(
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

async function waitForStatus(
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

async function waitRunning(running: RunningClient): Promise<void> {
  await waitForStatus(running, (data) => data.syncState === "running");
}

async function waitInboxCount(running: RunningClient, count: number): Promise<StatusData> {
  return (await waitForStatus(running, (data) => data.inboxCount >= count)).data;
}

async function collectUntil(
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

async function waitForRoom(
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

async function waitForStderr(
  running: RunningClient,
  predicate: (text: string) => boolean,
): Promise<string> {
  return poll(
    async () => running.stderrText(),
    predicate,
    "child stderr condition",
  );
}

function room(members = [BOT, ALICE], roomId?: string): string {
  return homeserver.createRoom({
    ...(roomId === undefined ? {} : { roomId }),
    name: "Delivery room",
    members,
  });
}

function addressed(roomId: string, body: string, sender = ALICE): MatrixEvent {
  return homeserver.postMessage(roomId, sender, body);
}

function isSyncRequest({ path }: { method: string; path: string }): boolean {
  return path.endsWith("/sync");
}

function syncRequestCount(): number {
  return homeserver.requests.filter((request) => isSyncRequest(request)).length;
}

describe("Matrix delivery over stdio", () => {
  it("delivers an addressed message exactly once and drains the inbox", async () => {
    const roomId = room();
    const running = await startClient();
    await waitRunning(running);
    const first = addressed(roomId, "hello @claude-web1 first");

    const received = await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === first.event_id)
    );
    expect(received.entries).toHaveLength(1);
    expect(received.entries[0]).toMatchObject({
      event_id: first.event_id,
      room_id: roomId,
      room_name: "Delivery room",
      sender: ALICE,
      sender_name: "Alice Example",
      time: new Date(first.origin_server_ts).toISOString(),
      text: "hello @claude-web1 first",
    });
    expect(textOf(await callTool(running, "matrix_inbox"))).toContain("No new messages");

    const sentinel = addressed(roomId, "hello @claude-web1 sentinel");
    const later = await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === sentinel.event_id)
    );
    expect(later.entries.map((entry) => entry.event_id)).toEqual([sentinel.event_id]);
  });

  it("filters old, foreign, unattached, own, notice, edit, and other-session messages", async () => {
    const roomId = room();
    addressed(roomId, "hello @claude-web1 before start");
    const running = await startClient();
    await waitRunning(running);

    addressed(roomId, "hello @claude-web1 foreign", MALLORY);
    addressed(roomId, "hello @claude-other other session");
    addressed(roomId, "plain @claude without attachment");
    homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "structured mention without attachment",
      "m.mentions": { user_ids: [BOT] },
    });
    homeserver.postMessage(roomId, BOT, {
      msgtype: "m.text",
      body: "own @claude-web1 message",
      [SESSION_FIELD]: "web1",
    });
    homeserver.postMessage(roomId, BOT, {
      msgtype: "m.text",
      body: "own @claude-web1 message for another session",
      [SESSION_FIELD]: "other",
    });
    homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.notice",
      body: "notice @claude-web1",
    });
    homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "edit @claude-web1",
      "m.relates_to": { rel_type: "m.replace", event_id: "$old" },
    });
    const sentinel = addressed(roomId, "hello @claude-web1 sentinel");

    const received = await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === sentinel.event_id)
    );
    expect(received.entries.map((entry) => entry.event_id)).toEqual([sentinel.event_id]);
  });

  it("attaches both mention forms, detaches, and reports rooms and inbox count", async () => {
    const roomId = room();
    const privateRoom = room([ALICE], "!private:mock.test");
    const running = await startClient();
    await waitRunning(running);

    const notMember = await callTool(running, "matrix_attach", { room_id: privateRoom });
    expect(notMember.isError).toBe(true);
    expect(textOf(notMember)).toContain("is not a member");

    const noSession = await startClient({ MATRIX_SESSION_NAME: undefined });
    await waitRunning(noSession);
    const noName = await callTool(noSession, "matrix_attach", { room_id: roomId });
    expect(noName.isError).toBe(true);
    expect(textOf(noName)).toContain("MATRIX_SESSION_NAME");
    await noSession.close();

    const attached = await callTool(running, "matrix_attach", { room_id: roomId });
    expect(attached.isError).not.toBe(true);
    expect(dataOf<Record<string, unknown>>(attached)).toMatchObject({
      room_id: roomId,
      attached: true,
      already_attached: false,
    });
    const again = await callTool(running, "matrix_attach", { room_id: roomId });
    expect(dataOf<Record<string, unknown>>(again)).toMatchObject({ already_attached: true });

    homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "structured mention",
      "m.mentions": { user_ids: [BOT] },
    });
    addressed(roomId, "plain @claude mention");
    const status = await waitInboxCount(running, 2);
    expect(status.connectedRooms).toContainEqual({
      roomId,
      name: "Delivery room",
    });
    expect(status.inboxCount).toBe(2);
    const rooms = dataOf<RoomsData>(await callTool(running, "matrix_rooms"));
    expect(rooms.rooms.find((candidate) => candidate.roomId === roomId)?.connected).toBe(true);

    const mentions = await collectUntil(running, (entries) => entries.length >= 2);
    expect(mentions.entries.map((entry) => entry.text)).toEqual([
      "structured mention",
      "plain @claude mention",
    ]);

    const detached = await callTool(running, "matrix_detach", { room_id: roomId });
    expect(detached.isError).not.toBe(true);
    const detachedAgain = await callTool(running, "matrix_detach", { room_id: roomId });
    expect(detachedAgain.isError).not.toBe(true);
    expect(dataOf<Record<string, unknown>>(detachedAgain)).toMatchObject({
      was_attached: false,
    });

    addressed(roomId, "plain @claude after detach");
    const sentinel = addressed(roomId, "hello @claude-web1 sentinel");
    const afterDetach = await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === sentinel.event_id)
    );
    expect(afterDetach.entries.map((entry) => entry.event_id)).toEqual([sentinel.event_id]);
    const roomsAfter = dataOf<RoomsData>(await callTool(running, "matrix_rooms"));
    expect(roomsAfter.rooms.find((candidate) => candidate.roomId === roomId)?.connected).toBe(false);
  });

  it("delivers a real reply to matrix_send but not a thread fallback", async () => {
    const roomId = room();
    const running = await startClient();
    await waitRunning(running);
    const sent = await callTool(running, "matrix_send", {
      room_id: roomId,
      text: "question",
    });
    const sentData = dataOf<SendData>(sent);

    const reply = homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "answer",
      "m.relates_to": { "m.in_reply_to": { event_id: sentData.event_id } },
    });
    const received = await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === reply.event_id)
    );
    expect(received.entries.map((entry) => entry.event_id)).toEqual([reply.event_id]);

    homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "fallback answer",
      "m.relates_to": {
        rel_type: "m.thread",
        event_id: sentData.event_id,
        "m.in_reply_to": { event_id: sentData.event_id },
        is_falling_back: true,
      },
    });
    const sentinel = addressed(roomId, "hello @claude-web1 sentinel");
    const afterFallback = await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === sentinel.event_id)
    );
    expect(afterFallback.entries.map((entry) => entry.event_id)).toEqual([sentinel.event_id]);
  });

  it("uses getEvent for replies after a restart and rejects another session field", async () => {
    const roomId = room();
    const first = await startClient();
    await waitRunning(first);
    const sent = await callTool(first, "matrix_send", {
      room_id: roomId,
      text: "persistent question",
    });
    const sentData = dataOf<SendData>(sent);
    await first.close();

    const restarted = await startClient();
    await waitRunning(restarted);
    const reply = homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "answer after restart",
      "m.relates_to": { "m.in_reply_to": { event_id: sentData.event_id } },
    });
    const received = await collectUntil(restarted, (entries) =>
      entries.some((entry) => entry.event_id === reply.event_id)
    );
    expect(received.entries.map((entry) => entry.event_id)).toEqual([reply.event_id]);
    expect(homeserver.requests.some((request) => request.path.includes("/event/"))).toBe(true);

    const otherSession = homeserver.postMessage(roomId, BOT, {
      msgtype: "m.text",
      body: "other session event",
      [SESSION_FIELD]: "other",
    });
    homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "reply to other session",
      "m.relates_to": { "m.in_reply_to": { event_id: otherSession.event_id } },
    });
    const sentinel = addressed(roomId, "hello @claude-web1 sentinel");
    const filtered = await collectUntil(restarted, (entries) =>
      entries.some((entry) => entry.event_id === sentinel.event_id)
    );
    expect(filtered.entries.map((entry) => entry.event_id)).toEqual([sentinel.event_id]);
  });

  it("isolates two same-token instances with a different bot localpart", async () => {
    const roomId = room([MISTRAL, ALICE]);
    const left = await startClient({
      MATRIX_ACCESS_TOKEN: MISTRAL_TOKEN,
      MATRIX_SESSION_NAME: "one",
    });
    const right = await startClient({
      MATRIX_ACCESS_TOKEN: MISTRAL_TOKEN,
      MATRIX_SESSION_NAME: "two",
    });
    await Promise.all([waitRunning(left), waitRunning(right)]);

    const leftFirst = addressed(roomId, "for @mistral-one left first");
    const rightFirst = addressed(roomId, "for @mistral-two right first");
    addressed(roomId, "for @mistral-three neither");
    const leftSecond = addressed(roomId, "for @mistral-one left second");
    const rightSecond = addressed(roomId, "for @mistral-two right second");

    const leftEntries = await collectUntil(left, (entries) => entries.length >= 2);
    const rightEntries = await collectUntil(right, (entries) => entries.length >= 2);
    expect(leftEntries.entries.map((entry) => entry.event_id)).toEqual([
      leftFirst.event_id,
      leftSecond.event_id,
    ]);
    expect(rightEntries.entries.map((entry) => entry.event_id)).toEqual([
      rightFirst.event_id,
      rightSecond.event_id,
    ]);
  });

  it("accepts allowed live and old invitations, ignores others, and works without a name", async () => {
    const mainRoom = room();
    const oldInvite = room([ALICE], "!old-invite:mock.test");
    homeserver.invite(oldInvite, ALICE, BOT);
    const noNameInvite = room([ALICE], "!no-name-invite:mock.test");
    homeserver.invite(noNameInvite, ALICE, BOT);
    const liveInvite = room([ALICE], "!live-invite:mock.test");
    const deniedInvite = room([MALLORY], "!denied-invite:mock.test");

    const running = await startClient();
    await waitRunning(running);
    await waitForRoom(running, oldInvite);
    homeserver.invite(liveInvite, ALICE, BOT);
    await waitForRoom(running, liveInvite);

    const noSession = await startClient({ MATRIX_SESSION_NAME: undefined });
    await waitRunning(noSession);
    await waitForRoom(noSession, noNameInvite);

    homeserver.invite(deniedInvite, MALLORY, BOT);
    const sentinel = addressed(mainRoom, "hello @claude-web1 sentinel");
    await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === sentinel.event_id)
    );
    const rooms = dataOf<RoomsData>(await callTool(running, "matrix_rooms"));
    expect(rooms.rooms.some((candidate) => candidate.roomId === deniedInvite)).toBe(false);
    expect(rooms.rooms.some((candidate) => candidate.roomId === oldInvite)).toBe(true);
    expect(rooms.rooms.some((candidate) => candidate.roomId === liveInvite)).toBe(true);
    const noSessionRooms = dataOf<RoomsData>(await callTool(noSession, "matrix_rooms"));
    expect(noSessionRooms.rooms.some((candidate) => candidate.roomId === noNameInvite)).toBe(true);
  });

  it("lets two instances accept the same invitation without disturbing delivery", async () => {
    const invited = room([ALICE], "!shared-invite:mock.test");
    const left = await startClient({ MATRIX_SESSION_NAME: "one" });
    const right = await startClient({ MATRIX_SESSION_NAME: "two" });
    await Promise.all([waitRunning(left), waitRunning(right)]);

    homeserver.invite(invited, ALICE, BOT);
    await Promise.all([
      waitForRoom(left, invited),
      waitForRoom(right, invited),
    ]);
    const joinCalls = homeserver.requests.filter((request) =>
      request.method === "POST" && request.path.includes("/join/")
    );
    expect(joinCalls.length).toBeGreaterThanOrEqual(1);
    expect(joinCalls.length).toBeLessThanOrEqual(2);

    const leftMessage = addressed(invited, "hello @claude-one left");
    const rightMessage = addressed(invited, "hello @claude-two right");
    const leftEntries = await collectUntil(left, (entries) => entries.length >= 1);
    const rightEntries = await collectUntil(right, (entries) => entries.length >= 1);
    expect(leftEntries.entries.map((entry) => entry.event_id)).toEqual([leftMessage.event_id]);
    expect(rightEntries.entries.map((entry) => entry.event_id)).toEqual([rightMessage.event_id]);
  });

  it("stops permanently on sync 401 and explains it in every tool", async () => {
    const roomId = room();
    const running = await startClient();
    await waitRunning(running);
    const queued = addressed(roomId, "hello @claude-web1 queued");
    await waitInboxCount(running, 1);

    homeserver.revokeToken(TOKEN);
    const { result: status, data } = await waitForStatus(
      running,
      (candidate) => candidate.syncState === "unauthorized",
    );
    expect(status.isError).toBe(true);
    expect(data.syncState).toBe("unauthorized");
    expect(textOf(status)).toContain("The homeserver rejected the access token (HTTP 401)");
    expect(textOf(status)).toContain("Provide a valid MATRIX_ACCESS_TOKEN and restart");
    const stoppedRequestCount = syncRequestCount();

    for (const [name, args] of [
      ["matrix_rooms", {}],
      ["matrix_read", { room_id: roomId }],
      ["matrix_send", { room_id: roomId, text: "not sent" }],
      ["matrix_attach", { room_id: roomId }],
    ] as const) {
      const result = await callTool(running, name, args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Matrix sync has stopped");
      expect(textOf(result)).toContain("MATRIX_ACCESS_TOKEN");
    }

    const inbox = await callTool(running, "matrix_inbox");
    expect(inbox.isError).not.toBe(true);
    expect(dataOf<InboxData>(inbox)).toMatchObject({
      syncState: "unauthorized",
      syncWarning: expect.stringContaining("Matrix sync has stopped"),
      entries: [{ event_id: queued.event_id }],
    });
    const detach = await callTool(running, "matrix_detach", { room_id: roomId });
    expect(detach.isError).not.toBe(true);
    expect(textOf(detach)).toContain("Matrix sync has stopped");
    expect(syncRequestCount()).toBe(stoppedRequestCount);
    expect(running.stderrText()).not.toContain(TOKEN);
  });

  async function expectSyncRecovery(failure: { status: number; errcode: string; error: string } | "close") {
    const roomId = room();
    const running = await startClient({
      MATRIX_SYNC_TIMEOUT_MS: "100",
      MATRIX_SYNC_BACKOFF_MIN_MS: "40",
      MATRIX_SYNC_BACKOFF_MAX_MS: "80",
    });
    await waitRunning(running);
    homeserver.failNext(failure, { times: 20, match: isSyncRequest });
    const { data: backoff } = await waitForStatus(
      running,
      (candidate) => candidate.syncState === "backoff",
    );
    expect(backoff.syncStateDetail).toEqual(expect.any(String));

    homeserver.clearFailures();
    const recovery = addressed(roomId, "hello @claude-web1 recovered");
    const received = await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === recovery.event_id)
    );
    expect(received.entries.map((entry) => entry.event_id)).toEqual([recovery.event_id]);
    await waitRunning(running);
  }

  it("recovers from a sync 500 through backoff and delivers later messages", async () => {
    await expectSyncRecovery({ status: 500, errcode: "M_UNKNOWN", error: "temporary sync failure" });
  });

  it("recovers from a dropped sync connection through backoff", async () => {
    await expectSyncRecovery("close");
  });

  it("removes answered entries after reply, thread, and plain sends", async () => {
    const roomId = room();
    const running = await startClient();
    await waitRunning(running);

    const replyTarget = addressed(roomId, "hello @claude-web1 reply target");
    await waitInboxCount(running, 1);
    const replySent = await callTool(running, "matrix_send", {
      room_id: roomId,
      text: "reply answer",
      reply_to: replyTarget.event_id,
    });
    expect(replySent.isError).not.toBe(true);
    expect(dataOf<InboxData>(await callTool(running, "matrix_inbox")).entries).toEqual([]);

    homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "hello @claude-web1 threaded",
      "m.relates_to": {
        rel_type: "m.thread",
        event_id: "$root",
        "m.in_reply_to": { event_id: "$root" },
        is_falling_back: true,
      },
    });
    await waitInboxCount(running, 1);
    const threadSent = await callTool(running, "matrix_send", {
      room_id: roomId,
      text: "thread answer",
      thread_id: "$root",
    });
    expect(threadSent.isError).not.toBe(true);
    expect(dataOf<InboxData>(await callTool(running, "matrix_inbox")).entries).toEqual([]);

    addressed(roomId, "hello @claude-web1 plain");
    await waitInboxCount(running, 1);
    const plainSent = await callTool(running, "matrix_send", {
      room_id: roomId,
      text: "plain answer",
    });
    expect(plainSent.isError).not.toBe(true);
    expect(dataOf<InboxData>(await callTool(running, "matrix_inbox")).entries).toEqual([]);
  });

  it("drops messages above the per-sender rate limit and logs the drop", async () => {
    const roomId = room();
    const running = await startClient({ MATRIX_RATE_LIMIT_PER_MINUTE: "2" });
    await waitRunning(running);
    const first = addressed(roomId, "hello @claude-web1 first");
    const second = addressed(roomId, "hello @claude-web1 second");
    addressed(roomId, "hello @claude-web1 third private text");

    await waitForStderr(running, (text) => text.includes("Delivery rate limit exceeded"));
    const data = dataOf<InboxData>(await callTool(running, "matrix_inbox"));
    expect(data.entries.map((entry) => entry.event_id)).toEqual([
      first.event_id,
      second.event_id,
    ]);
    expect(running.stderrText()).toContain("rate limit");
    expect(running.stderrText()).not.toContain("third private text");
    expect(running.stderrText()).not.toContain(TOKEN);
  });

  it("truncates long delivered text and includes the matrix_read hint", async () => {
    const roomId = room();
    const running = await startClient({ MATRIX_MAX_DELIVERED_LENGTH: "20" });
    await waitRunning(running);
    const body = `hello @claude-web1 ${"x".repeat(80)}`;
    const event = addressed(roomId, body);

    const received = await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === event.event_id)
    );
    const text = received.entries[0]?.text ?? "";
    expect(text.startsWith(`${body.slice(0, 20)}\n`)).toBe(true);
    expect(text).toContain("Message truncated");
    expect(text).toContain(String(body.length));
    expect(text).toContain("matrix_read");
    expect(text).not.toBe(body);
  });

  it("exits promptly while a long-poll is pending", async () => {
    const running = await startClient({ MATRIX_SYNC_TIMEOUT_MS: "5000" });
    await waitRunning(running);
    await poll(
      async () => homeserver.pendingSyncCount(),
      (count) => count > 0,
      "a pending long-poll",
    );

    const started = Date.now();
    await running.close();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(EXIT_TIMEOUT_MS);
    await poll(
      async () => homeserver.pendingSyncCount(),
      (count) => count === 0,
      "the aborted long-poll to leave the mock",
    );
  });

  it("keeps the token out of sync errors, stderr, and every new tool result", async () => {
    const roomId = room();
    const running = await startClient({ MATRIX_SYNC_TIMEOUT_MS: "100" });
    await waitRunning(running);

    homeserver.failNext(
      { status: 500, errcode: "M_UNKNOWN", error: `attach echoed ${TOKEN}` },
      { match: ({ path }) => path.endsWith("/joined_rooms") },
    );
    const attachError = await callTool(running, "matrix_attach", { room_id: roomId });
    expect(attachError.isError).toBe(true);
    expect(textOf(attachError)).toContain("[redacted]");
    expect((await callTool(running, "matrix_attach", { room_id: roomId })).isError).not.toBe(true);
    expect((await callTool(running, "matrix_detach", { room_id: roomId })).isError).not.toBe(true);
    expect((await callTool(running, "matrix_inbox")).isError).not.toBe(true);
    expect((await callTool(running, "matrix_rooms")).isError).not.toBe(true);
    expect((await callTool(running, "matrix_read", { room_id: roomId })).isError).not.toBe(true);
    expect((await callTool(running, "matrix_send", { room_id: roomId, text: "hello" })).isError).not.toBe(true);

    homeserver.failNext(
      { status: 500, errcode: "M_UNKNOWN", error: `sync echoed ${TOKEN}` },
      { times: 20, match: isSyncRequest },
    );
    await waitForStderr(running, (text) =>
      text.includes("Sync request failed") && text.includes("[redacted]")
    );
    homeserver.clearFailures();
    const recovery500 = addressed(roomId, `hello @claude-web1 ${TOKEN}`);
    const recovered500 = await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === recovery500.event_id)
    );
    expect(recovered500.entries[0]?.text).toContain("[redacted]");
    expect(recovered500.entries[0]?.text).not.toContain(TOKEN);
    await waitRunning(running);

    const closeLogOffset = running.stderrText().length;
    homeserver.failNext("close", { times: 20, match: isSyncRequest });
    await waitForStderr(running, (text) =>
      text.slice(closeLogOffset).includes("Sync request failed")
    );
    homeserver.clearFailures();
    const recoveryClose = addressed(roomId, "hello @claude-web1 after close");
    await collectUntil(running, (entries) =>
      entries.some((entry) => entry.event_id === recoveryClose.event_id)
    );
    await waitRunning(running);

    homeserver.failNext(
      { status: 401, errcode: "M_UNKNOWN_TOKEN", error: `sync echoed ${TOKEN}` },
      { match: isSyncRequest },
    );
    await waitForStatus(running, (data) => data.syncState === "unauthorized");
    for (const [name, args] of [
      ["matrix_status", {}],
      ["matrix_inbox", {}],
      ["matrix_attach", { room_id: roomId }],
      ["matrix_detach", { room_id: roomId }],
      ["matrix_rooms", {}],
      ["matrix_read", { room_id: roomId }],
      ["matrix_send", { room_id: roomId, text: "not sent" }],
    ] as const) {
      await callTool(running, name, args);
    }

    const encoded = encodeURIComponent(TOKEN);
    expect(running.stderrText()).not.toContain(TOKEN);
    expect(running.stderrText()).not.toContain(encoded);
    for (const output of running.outputs) {
      expect(output).not.toContain(TOKEN);
      expect(output).not.toContain(encoded);
    }
    for (const error of running.errors) {
      const rendered = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
      expect(rendered).not.toContain(TOKEN);
      expect(rendered).not.toContain(encoded);
    }
    for (const request of homeserver.requests) {
      expect(request.url).not.toContain(TOKEN);
      expect(request.url).not.toContain(encoded);
    }
  });
});

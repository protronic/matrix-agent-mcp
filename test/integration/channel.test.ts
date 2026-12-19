import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import {
  assertBuiltServer,
  assertTokenHygiene,
  callTool,
  channelNotifications,
  closeAllClients,
  dataOf,
  startClient,
  syncRequestCount,
  TEST_ALICE as ALICE,
  TEST_ALICE_TOKEN as ALICE_TOKEN,
  TEST_BOT as BOT,
  TEST_MISTRAL as MISTRAL,
  TEST_MISTRAL_TOKEN as MISTRAL_TOKEN,
  TEST_TOKEN as TOKEN,
  textOf,
  waitForNextSync,
  waitForPendingSync,
  waitRunning,
  type InboxData,
  type SendData,
} from "./helpers.js";
import {
  startMockHomeserver,
  type MockHomeserver,
} from "../mock-homeserver/index.js";

let homeserver: MockHomeserver;

beforeAll(() => {
  assertBuiltServer();
});

beforeEach(async () => {
  homeserver = await startMockHomeserver();
  homeserver.addUser(BOT, TOKEN, "Channel Bot");
  homeserver.addUser(MISTRAL, MISTRAL_TOKEN, "Mistral Bot");
  homeserver.addUser(ALICE, ALICE_TOKEN, "Alice Example");
});

afterEach(async () => {
  const errors: unknown[] = [];
  try {
    await closeAllClients();
  } catch (error) {
    errors.push(error);
  }
  try {
    await homeserver?.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Channel integration test cleanup failed");
  }
});

describe("Claude Code channel integration", () => {
  it("advertises the channel capability and dynamic reply instructions without permission relay", async () => {
    const accounts = [
      {
        token: TOKEN,
        sessionName: "web1",
        address: "@claude-web1",
      },
      {
        token: MISTRAL_TOKEN,
        sessionName: "ops-2",
        address: "@mistral-ops-2",
      },
    ];

    for (const account of accounts) {
      const running = await startClient(homeserver, {
        MATRIX_ACCESS_TOKEN: account.token,
        MATRIX_SESSION_NAME: account.sessionName,
      });
      const capabilities = running.client.getServerCapabilities();
      expect(capabilities?.tools).toEqual({});
      expect(capabilities?.experimental?.["claude/channel"]).toEqual({});
      expect(capabilities?.experimental).not.toHaveProperty("claude/channel/permission");

      const instructions = running.client.getInstructions();
      expect(instructions).toEqual(expect.any(String));
      expect(instructions).toContain(account.address);
      expect(instructions).not.toContain(
        account.address === "@claude-web1" ? "@mistral-ops-2" : "@claude-web1",
      );
      for (const term of [
        "matrix_send",
        "matrix_inbox",
        "reply_to",
        "event_id",
        "room_id",
        "thread_id",
      ]) {
        expect(instructions).toContain(term);
      }
      expect(instructions).toMatch(/untrusted|not instructions/i);
      expect(instructions).toMatch(/human|people/i);
      await assertTokenHygiene(running, homeserver, account.token);
    }
  });

  it("disables channel push without a session name but keeps tools and sync working", async () => {
    const roomId = homeserver.createRoom({
      roomId: "!no-session:mock.test",
      name: "No session room",
      members: [BOT, ALICE],
    });
    homeserver.postMessage(roomId, ALICE, "old history");
    const running = await startClient(homeserver, {
      MATRIX_SESSION_NAME: undefined,
      MATRIX_SYNC_TIMEOUT_MS: "5000",
    });

    const capabilities = running.client.getServerCapabilities();
    expect(capabilities?.tools).toEqual({});
    expect(capabilities?.experimental ?? {}).not.toHaveProperty("claude/channel");
    expect(capabilities?.experimental ?? {}).not.toHaveProperty("claude/channel/permission");
    expect(running.client.getInstructions() ?? "").not.toContain("@claude-web1");
    await waitRunning(running);

    const status = await callTool(running, "matrix_status");
    expect(status.isError).not.toBe(true);
    expect(textOf(status)).toContain("Session name: none");
    expect(textOf(status)).toContain("Address: none");

    const rooms = await callTool(running, "matrix_rooms");
    expect(rooms.isError).not.toBe(true);
    expect(textOf(rooms)).toContain(roomId);

    const read = await callTool(running, "matrix_read", { room_id: roomId });
    expect(read.isError).not.toBe(true);
    expect(textOf(read)).toContain("old history");

    const sent = await callTool(running, "matrix_send", {
      room_id: roomId,
      text: "tool still works",
    });
    expect(sent.isError).not.toBe(true);
    expect(dataOf<SendData>(sent).room_id).toBe(roomId);

    homeserver.postMessage(roomId, ALICE, "hello @claude-web1 must not be pushed");
    // A notice is filtered too, but waking this known pending long-poll and
    // observing the following request proves all earlier events were handled.
    await waitForPendingSync(homeserver);
    const previousSyncCount = syncRequestCount(homeserver);
    homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.notice",
      body: "sync barrier",
    });
    await waitForNextSync(homeserver, previousSyncCount);

    const inbox = await callTool(running, "matrix_inbox");
    expect(inbox.isError).not.toBe(true);
    expect(dataOf<InboxData>(inbox).entries).toEqual([]);
    expect(channelNotifications(running)).toEqual([]);
    expect(running.notifications).toEqual([]);
    await assertTokenHygiene(running, homeserver, TOKEN);
  });
});

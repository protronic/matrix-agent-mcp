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
  assertBuiltServer,
  assertTokenHygiene,
  callTool,
  channelMeta,
  channelNotifications,
  closeAllClients,
  collectUntil,
  dataOf,
  EXIT_TIMEOUT_MS,
  expectChannelNotification,
  isSyncRequest,
  poll,
  startClient,
  syncRequestCount,
  TEST_ALICE as ALICE,
  TEST_ALICE_TOKEN as ALICE_TOKEN,
  TEST_BOT as BOT,
  TEST_MALLORY as MALLORY,
  TEST_MALLORY_TOKEN as MALLORY_TOKEN,
  TEST_MISTRAL as MISTRAL,
  TEST_MISTRAL_TOKEN as MISTRAL_TOKEN,
  TEST_TOKEN as TOKEN,
  textOf,
  waitForEventNotification,
  waitForRoom,
  waitForStderr,
  waitForStatus,
  waitInboxCount,
  waitRunning,
  type InboxData,
  type RoomsData,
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
  homeserver.addUser(BOT, TOKEN, "Delivery Bot");
  homeserver.addUser(MISTRAL, MISTRAL_TOKEN, "Mistral Bot");
  homeserver.addUser(ALICE, ALICE_TOKEN, "Alice Example");
  homeserver.addUser(MALLORY, MALLORY_TOKEN, "Mallory");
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
    throw new AggregateError(errors, "Delivery integration test cleanup failed");
  }
});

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

function eventLookupIds(): string[] {
  return homeserver.requests
    .filter((request) => request.method === "GET" && request.path.includes("/event/"))
    .map((request) => decodeURIComponent(request.path.slice(request.path.lastIndexOf("/") + 1)));
}

describe("Matrix delivery over stdio", () => {
  it("delivers plain and threaded messages exactly once with metadata and drains the inbox", async () => {
    const roomId = homeserver.createRoom({
      name: "  Delivery \n room\u0007  ",
      members: [BOT, ALICE],
    });
    homeserver.addMember(roomId, ALICE, "Alice \n Example\u0007");
    const running = await startClient(homeserver);
    await waitRunning(running);
    const first = addressed(roomId, "hello @claude-web1 first");

    const [received, firstNotification] = await Promise.all([
      collectUntil(running, (entries) =>
        entries.some((entry) => entry.event_id === first.event_id)
      ),
      waitForEventNotification(running, first.event_id),
    ]);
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
    expect(received.entries[0]).not.toHaveProperty("thread_id");
    expectChannelNotification(firstNotification, {
      content: "hello @claude-web1 first",
      meta: {
        room_id: roomId,
        room_name: "Delivery room",
        sender: ALICE,
        sender_name: "Alice Example",
        event_id: first.event_id,
      },
    });
    expect(textOf(await callTool(running, "matrix_inbox"))).toContain("No new messages");

    const root = addressed(roomId, "thread root");
    const threaded = homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "hello @claude-web1 threaded",
      "m.relates_to": {
        rel_type: "m.thread",
        event_id: root.event_id,
        "m.in_reply_to": { event_id: root.event_id },
        is_falling_back: true,
      },
    });
    const [threadReceived, threadNotification] = await Promise.all([
      collectUntil(running, (entries) =>
        entries.some((entry) => entry.event_id === threaded.event_id)
      ),
      waitForEventNotification(running, threaded.event_id),
    ]);
    expect(threadReceived.entries).toHaveLength(1);
    expect(threadReceived.entries[0]).toMatchObject({
      event_id: threaded.event_id,
      thread_id: root.event_id,
      text: "hello @claude-web1 threaded",
    });
    expectChannelNotification(threadNotification, {
      content: "hello @claude-web1 threaded",
      meta: {
        room_id: roomId,
        room_name: "Delivery room",
        sender: ALICE,
        sender_name: "Alice Example",
        event_id: threaded.event_id,
        thread_id: root.event_id,
      },
    });

    const sentinel = addressed(roomId, "hello @claude-web1 sentinel");
    const [later] = await Promise.all([
      collectUntil(running, (entries) =>
        entries.some((entry) => entry.event_id === sentinel.event_id)
      ),
      waitForEventNotification(running, sentinel.event_id),
    ]);
    expect(later.entries.map((entry) => entry.event_id)).toEqual([sentinel.event_id]);
    expect(channelNotifications(running).map((notification) =>
      notification.params?.meta?.event_id
    )).toEqual([first.event_id, threaded.event_id, sentinel.event_id]);
  });

  it("filters old, foreign, unattached, own, notice, edit, and other-session messages", async () => {
    const roomId = room([BOT, ALICE, MALLORY]);
    addressed(roomId, "hello @claude-web1 before start");
    const running = await startClient(homeserver, {
      // Include the bot so the own-message cases reach the own-sender check,
      // rather than being rejected earlier by the sender allow-list.
      MATRIX_ALLOWED_SENDERS: `${ALICE},${BOT}`,
    });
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

    const [received] = await Promise.all([
      collectUntil(running, (entries) =>
        entries.some((entry) => entry.event_id === sentinel.event_id)
      ),
      waitForEventNotification(running, sentinel.event_id),
    ]);
    expect(received.entries.map((entry) => entry.event_id)).toEqual([sentinel.event_id]);
    expect(channelNotifications(running).map((notification) =>
      notification.params?.meta?.event_id
    )).toEqual([sentinel.event_id]);
  });

  it("attaches both mention forms, detaches, and reports rooms and inbox count", async () => {
    const roomId = room();
    const privateRoom = room([ALICE], "!private:mock.test");
    const running = await startClient(homeserver);
    await waitRunning(running);

    const notMember = await callTool(running, "matrix_attach", { room_id: privateRoom });
    expect(notMember.isError).toBe(true);
    expect(textOf(notMember)).toContain("is not a member");

    const noSession = await startClient(homeserver, { MATRIX_SESSION_NAME: undefined });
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

    const structured = homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "structured mention",
      "m.mentions": { user_ids: [BOT] },
    });
    const plain = addressed(roomId, "plain @claude mention");
    const status = await waitInboxCount(running, 2);
    expect(status.connectedRooms).toContainEqual({
      roomId,
      name: "Delivery room",
    });
    expect(status.inboxCount).toBe(2);
    const rooms = dataOf<RoomsData>(await callTool(running, "matrix_rooms"));
    expect(rooms.rooms.find((candidate) => candidate.roomId === roomId)?.connected).toBe(true);

    const [mentions] = await Promise.all([
      collectUntil(running, (entries) => entries.length >= 2),
      waitForEventNotification(running, structured.event_id),
      waitForEventNotification(running, plain.event_id),
    ]);
    expect(mentions.entries.map((entry) => entry.text)).toEqual([
      "structured mention",
      "plain @claude mention",
    ]);
    expect(channelNotifications(running).map((notification) =>
      notification.params?.meta?.event_id
    )).toEqual([structured.event_id, plain.event_id]);

    const detached = await callTool(running, "matrix_detach", { room_id: roomId });
    expect(detached.isError).not.toBe(true);
    const detachedAgain = await callTool(running, "matrix_detach", { room_id: roomId });
    expect(detachedAgain.isError).not.toBe(true);
    expect(dataOf<Record<string, unknown>>(detachedAgain)).toMatchObject({
      was_attached: false,
    });

    const notificationOffset = channelNotifications(running).length;
    addressed(roomId, "plain @claude after detach");
    const sentinel = addressed(roomId, "hello @claude-web1 sentinel");
    const [afterDetach] = await Promise.all([
      collectUntil(running, (entries) =>
        entries.some((entry) => entry.event_id === sentinel.event_id)
      ),
      waitForEventNotification(running, sentinel.event_id),
    ]);
    expect(afterDetach.entries.map((entry) => entry.event_id)).toEqual([sentinel.event_id]);
    expect(channelNotifications(running).slice(notificationOffset).map((notification) =>
      notification.params?.meta?.event_id
    )).toEqual([sentinel.event_id]);
    const roomsAfter = dataOf<RoomsData>(await callTool(running, "matrix_rooms"));
    expect(roomsAfter.rooms.find((candidate) => candidate.roomId === roomId)?.connected).toBe(false);
  });

  it("delivers a real reply to matrix_send but not a thread fallback", async () => {
    const roomId = room();
    const running = await startClient(homeserver);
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
    const first = await startClient(homeserver);
    await waitRunning(first);
    const sent = await callTool(first, "matrix_send", {
      room_id: roomId,
      text: "persistent question",
    });
    const sentData = dataOf<SendData>(sent);
    await first.close();

    const restarted = await startClient(homeserver);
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

  it("keeps structured reply mentions away from an attached other session", async () => {
    const roomId = room();
    const web1 = await startClient(homeserver);
    const web2 = await startClient(homeserver, { MATRIX_SESSION_NAME: "web2" });
    await Promise.all([waitRunning(web1), waitRunning(web2)]);
    const attached = await callTool(web1, "matrix_attach", { room_id: roomId });
    expect(attached.isError).not.toBe(true);

    const sent = await callTool(web2, "matrix_send", {
      room_id: roomId,
      text: "question from web2",
    });
    const target = dataOf<SendData>(sent).event_id;
    const replies = ["first answer", "second answer"].map((body) =>
      homeserver.postMessage(roomId, ALICE, {
        msgtype: "m.text",
        body,
        "m.relates_to": { "m.in_reply_to": { event_id: target } },
        "m.mentions": { user_ids: [BOT] },
      })
    );
    const sentinel = addressed(roomId, "hello @claude-web1 sentinel");

    const [web2Entries, web1Entries] = await Promise.all([
      collectUntil(web2, (entries) =>
        replies.every((reply) => entries.some((entry) => entry.event_id === reply.event_id))
      ),
      collectUntil(web1, (entries) =>
        entries.some((entry) => entry.event_id === sentinel.event_id)
      ),
    ]);

    expect(web2Entries.entries.map((entry) => entry.event_id)).toEqual(
      replies.map((reply) => reply.event_id),
    );
    expect(web1Entries.entries.map((entry) => entry.event_id)).toEqual([sentinel.event_id]);
    // web2 remembers its own send; web1 fetches the shared target once and then
    // uses the cached other_session result for the second reply.
    expect(eventLookupIds()).toEqual([target]);
  });

  it("delivers text, session-address, missing-field, and failed-lookup exceptions", async () => {
    const roomId = room();
    const running = await startClient(homeserver);
    await waitRunning(running);
    const attached = await callTool(running, "matrix_attach", { room_id: roomId });
    expect(attached.isError).not.toBe(true);

    const otherTarget = homeserver.postMessage(roomId, BOT, {
      msgtype: "m.text",
      body: "other session target",
      [SESSION_FIELD]: "other",
    });
    const noSessionTarget = homeserver.postMessage(roomId, BOT, {
      msgtype: "m.text",
      body: "target without a session field",
    });
    const missingTarget = "$missing-reply-target";
    const reply = (body: string, target: string) => homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body,
      "m.relates_to": { "m.in_reply_to": { event_id: target } },
      "m.mentions": { user_ids: [BOT] },
    });
    const textReply = reply("text mention @claude", otherTarget.event_id);
    const addressReply = reply("session address @claude-web1", otherTarget.event_id);
    const noSessionReply = reply("target has no session", noSessionTarget.event_id);
    const failedLookupReply = reply("target cannot be loaded", missingTarget);

    const received = await collectUntil(running, (entries) => entries.length >= 4);
    expect(received.entries.map((entry) => entry.event_id).sort()).toEqual([
      textReply.event_id,
      addressReply.event_id,
      noSessionReply.event_id,
      failedLookupReply.event_id,
    ].sort());
    // Text and session addresses deliver without a lookup. The other two
    // targets each need one request, including the negative lookup result.
    expect(eventLookupIds().sort()).toEqual([noSessionTarget.event_id, missingTarget].sort());
  });

  it("isolates two same-token instances with a different bot localpart", async () => {
    const roomId = room([MISTRAL, ALICE]);
    const left = await startClient(homeserver, {
      MATRIX_ACCESS_TOKEN: MISTRAL_TOKEN,
      MATRIX_SESSION_NAME: "one",
    });
    const right = await startClient(homeserver, {
      MATRIX_ACCESS_TOKEN: MISTRAL_TOKEN,
      MATRIX_SESSION_NAME: "two",
    });
    await Promise.all([waitRunning(left), waitRunning(right)]);

    const leftFirst = addressed(roomId, "for @mistral-one left first");
    const rightFirst = addressed(roomId, "for @mistral-two right first");
    addressed(roomId, "for @mistral-three neither");
    const leftSecond = addressed(roomId, "for @mistral-one left second");
    const rightSecond = addressed(roomId, "for @mistral-two right second");
    const sharedSentinel = addressed(
      roomId,
      "for @mistral-one and @mistral-two shared sentinel",
    );

    const [leftEntries, rightEntries] = await Promise.all([
      collectUntil(left, (entries) =>
        entries.some((entry) => entry.event_id === sharedSentinel.event_id)
      ),
      collectUntil(right, (entries) =>
        entries.some((entry) => entry.event_id === sharedSentinel.event_id)
      ),
      waitForEventNotification(left, sharedSentinel.event_id),
      waitForEventNotification(right, sharedSentinel.event_id),
    ]);
    expect(leftEntries.entries.map((entry) => entry.event_id)).toEqual([
      leftFirst.event_id,
      leftSecond.event_id,
      sharedSentinel.event_id,
    ]);
    expect(rightEntries.entries.map((entry) => entry.event_id)).toEqual([
      rightFirst.event_id,
      rightSecond.event_id,
      sharedSentinel.event_id,
    ]);
    expect(channelNotifications(left).map((notification) =>
      notification.params?.meta?.event_id
    )).toEqual([leftFirst.event_id, leftSecond.event_id, sharedSentinel.event_id]);
    expect(channelNotifications(right).map((notification) =>
      notification.params?.meta?.event_id
    )).toEqual([rightFirst.event_id, rightSecond.event_id, sharedSentinel.event_id]);
  });

  it("accepts allowed live and old invitations, ignores others, and works without a name", async () => {
    const mainRoom = room();
    const oldInvite = room([ALICE], "!old-invite:mock.test");
    homeserver.invite(oldInvite, ALICE, BOT);
    const noNameInvite = room([ALICE], "!no-name-invite:mock.test");
    homeserver.invite(noNameInvite, ALICE, BOT);
    const liveInvite = room([ALICE], "!live-invite:mock.test");
    const deniedInvite = room([MALLORY], "!denied-invite:mock.test");

    const running = await startClient(homeserver);
    await waitRunning(running);
    await waitForRoom(running, oldInvite);
    homeserver.invite(liveInvite, ALICE, BOT);
    await waitForRoom(running, liveInvite);

    const noSession = await startClient(homeserver, { MATRIX_SESSION_NAME: undefined });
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
    const left = await startClient(homeserver, { MATRIX_SESSION_NAME: "one" });
    const right = await startClient(homeserver, { MATRIX_SESSION_NAME: "two" });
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
    const running = await startClient(homeserver);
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
    const stoppedRequestCount = syncRequestCount(homeserver);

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
    expect(syncRequestCount(homeserver)).toBe(stoppedRequestCount);
    expect(running.stderrText()).not.toContain(TOKEN);
  });

  async function expectSyncRecovery(failure: { status: number; errcode: string; error: string } | "close") {
    const roomId = room();
    const running = await startClient(homeserver, {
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

  it("uses channel metadata to answer and clears replied plain and threaded entries", async () => {
    const roomId = room();
    const running = await startClient(homeserver);
    await waitRunning(running);

    const replyTarget = addressed(roomId, "hello @claude-web1 reply target");
    const replyNotification = await waitForEventNotification(running, replyTarget.event_id);
    expectChannelNotification(replyNotification, {
      content: "hello @claude-web1 reply target",
      meta: {
        room_id: roomId,
        room_name: "Delivery room",
        sender: ALICE,
        sender_name: "Alice Example",
        event_id: replyTarget.event_id,
      },
    });
    const replyMeta = channelMeta(replyNotification);
    await waitInboxCount(running, 1);
    const replySent = await callTool(running, "matrix_send", {
      room_id: replyMeta.room_id,
      text: "reply answer",
      reply_to: replyMeta.event_id,
    });
    expect(replySent.isError).not.toBe(true);
    expect(dataOf<SendData>(replySent)).toMatchObject({
      room_id: roomId,
      reply_to: replyTarget.event_id,
    });
    expect(dataOf<InboxData>(await callTool(running, "matrix_inbox")).entries).toEqual([]);

    const threadTarget = homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "hello @claude-web1 threaded",
      "m.relates_to": {
        rel_type: "m.thread",
        event_id: "$root",
        "m.in_reply_to": { event_id: "$root" },
        is_falling_back: true,
      },
    });
    const threadNotification = await waitForEventNotification(running, threadTarget.event_id);
    expectChannelNotification(threadNotification, {
      content: "hello @claude-web1 threaded",
      meta: {
        room_id: roomId,
        room_name: "Delivery room",
        sender: ALICE,
        sender_name: "Alice Example",
        event_id: threadTarget.event_id,
        thread_id: "$root",
      },
    });
    const threadMeta = channelMeta(threadNotification);
    await waitInboxCount(running, 1);
    const threadSent = await callTool(running, "matrix_send", {
      room_id: threadMeta.room_id,
      text: "thread answer",
      reply_to: threadMeta.event_id,
      thread_id: threadMeta.thread_id,
    });
    expect(threadSent.isError).not.toBe(true);
    expect(dataOf<SendData>(threadSent)).toMatchObject({
      room_id: roomId,
      reply_to: threadTarget.event_id,
      thread_id: "$root",
    });
    expect(dataOf<InboxData>(await callTool(running, "matrix_inbox")).entries).toEqual([]);

    // Preserve the distinct thread-only removal behavior as well.
    const threadOnlyTarget = homeserver.postMessage(roomId, ALICE, {
      msgtype: "m.text",
      body: "hello @claude-web1 thread only",
      "m.relates_to": {
        rel_type: "m.thread",
        event_id: "$thread-only-root",
        "m.in_reply_to": { event_id: "$thread-only-root" },
        is_falling_back: true,
      },
    });
    const threadOnlyMeta = channelMeta(
      await waitForEventNotification(running, threadOnlyTarget.event_id),
    );
    await waitInboxCount(running, 1);
    const threadOnlySent = await callTool(running, "matrix_send", {
      room_id: threadOnlyMeta.room_id,
      text: "thread-only answer",
      thread_id: threadOnlyMeta.thread_id,
    });
    expect(threadOnlySent.isError).not.toBe(true);
    expect(dataOf<InboxData>(await callTool(running, "matrix_inbox")).entries).toEqual([]);

    const plainTarget = addressed(roomId, "hello @claude-web1 plain");
    const plainMeta = channelMeta(
      await waitForEventNotification(running, plainTarget.event_id),
    );
    await waitInboxCount(running, 1);
    const plainSent = await callTool(running, "matrix_send", {
      room_id: plainMeta.room_id,
      text: "plain answer",
      reply_to: plainMeta.event_id,
    });
    expect(plainSent.isError).not.toBe(true);
    expect(dataOf<SendData>(plainSent)).toMatchObject({
      room_id: roomId,
      reply_to: plainTarget.event_id,
    });
    expect(dataOf<InboxData>(await callTool(running, "matrix_inbox")).entries).toEqual([]);
  });

  it("drops messages above the per-sender rate limit and logs the drop", async () => {
    const roomId = room();
    const running = await startClient(homeserver, { MATRIX_RATE_LIMIT_PER_MINUTE: "2" });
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
    const running = await startClient(homeserver, { MATRIX_MAX_DELIVERED_LENGTH: "20" });
    await waitRunning(running);
    const body = `hello @claude-web1 ${"x".repeat(80)}`;
    const event = addressed(roomId, body);

    const [received, notification] = await Promise.all([
      collectUntil(running, (entries) =>
        entries.some((entry) => entry.event_id === event.event_id)
      ),
      waitForEventNotification(running, event.event_id),
    ]);
    const text = received.entries[0]?.text ?? "";
    expect(text.startsWith(`${body.slice(0, 20)}\n`)).toBe(true);
    expect(text).toContain("Message truncated");
    expect(text).toContain(String(body.length));
    expect(text).toContain("matrix_read");
    expect(text).not.toBe(body);
    expectChannelNotification(notification, {
      content: text,
      meta: {
        room_id: roomId,
        room_name: "Delivery room",
        sender: ALICE,
        sender_name: "Alice Example",
        event_id: event.event_id,
      },
    });
  });

  it("exits promptly while a long-poll is pending", async () => {
    const running = await startClient(homeserver, { MATRIX_SYNC_TIMEOUT_MS: "5000" });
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

  it("keeps the token out of sync errors, stderr, tool results, notifications, and URLs", async () => {
    const roomId = homeserver.createRoom({
      name: `Token room ${TOKEN}`,
      members: [BOT, ALICE],
    });
    homeserver.addMember(roomId, ALICE, `Alice ${TOKEN}`);
    const running = await startClient(homeserver, { MATRIX_SYNC_TIMEOUT_MS: "100" });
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
    const [recovered500, recoveryNotification] = await Promise.all([
      collectUntil(running, (entries) =>
        entries.some((entry) => entry.event_id === recovery500.event_id)
      ),
      waitForEventNotification(running, recovery500.event_id),
    ]);
    expect(recovered500.entries[0]?.text).toContain("[redacted]");
    expect(recovered500.entries[0]?.text).not.toContain(TOKEN);
    expect(JSON.stringify(recoveryNotification)).toContain("[redacted]");
    expect(JSON.stringify(recoveryNotification)).not.toContain(TOKEN);
    await waitRunning(running);

    const closeLogOffset = running.stderrText().length;
    homeserver.failNext("close", { times: 20, match: isSyncRequest });
    await waitForStderr(running, (text) =>
      text.slice(closeLogOffset).includes("Sync request failed")
    );
    homeserver.clearFailures();
    const recoveryClose = addressed(roomId, "hello @claude-web1 after close");
    await Promise.all([
      collectUntil(running, (entries) =>
        entries.some((entry) => entry.event_id === recoveryClose.event_id)
      ),
      waitForEventNotification(running, recoveryClose.event_id),
    ]);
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

    await assertTokenHygiene(running, homeserver, TOKEN);
  });
});

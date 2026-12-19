import { describe, expect, it } from "vitest";

import { parseSyncResponse } from "../../src/core/sync-parse.js";
import { SESSION_FIELD } from "../../src/core/message-content.js";
import type { MatrixEvent, SyncResponse } from "../../src/matrix/types.js";

const OWN_USER_ID = "@bot:example.org";
const SENDER = "@alice:example.org";
const ROOM_ID = "!room:example.org";
const TIME = 1_700_000_000_000;

function message(
  eventId: string,
  content: Record<string, unknown> = { msgtype: "m.text", body: "hello" },
  overrides: Record<string, unknown> = {},
): MatrixEvent {
  return {
    type: "m.room.message",
    event_id: eventId,
    sender: SENDER,
    origin_server_ts: TIME,
    content,
    ...overrides,
  } as MatrixEvent;
}

function responseWith(events: unknown[]): SyncResponse {
  return {
    next_batch: "batch",
    rooms: {
      join: {
        [ROOM_ID]: { timeline: { events: events as MatrixEvent[] } },
      },
    },
  };
}

describe("parseSyncResponse", () => {
  it("parses messages in timeline order without filtering their senders or msgtypes", () => {
    const response = responseWith([
      message("$first", {
        msgtype: "m.text",
        body: "first",
        [SESSION_FIELD]: "project",
      }),
      message("$state", { name: "ignored" }, { type: "m.room.name" }),
      message("$own", { msgtype: "m.text", body: "own" }, { sender: OWN_USER_ID }),
      message("$last", { msgtype: "m.emote", body: "waves" }),
    ]);

    expect(parseSyncResponse(response, OWN_USER_ID)).toEqual([
      {
        kind: "message",
        roomId: ROOM_ID,
        eventId: "$first",
        sender: SENDER,
        timestamp: TIME,
        eventType: "m.room.message",
        msgtype: "m.text",
        body: "first",
        replyIsFallback: false,
        isEdit: false,
        mentionedUserIds: [],
        sessionName: "project",
      },
      {
        kind: "message",
        roomId: ROOM_ID,
        eventId: "$own",
        sender: OWN_USER_ID,
        timestamp: TIME,
        eventType: "m.room.message",
        msgtype: "m.text",
        body: "own",
        replyIsFallback: false,
        isEdit: false,
        mentionedUserIds: [],
      },
      {
        kind: "message",
        roomId: ROOM_ID,
        eventId: "$last",
        sender: SENDER,
        timestamp: TIME,
        eventType: "m.room.message",
        msgtype: "m.emote",
        body: "waves",
        replyIsFallback: false,
        isEdit: false,
        mentionedUserIds: [],
      },
    ]);
  });

  it("finds the inviter only in the account's own invite member event", () => {
    const response: SyncResponse = {
      next_batch: "batch",
      rooms: {
        invite: {
          "!invited:example.org": {
            invite_state: {
              events: [
                {
                  type: "m.room.member",
                  state_key: "@other:example.org",
                  sender: "@mallory:example.org",
                  content: { membership: "invite" },
                },
                {
                  type: "m.room.member",
                  state_key: OWN_USER_ID,
                  sender: "@alice:example.org",
                  content: { membership: "join" },
                },
                {
                  type: "m.room.name",
                  state_key: OWN_USER_ID,
                  sender: "@mallory:example.org",
                  content: { membership: "invite" },
                },
                {
                  type: "m.room.member",
                  state_key: OWN_USER_ID,
                  sender: "@inviter:example.org",
                  content: { membership: "invite" },
                },
              ],
            },
          },
          "!missing:example.org": {},
        },
      },
    };

    expect(parseSyncResponse(response, OWN_USER_ID)).toEqual([
      { kind: "invite", roomId: "!invited:example.org", inviter: "@inviter:example.org" },
      { kind: "invite", roomId: "!missing:example.org" },
    ]);
  });

  it("reports leaves after join and invite events", () => {
    const response: SyncResponse = {
      next_batch: "batch",
      rooms: {
        join: {
          [ROOM_ID]: { timeline: { events: [message("$message")] } },
        },
        invite: { "!invited:example.org": {} },
        leave: { "!left:example.org": {} },
      },
    };

    expect(parseSyncResponse(response, OWN_USER_ID).map((event) => event.kind)).toEqual([
      "message",
      "invite",
      "leave",
    ]);
    expect(parseSyncResponse(response, OWN_USER_ID).at(-1)).toEqual({
      kind: "leave",
      roomId: "!left:example.org",
    });
  });

  it("marks both relation-based edits and events with m.new_content as edits", () => {
    const events = parseSyncResponse(responseWith([
      message("$edit", {
        msgtype: "m.text",
        body: "replacement",
        "m.relates_to": { rel_type: "m.replace", event_id: "$original" },
      }),
      message("$new-content", {
        msgtype: "m.text",
        body: "replacement",
        "m.new_content": null,
      }),
      message("$ordinary", {
        msgtype: "m.text",
        body: "ordinary",
        "m.relates_to": { rel_type: "m.annotation", event_id: "$original" },
      }),
    ]), OWN_USER_ID);

    expect(events.map((event) => event.kind === "message" && event.isEdit)).toEqual([
      true,
      true,
      false,
    ]);
    expect(events[0]).not.toHaveProperty("threadId");
  });

  it("retains notices and encrypted events as message events", () => {
    const events = parseSyncResponse(responseWith([
      message("$notice", { msgtype: "m.notice", body: "notice" }),
      message("$encrypted", { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "secret" }, {
        type: "m.room.encrypted",
      }),
    ]), OWN_USER_ID);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: "message",
      eventId: "$notice",
      msgtype: "m.notice",
      body: "notice",
      eventType: "m.room.message",
    });
    expect(events[1]).toEqual({
      kind: "message",
      roomId: ROOM_ID,
      eventId: "$encrypted",
      sender: SENDER,
      timestamp: TIME,
      eventType: "m.room.encrypted",
      body: "",
      replyIsFallback: false,
      isEdit: false,
      mentionedUserIds: [],
    });
  });

  it("keeps an OpenCloud file reference as an unchanged text message", () => {
    const body = "report.pdf\nhttps://cloud.example.org/report.pdf";
    const events = parseSyncResponse(responseWith([
      message("$file", {
        msgtype: "m.text",
        body,
        "io.github.protronic.opencloud.file": {
          name: "report.pdf",
          url: "https://cloud.example.org/report.pdf",
        },
      }),
    ]), OWN_USER_ID);

    expect(events[0]).toMatchObject({
      kind: "message",
      msgtype: "m.text",
      body,
      isEdit: false,
    });
  });

  it("reads threads, replies, and fallback replies without discarding relation data", () => {
    const events = parseSyncResponse(responseWith([
      message("$thread", {
        msgtype: "m.text",
        body: "thread",
        "m.relates_to": {
          rel_type: "m.thread",
          event_id: "$root",
          "m.in_reply_to": { event_id: "$parent" },
          is_falling_back: false,
        },
      }),
      message("$fallback", {
        msgtype: "m.text",
        body: "fallback",
        "m.relates_to": {
          rel_type: "m.thread",
          event_id: "$root",
          "m.in_reply_to": { event_id: "$latest" },
          is_falling_back: true,
        },
      }),
      message("$reply", {
        msgtype: "m.text",
        body: "reply",
        "m.relates_to": { "m.in_reply_to": { event_id: "$original" } },
      }),
    ]), OWN_USER_ID);

    expect(events[0]).toMatchObject({
      threadId: "$root",
      replyTo: "$parent",
      replyIsFallback: false,
    });
    expect(events[1]).toMatchObject({
      threadId: "$root",
      replyTo: "$latest",
      replyIsFallback: true,
    });
    expect(events[2]).toMatchObject({ replyTo: "$original", replyIsFallback: false });
    expect(events[2]).not.toHaveProperty("threadId");
  });

  it("keeps only string mention IDs and reads the session field when it is a string", () => {
    const events = parseSyncResponse(responseWith([
      message("$mentions", {
        msgtype: "m.text",
        body: "mentions",
        "m.mentions": { user_ids: ["@alice:example.org", 42, "@bob:example.org", null] },
        [SESSION_FIELD]: "session",
      }),
      message("$invalid-mentions", {
        msgtype: "m.text",
        body: "invalid",
        "m.mentions": { user_ids: "not-an-array" },
        [SESSION_FIELD]: 42,
      }),
    ]), OWN_USER_ID);

    expect(events[0]).toMatchObject({
      mentionedUserIds: ["@alice:example.org", "@bob:example.org"],
      sessionName: "session",
    });
    expect(events[1]).toMatchObject({ mentionedUserIds: [] });
    expect(events[1]).not.toHaveProperty("sessionName");
  });

  it("skips malformed events and tolerates odd-shaped response parts", () => {
    const malformed = {
      next_batch: "batch",
      rooms: {
        join: {
          "!valid:example.org": {
            timeline: {
              events: [
                null,
                {},
                message("", { msgtype: "m.text", body: "missing ID" }),
                message("$missing-sender", { msgtype: "m.text" }, { sender: "" }),
                message("$null-content", {}, { content: null }),
                message("$array-content", {}, { content: [] }),
                message("$valid", {
                  msgtype: "m.text",
                  body: 42,
                  "m.relates_to": [],
                  "m.mentions": [],
                }, { origin_server_ts: "yesterday" }),
              ],
            },
          },
          "!null:example.org": null,
          "!bad-timeline:example.org": { timeline: { events: {} } },
        },
        invite: {
          "!odd-invite:example.org": null,
          "!bad-invite-state:example.org": { invite_state: { events: {} } },
        },
        leave: { "!odd-leave:example.org": null },
      },
    } as unknown as SyncResponse;

    expect(() => parseSyncResponse(malformed, OWN_USER_ID)).not.toThrow();
    expect(parseSyncResponse(malformed, OWN_USER_ID)).toEqual([
      {
        kind: "message",
        roomId: "!valid:example.org",
        eventId: "$valid",
        sender: SENDER,
        timestamp: 0,
        eventType: "m.room.message",
        msgtype: "m.text",
        body: "",
        replyIsFallback: false,
        isEdit: false,
        mentionedUserIds: [],
      },
      { kind: "invite", roomId: "!odd-invite:example.org" },
      { kind: "invite", roomId: "!bad-invite-state:example.org" },
      { kind: "leave", roomId: "!odd-leave:example.org" },
    ]);
    expect(parseSyncResponse(null as unknown as SyncResponse, OWN_USER_ID)).toEqual([]);
    expect(parseSyncResponse({ next_batch: "batch", rooms: [] } as unknown as SyncResponse, OWN_USER_ID))
      .toEqual([]);
  });
});

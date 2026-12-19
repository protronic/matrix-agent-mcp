import { describe, expect, it } from "vitest";
import {
  decideDelivery,
  isAccountMentioned,
  needsReplyLookup,
  type DeliveryContext,
  type DeliveryRule,
  type RejectReason,
} from "../../src/core/addressing.js";
import type { MessageEvent } from "../../src/core/events.js";

const USER_ID = "@claude:example.org";
const SENDER = "@alice:example.org";
const ROOM_ID = "!room:example.org";

function makeMessage(overrides: Partial<MessageEvent> = {}): MessageEvent {
  return {
    kind: "message",
    roomId: ROOM_ID,
    eventId: "$event",
    sender: SENDER,
    timestamp: 1_700_000_000_000,
    eventType: "m.room.message",
    msgtype: "m.text",
    body: "hello",
    replyIsFallback: false,
    isEdit: false,
    mentionedUserIds: [],
    ...overrides,
  };
}

function makeContext(overrides: Partial<DeliveryContext> = {}): DeliveryContext {
  return {
    userId: USER_ID,
    localpart: "claude",
    sessionName: "web",
    allowedSenders: [SENDER],
    attachedRooms: { has: (roomId) => roomId === ROOM_ID },
    replyTarget: () => "unknown",
    ...overrides,
  };
}

function expectDelivery(
  message: MessageEvent,
  context: DeliveryContext,
  rule: DeliveryRule,
): void {
  expect(decideDelivery(message, context)).toEqual({ deliver: true, rule });
}

function expectRejection(
  message: MessageEvent,
  context: DeliveryContext,
  reason: RejectReason,
): void {
  expect(decideDelivery(message, context)).toEqual({ deliver: false, reason });
}

describe("decideDelivery session addresses", () => {
  it("delivers a session address without requiring room attachment", () => {
    expectDelivery(
      makeMessage({ body: "hello @claude-web" }),
      makeContext({ attachedRooms: { has: () => false } }),
      "session_address",
    );
  });

  it("matches the localpart and session name case-insensitively", () => {
    expectDelivery(
      makeMessage({ body: "hello @CLAUDE-WEB" }),
      makeContext(),
      "session_address",
    );
  });

  it("accepts punctuation or the end of text after the session name", () => {
    for (const body of [
      "@claude-web.",
      "@claude-web,",
      "@claude-web:",
      "@claude-web",
      "(@claude-web)",
    ]) {
      expectDelivery(makeMessage({ body }), makeContext(), "session_address");
    }
  });

  it("rejects partial matches with word characters or a following hyphen", () => {
    for (const body of [
      "@claude-web1",
      "@claude-web-test",
      "@claude-web_test",
      "@claude-webä",
      "x@claude-web",
      "1@claude-web",
      "_@claude-web",
      "ä@claude-web",
    ]) {
      expectRejection(makeMessage({ body }), makeContext(), "not_addressed");
    }
  });

  it("does not deliver an address for another session name", () => {
    expectRejection(
      makeMessage({ body: "@claude-other" }),
      makeContext(),
      "not_addressed",
    );
  });

  it("uses the signed-in account localpart instead of a hard-coded name", () => {
    const mistral = makeContext({
      userId: "@mistral:example.org",
      localpart: "mistral",
    });
    expectDelivery(
      makeMessage({ body: "@mistral-web" }),
      mistral,
      "session_address",
    );
    expectRejection(makeMessage({ body: "@claude-web" }), mistral, "not_addressed");
  });

  it("escapes regex metacharacters in the localpart and session name", () => {
    const context = makeContext({
      userId: "@a.b:example.org",
      localpart: "a.b",
      sessionName: "web+1",
    });
    expectDelivery(makeMessage({ body: "@a.b-web+1" }), context, "session_address");
    expectRejection(makeMessage({ body: "@axb-web+1" }), context, "not_addressed");
    expectRejection(makeMessage({ body: "@a.b-webX1" }), context, "not_addressed");
  });

  it("gives a session address priority over mentions and replies", () => {
    expectDelivery(
      makeMessage({
        body: "@claude-web @claude",
        mentionedUserIds: [USER_ID],
        replyTo: "$own",
      }),
      makeContext({ replyTarget: (eventId) => eventId === "$own" ? "this_session" : "unknown" }),
      "session_address",
    );
  });

  it("always honors the session address on a reply to another session", () => {
    const message = makeMessage({
      body: "@claude-web",
      mentionedUserIds: [USER_ID],
      replyTo: "$other-session",
    });
    const context = makeContext({
      attachedRooms: { has: () => false },
      replyTarget: () => "other_session",
    });
    expectDelivery(message, context, "session_address");
    expect(needsReplyLookup(message, context)).toBe(false);
  });
});

describe("decideDelivery account mentions", () => {
  it("delivers every mention form only when the room is attached", () => {
    const messages = [
      makeMessage({ mentionedUserIds: [USER_ID] }),
      makeMessage({ body: "please @claude" }),
      makeMessage({ body: `please ${USER_ID}` }),
    ];

    for (const message of messages) {
      expectDelivery(message, makeContext(), "account_mention");
      expectRejection(
        message,
        makeContext({ attachedRooms: { has: () => false } }),
        "not_addressed",
      );
    }
  });

  it("matches body mentions case-insensitively", () => {
    for (const body of ["@CLAUDE", "@CLAUDE:EXAMPLE.ORG"]) {
      expectDelivery(makeMessage({ body }), makeContext(), "account_mention");
    }
  });

  it("accepts punctuation and a colon without a server after a plain localpart", () => {
    for (const body of ["@claude.", "@claude,", "@claude:", "@claude: ", "@claude:\n"]) {
      expectDelivery(makeMessage({ body }), makeContext(), "account_mention");
    }
  });

  it("rejects plain localpart partial matches and word characters", () => {
    const context = makeContext({ sessionName: "other" });
    for (const body of [
      "@claude1",
      "@claude_web",
      "@claude-web",
      "@claudeä",
      "x@claude",
      "ä@claude",
    ]) {
      expectRejection(makeMessage({ body }), context, "not_addressed");
    }
  });

  it("distinguishes the own server from a different server", () => {
    expectDelivery(
      makeMessage({ body: "@claude:example.org" }),
      makeContext(),
      "account_mention",
    );
    expectRejection(
      makeMessage({ body: "@claude:other.example" }),
      makeContext(),
      "not_addressed",
    );
    expectDelivery(
      makeMessage({ body: "@claude:other.example then @claude" }),
      makeContext(),
      "account_mention",
    );
  });

  it("uses exact IDs in m.mentions but case-insensitive IDs in the body", () => {
    expectRejection(
      makeMessage({ mentionedUserIds: ["@CLAUDE:EXAMPLE.ORG"] }),
      makeContext(),
      "not_addressed",
    );
    expectDelivery(
      makeMessage({ body: "@CLAUDE:EXAMPLE.ORG" }),
      makeContext(),
      "account_mention",
    );
  });

  it("exposes mention detection independently of room attachment", () => {
    const context = makeContext({ attachedRooms: { has: () => false } });
    expect(isAccountMentioned(makeMessage({ body: "@claude" }), context)).toBe(true);
    expect(isAccountMentioned(makeMessage({ body: "hello" }), context)).toBe(false);
  });

  it("ignores a structured mention alone for a real reply to another session", () => {
    const message = makeMessage({
      mentionedUserIds: [USER_ID],
      replyTo: "$other-session",
    });
    const context = makeContext({ replyTarget: () => "other_session" });
    expect(isAccountMentioned(message, context)).toBe(false);
    expectRejection(message, context, "not_addressed");
    expect(needsReplyLookup(message, context)).toBe(false);
  });

  it("keeps structured mentions for fallbacks and targets without a session", () => {
    for (const message of [
      makeMessage({ mentionedUserIds: [USER_ID] }),
      makeMessage({
        mentionedUserIds: [USER_ID],
        replyTo: "$other-session",
        replyIsFallback: true,
      }),
      makeMessage({ mentionedUserIds: [USER_ID], replyTo: "$no-session" }),
    ]) {
      const context = makeContext({
        replyTarget: () => message.replyIsFallback ? "other_session" : "none",
      });
      expect(isAccountMentioned(message, context)).toBe(true);
      expectDelivery(message, context, "account_mention");
      expect(needsReplyLookup(message, context)).toBe(false);
    }
  });

  it("lets text mentions override a reply to another session without a lookup", () => {
    for (const body of ["please @claude", `please ${USER_ID}`]) {
      const message = makeMessage({
        body,
        mentionedUserIds: [USER_ID],
        replyTo: "$other-session",
      });
      const context = makeContext({ replyTarget: () => "other_session" });
      expectDelivery(message, context, "account_mention");
      expect(needsReplyLookup(message, context)).toBe(false);
    }
  });

  it("gives an attached account mention priority over a reply", () => {
    const message = makeMessage({ body: "@claude", replyTo: "$own" });
    const context = makeContext({
      replyTarget: (eventId) => eventId === "$own" ? "this_session" : "unknown",
    });
    expectDelivery(message, context, "account_mention");
    expectDelivery(
      message,
      makeContext({
        attachedRooms: { has: () => false },
        replyTarget: (eventId) => eventId === "$own" ? "this_session" : "unknown",
      }),
      "reply",
    );
  });
});

describe("decideDelivery replies", () => {
  it("delivers a non-fallback reply to an event sent by this session", () => {
    expectDelivery(
      makeMessage({ replyTo: "$own" }),
      makeContext({
        attachedRooms: { has: () => false },
        replyTarget: (eventId) => eventId === "$own" ? "this_session" : "unknown",
      }),
      "reply",
    );
  });

  it("does not count a thread fallback reply", () => {
    let lookupCalled = false;
    const context = makeContext({
      replyTarget: () => {
        lookupCalled = true;
        return "this_session";
      },
    });
    expectRejection(
      makeMessage({ replyTo: "$own", replyIsFallback: true }),
      context,
      "not_addressed",
    );
    expect(lookupCalled).toBe(false);
  });

  it("does not deliver a reply to an event not sent by this session", () => {
    expectRejection(
      makeMessage({ replyTo: "$other" }),
      makeContext(),
      "not_addressed",
    );
  });
});

describe("decideDelivery exclusions", () => {
  it("rejects the account's own messages", () => {
    expectRejection(
      makeMessage({ sender: USER_ID, body: "@claude-web" }),
      makeContext({ allowedSenders: [SENDER, USER_ID] }),
      "own_message",
    );
  });

  it("rejects m.notice messages", () => {
    expectRejection(
      makeMessage({ msgtype: "m.notice", body: "@claude-web" }),
      makeContext(),
      "notice",
    );
  });

  it("rejects m.replace edits", () => {
    expectRejection(
      makeMessage({ isEdit: true, body: "@claude-web" }),
      makeContext(),
      "edit",
    );
  });

  it("rejects m.room.encrypted events", () => {
    expectRejection(
      makeMessage({ eventType: "m.room.encrypted", msgtype: undefined }),
      makeContext(),
      "encrypted",
    );
  });

  it("rejects msgtypes other than m.text", () => {
    expectRejection(
      makeMessage({ msgtype: "m.image", body: "@claude-web" }),
      makeContext(),
      "not_text",
    );
  });

  it("rejects event types other than m.room.message", () => {
    expectRejection(
      makeMessage({ eventType: "m.reaction", body: "@claude-web" }),
      makeContext(),
      "not_text",
    );
  });

  it("delivers an addressed OpenCloud file reference represented as m.text", () => {
    expectDelivery(
      makeMessage({
        body: "report.pdf\nhttps://cloud.example.org/report.pdf",
        mentionedUserIds: [USER_ID],
      }),
      makeContext(),
      "account_mention",
    );
  });

  it("rejects everything when no session name exists", () => {
    for (const sessionName of [undefined, ""]) {
      expectRejection(
        makeMessage({
          body: "@claude-web @claude",
          mentionedUserIds: [USER_ID],
          replyTo: "$own",
        }),
        makeContext({
          sessionName,
          replyTarget: () => "this_session",
        }),
        "no_session_name",
      );
    }
  });

  it("gives a disallowed sender priority over every other check", () => {
    expectRejection(
      makeMessage({
        sender: USER_ID,
        eventType: "m.room.encrypted",
        msgtype: "m.notice",
        isEdit: true,
        body: "@claude-web",
      }),
      makeContext({ allowedSenders: [] }),
      "sender_not_allowed",
    );
  });
});

describe("needsReplyLookup", () => {
  it("requests a lookup for an eligible reply with an unknown target", () => {
    const message = makeMessage({ replyTo: "$unknown" });
    const context = makeContext();
    expect(needsReplyLookup(message, context)).toBe(true);
    expectRejection(message, context, "not_addressed");
  });

  it("does not request a lookup when the target is known to be own", () => {
    const message = makeMessage({ replyTo: "$own" });
    const context = makeContext({
      replyTarget: (eventId) => eventId === "$own" ? "this_session" : "unknown",
    });
    expect(needsReplyLookup(message, context)).toBe(false);
    expectDelivery(message, context, "reply");
  });

  it("does not request a lookup for fallback replies or missing reply targets", () => {
    expect(
      needsReplyLookup(
        makeMessage({ replyTo: "$unknown", replyIsFallback: true }),
        makeContext(),
      ),
    ).toBe(false);
    expect(needsReplyLookup(makeMessage(), makeContext())).toBe(false);
  });

  it("does not request a lookup when session or text addressing matches", () => {
    for (const message of [
      makeMessage({ body: "@claude-web", replyTo: "$unknown" }),
      makeMessage({ body: "@claude", replyTo: "$unknown" }),
      makeMessage({ body: USER_ID, replyTo: "$unknown" }),
    ]) {
      expect(needsReplyLookup(message, makeContext())).toBe(false);
    }
  });

  it("requests a lookup when only a structured mention can deliver", () => {
    const message = makeMessage({
      mentionedUserIds: [USER_ID],
      replyTo: "$unknown",
    });
    expect(needsReplyLookup(message, makeContext())).toBe(true);
    expectDelivery(message, makeContext(), "account_mention");
  });

  it("requests a lookup when a mention is present but its room is not attached", () => {
    expect(
      needsReplyLookup(
        makeMessage({ body: "@claude", replyTo: "$unknown" }),
        makeContext({ attachedRooms: { has: () => false } }),
      ),
    ).toBe(true);
  });

  it("does not request a lookup before sender, exclusion, and session checks pass", () => {
    const cases: Array<{ message: MessageEvent; context: DeliveryContext }> = [
      {
        message: makeMessage({ sender: "@mallory:example.org", replyTo: "$unknown" }),
        context: makeContext(),
      },
      {
        message: makeMessage({ eventType: "m.room.encrypted", replyTo: "$unknown" }),
        context: makeContext(),
      },
      {
        message: makeMessage({ msgtype: "m.image", replyTo: "$unknown" }),
        context: makeContext(),
      },
      {
        message: makeMessage({ replyTo: "$unknown" }),
        context: makeContext({ sessionName: undefined }),
      },
    ];
    for (const { message, context } of cases) {
      expect(needsReplyLookup(message, context)).toBe(false);
    }
  });
});

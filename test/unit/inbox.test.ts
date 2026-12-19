import { describe, expect, it } from "vitest";
import {
  DEFAULT_INBOX_LIMIT,
  Inbox,
  type InboxEntry,
} from "../../src/core/inbox.js";

const ROOM_ID = "!room:example.org";
const OTHER_ROOM_ID = "!other:example.org";

function entry(eventId: string, overrides: Partial<InboxEntry> = {}): InboxEntry {
  return {
    room_id: ROOM_ID,
    room_name: "Room",
    sender: "@alice:example.org",
    sender_name: "Alice",
    event_id: eventId,
    timestamp: 1_700_000_000_000,
    text: `Text for ${eventId}`,
    ...overrides,
  };
}

describe("Inbox", () => {
  it("drains waiting entries oldest first and empties the queue", () => {
    const inbox = new Inbox(3);
    expect(DEFAULT_INBOX_LIMIT).toBe(50);
    expect(inbox.add(entry("$first"))).toBe(true);
    expect(inbox.add(entry("$second"))).toBe(true);
    expect(inbox.size).toBe(2);

    const drained = inbox.drain();
    expect(drained.entries.map((item) => item.event_id)).toEqual(["$first", "$second"]);
    expect(drained.dropped).toBe(0);
    expect(inbox.size).toBe(0);
    expect(inbox.dropped).toBe(0);
    expect(inbox.drain()).toEqual({ entries: [], dropped: 0 });
  });

  it("drops the oldest entry on overflow and resets the counter on drain", () => {
    const inbox = new Inbox(2);
    inbox.add(entry("$first"));
    inbox.add(entry("$second"));
    inbox.add(entry("$third"));

    expect(inbox.size).toBe(2);
    expect(inbox.dropped).toBe(1);
    const drained = inbox.drain();
    expect(drained.entries.map((item) => item.event_id)).toEqual(["$second", "$third"]);
    expect(drained.dropped).toBe(1);
    expect(inbox.size).toBe(0);
    expect(inbox.dropped).toBe(0);
    expect(inbox.drain()).toEqual({ entries: [], dropped: 0 });

    inbox.add(entry("$fourth"));
    expect(inbox.dropped).toBe(0);
  });

  it("rejects duplicates before and after drain", () => {
    const inbox = new Inbox(2);
    expect(inbox.add(entry("$event"))).toBe(true);
    expect(inbox.has("$event")).toBe(true);
    expect(inbox.add(entry("$event"))).toBe(false);
    expect(inbox.size).toBe(1);

    inbox.drain();
    expect(inbox.has("$event")).toBe(true);
    expect(inbox.add(entry("$event"))).toBe(false);
    expect(inbox.size).toBe(0);
  });

  it("rejects an event ID after its entry was dropped by overflow", () => {
    const inbox = new Inbox(1);
    inbox.add(entry("$first"));
    inbox.add(entry("$second"));

    expect(inbox.add(entry("$first"))).toBe(false);
    expect(inbox.dropped).toBe(1);
    expect(inbox.drain().entries.map((item) => item.event_id)).toEqual(["$second"]);
  });

  it("removes a replied-to event in the specified room", () => {
    const inbox = new Inbox(3);
    inbox.add(entry("$target", { thread_id: "$target-thread" }));
    inbox.add(entry("$bystander", { thread_id: "$bystander-thread" }));
    inbox.add(entry("$other", { room_id: OTHER_ROOM_ID, thread_id: "$other" }));

    const removed = inbox.removeAnswered({
      roomId: ROOM_ID,
      replyTo: "$target",
      threadId: "$sent-thread",
    });

    expect(removed).toBe(1);
    expect(inbox.drain().entries.map((item) => item.event_id)).toEqual([
      "$bystander",
      "$other",
    ]);
  });

  it("preserves unrelated root messages when a reply has no thread ID", () => {
    const inbox = new Inbox(3);
    inbox.add(entry("$target"));
    inbox.add(entry("$bystander"));
    inbox.add(entry("$threaded", { thread_id: "$thread" }));

    expect(inbox.removeAnswered({ roomId: ROOM_ID, replyTo: "$target" })).toBe(1);
    expect(inbox.drain().entries.map((item) => item.event_id)).toEqual([
      "$bystander",
      "$threaded",
    ]);
  });

  it("does not remove a reply target from another room", () => {
    const inbox = new Inbox(2);
    inbox.add(entry("$waiting", { thread_id: "$waiting-thread" }));
    inbox.add(
      entry("$target", { room_id: OTHER_ROOM_ID, thread_id: "$target-thread" }),
    );

    expect(
      inbox.removeAnswered({
        roomId: ROOM_ID,
        replyTo: "$target",
        threadId: "$sent-thread",
      }),
    ).toBe(0);
    expect(inbox.size).toBe(2);
  });

  it("removes every entry in the matching thread and room", () => {
    const inbox = new Inbox(5);
    inbox.add(entry("$first", { thread_id: "$thread" }));
    inbox.add(entry("$second", { thread_id: "$thread" }));
    inbox.add(entry("$other-thread", { thread_id: "$other" }));
    inbox.add(
      entry("$other-room", { room_id: OTHER_ROOM_ID, thread_id: "$thread" }),
    );

    expect(inbox.removeAnswered({ roomId: ROOM_ID, threadId: "$thread" })).toBe(2);
    expect(inbox.drain().entries.map((item) => item.event_id)).toEqual([
      "$other-thread",
      "$other-room",
    ]);
  });

  it("combines reply and thread removal with OR", () => {
    const inbox = new Inbox(4);
    inbox.add(entry("$reply", { thread_id: "$reply-thread" }));
    inbox.add(entry("$thread", { thread_id: "$sent-thread" }));
    inbox.add(entry("$waiting", { thread_id: "$waiting-thread" }));

    expect(
      inbox.removeAnswered({
        roomId: ROOM_ID,
        replyTo: "$reply",
        threadId: "$sent-thread",
      }),
    ).toBe(2);
    expect(inbox.drain().entries.map((item) => item.event_id)).toEqual(["$waiting"]);
  });

  it("does not treat two missing thread IDs as the same thread", () => {
    const inbox = new Inbox(4);
    inbox.add(entry("$first"));
    inbox.add(entry("$second"));
    inbox.add(entry("$threaded", { thread_id: "$thread" }));
    inbox.add(entry("$other-room", { room_id: OTHER_ROOM_ID }));

    expect(inbox.removeAnswered({ roomId: ROOM_ID })).toBe(0);
    expect(inbox.drain().entries.map((item) => item.event_id)).toEqual([
      "$first",
      "$second",
      "$threaded",
      "$other-room",
    ]);
  });

  it("keeps removed event IDs in the duplicate set", () => {
    const inbox = new Inbox(2);
    inbox.add(entry("$event", { thread_id: "$thread" }));
    expect(inbox.removeAnswered({ roomId: ROOM_ID, threadId: "$thread" })).toBe(1);
    expect(inbox.add(entry("$event"))).toBe(false);
  });
});

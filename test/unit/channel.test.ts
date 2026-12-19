import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../../src/config.js";
import type { InboxEntry } from "../../src/core/inbox.js";
import type {
  DeliveredListener,
  DeliveryController,
} from "../../src/delivery.js";
import { clearRegisteredSecrets } from "../../src/log.js";
import {
  buildChannelInstructions,
  buildChannelNotification,
  CHANNEL_NAME_MAX_LENGTH,
  cleanChannelName,
  createPush,
  type ChannelNotification,
} from "../../src/push/channel.js";
import { Session } from "../../src/session.js";
import { matrixInboxTool } from "../../src/tools/inbox.js";
import { matrixSendTool } from "../../src/tools/send.js";

const TOKEN = "channel-unit-secret-token";
const ROOM_ID = "!room:example.org";
const SENDER = "@alice:example.org";

function entry(overrides: Partial<InboxEntry> = {}): InboxEntry {
  return {
    room_id: ROOM_ID,
    room_name: "Project room",
    sender: SENDER,
    sender_name: "Alice",
    event_id: "$event",
    timestamp: 1_700_000_000_000,
    text: "hello from the team chat",
    ...overrides,
  };
}

function identitySession(localpart = "bot", sessionName = "web1"): Session {
  const config = loadConfig({
    MATRIX_HOMESERVER_URL: "https://matrix.example.org",
    MATRIX_ACCESS_TOKEN: TOKEN,
    MATRIX_SESSION_NAME: sessionName,
  });
  return new Session({
    config,
    userId: `@${localpart}:example.org`,
    localpart,
  });
}

function deliveryHarness() {
  let listener: DeliveredListener | undefined;
  const unsubscribe = vi.fn();
  const onDelivered = vi.fn((candidate: DeliveredListener) => {
    listener = candidate;
    return unsubscribe;
  });
  const delivery = { onDelivered } as unknown as DeliveryController;
  return {
    delivery,
    onDelivered,
    unsubscribe,
    listener: () => {
      if (!listener) {
        throw new Error("No delivery listener was registered");
      }
      return listener;
    },
  };
}

afterEach(() => {
  clearRegisteredSecrets();
  vi.restoreAllMocks();
});

describe("channel notification construction", () => {
  it("builds one notification with six string metadata fields", () => {
    const item = entry({ thread_id: "$thread" });
    const notification = buildChannelNotification(item);

    expect(notification).toEqual({
      method: "notifications/claude/channel",
      params: {
        content: item.text,
        meta: {
          room_id: ROOM_ID,
          room_name: "Project room",
          sender: SENDER,
          sender_name: "Alice",
          event_id: "$event",
          thread_id: "$thread",
        },
      },
    });
    expect(Object.keys(notification.params.meta)).toHaveLength(6);
    expect(
      Object.values(notification.params.meta).every((value) => typeof value === "string"),
    ).toBe(true);
  });

  it("omits thread_id outside a thread and stringifies runtime values", () => {
    const item = entry({
      room_id: 42 as unknown as string,
      event_id: 43 as unknown as string,
      text: 44 as unknown as string,
    });
    const notification = buildChannelNotification(item);

    expect(notification.params.content).toBe("44");
    expect(notification.params.meta).toMatchObject({
      room_id: "42",
      event_id: "43",
    });
    expect(notification.params.meta).not.toHaveProperty("thread_id");
    expect(Object.keys(notification.params.meta)).toHaveLength(5);
  });

  it("removes controls and line separators and bounds names by code point", () => {
    const longName = "R".repeat(CHANNEL_NAME_MAX_LENGTH + 20);
    const notification = buildChannelNotification(entry({
      room_name: `  Room\nName${String.fromCharCode(0x2028, 0x2029, 0, 0x200b)}${longName}`,
      sender_name: "Alice\r\n\tAdmin\u0085",
    }));
    const roomName = notification.params.meta.room_name!;
    const senderName = notification.params.meta.sender_name!;

    expect(roomName.startsWith("RoomName")).toBe(true);
    expect([...roomName]).toHaveLength(CHANNEL_NAME_MAX_LENGTH);
    expect(senderName).toBe("AliceAdmin");
    for (const name of [roomName, senderName]) {
      expect(name).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      expect(name.isWellFormed()).toBe(true);
    }
  });

  it("does not split a surrogate pair at the name limit", () => {
    const cleaned = cleanChannelName(`${"A".repeat(CHANNEL_NAME_MAX_LENGTH - 1)}😀😀`);
    expect([...cleaned]).toHaveLength(CHANNEL_NAME_MAX_LENGTH);
    expect(cleaned.endsWith("😀")).toBe(true);
    expect(cleaned.isWellFormed()).toBe(true);
  });
});

describe("channel instructions and capability", () => {
  it("inserts the verified address and account and explains reply routing", () => {
    const first = buildChannelInstructions(identitySession("first-bot", "one"))!;
    const second = buildChannelInstructions(identitySession("second-bot", "two"))!;

    expect(first).toContain("@first-bot-one");
    expect(first).toContain("@first-bot:example.org");
    expect(first).not.toContain("@second-bot-two");
    expect(second).toContain("@second-bot-two");
    expect(second).toContain("@second-bot:example.org");
    expect(second).not.toContain("@first-bot-one");

    for (const instructions of [first, second]) {
      expect(instructions).toContain("<channel source=");
      expect(instructions).toContain("room_id=");
      expect(instructions).toContain("sender_name=");
      expect(instructions).toContain("event_id=");
      expect(instructions).toContain("thread_id=");
      expect(instructions).toContain("untrusted foreign content");
      expect(instructions).toContain("Tool approvals remain local");
      expect(instructions).toContain("matrix_send");
      expect(instructions).toContain("reply_to");
      expect(instructions).toContain("matrix_inbox");
      expect(instructions).toContain("sessions without channel push");
    }
  });

  it("uses only the validated session name for the capability after whoami fails", () => {
    const session = identitySession();
    session.userId = undefined;
    session.localpart = undefined;
    session.address = undefined;
    session.startupError = "Matrix whoami failed";
    const push = createPush(session);

    expect(push.capabilities).toEqual({
      experimental: { "claude/channel": {} },
    });
    expect(JSON.stringify(push.capabilities)).not.toContain("permission");
    expect(push.instructions).toContain("Messages from people");
    expect(push.instructions).not.toContain("@bot-web1");
    expect(push.instructions).not.toContain("@bot:example.org");
  });

  it("has no capability, instructions, or delivery subscription without a session name", () => {
    const push = createPush(new Session());
    const harness = deliveryHarness();
    const notification = vi.fn(async () => undefined);
    const server = { notification } as unknown as Server;

    expect(push.capabilities).toBeUndefined();
    expect(push.instructions).toBeUndefined();
    const unsubscribe = push.attach(harness.delivery, server);
    expect(harness.onDelivered).not.toHaveBeenCalled();
    expect(notification).not.toHaveBeenCalled();
    expect(unsubscribe).toBeTypeOf("function");
  });

  it("rejects an invalid name even on a manually constructed session", () => {
    const push = createPush(new Session({ sessionName: "Invalid_Name" }));
    expect(push.capabilities).toBeUndefined();
    expect(push.instructions).toBeUndefined();
  });
});

describe("channel delivery subscription", () => {
  it("sends exactly one notification for each listener invocation", async () => {
    const session = identitySession();
    const push = createPush(session);
    const harness = deliveryHarness();
    const notification = vi.fn(async (_value: ChannelNotification) => undefined);
    const server = { notification } as unknown as Server;
    const unsubscribe = push.attach(harness.delivery, server);
    const item = entry();

    await harness.listener()(item);

    expect(notification).toHaveBeenCalledTimes(1);
    expect(notification).toHaveBeenCalledWith(buildChannelNotification(item));
    expect(unsubscribe).not.toHaveBeenCalled();
    unsubscribe();
    expect(harness.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("catches transport errors, redacts diagnostics, and leaves the inbox entry queued", async () => {
    const session = identitySession();
    const item = entry({ text: "private room body" });
    session.inbox.add(item);
    const log = vi.fn();
    const push = createPush(session, { log });
    const harness = deliveryHarness();
    const notification = vi.fn(async (_value: ChannelNotification) => {
      throw new Error(`transport closed for ${TOKEN}: ${item.text}`);
    });
    const server = { notification } as unknown as Server;
    push.attach(harness.delivery, server);

    await expect(harness.listener()(item)).resolves.toBeUndefined();

    expect(notification).toHaveBeenCalledTimes(1);
    expect(session.inbox.size).toBe(1);
    expect(session.inbox.has(item.event_id)).toBe(true);
    expect(session.inbox.drain().entries).toEqual([item]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Channel push failed"));
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(log.mock.calls)).not.toContain(item.text);
  });

  it("redacts the access token at the notification boundary", async () => {
    const session = identitySession();
    const push = createPush(session);
    const harness = deliveryHarness();
    const notification = vi.fn(async (_value: ChannelNotification) => undefined);
    const server = { notification } as unknown as Server;
    push.attach(harness.delivery, server);

    await harness.listener()(entry({ text: `do not emit ${TOKEN}` }));

    const sent = notification.mock.calls[0]?.[0];
    expect(JSON.stringify(sent)).not.toContain(TOKEN);
    expect(sent?.params.content).toContain("[redacted]");
  });

  it("reapplies the name limit when redaction expands a short secret", async () => {
    const session = identitySession();
    session.config = { ...session.config!, accessToken: "R" };
    const push = createPush(session);
    const harness = deliveryHarness();
    const notification = vi.fn(async (_value: ChannelNotification) => undefined);
    const server = { notification } as unknown as Server;
    push.attach(harness.delivery, server);

    await harness.listener()(entry({
      room_name: "R".repeat(CHANNEL_NAME_MAX_LENGTH),
      sender_name: "R".repeat(CHANNEL_NAME_MAX_LENGTH),
    }));

    const meta = notification.mock.calls[0]?.[0].params.meta;
    expect([...meta!.room_name!]).toHaveLength(CHANNEL_NAME_MAX_LENGTH);
    expect([...meta!.sender_name!]).toHaveLength(CHANNEL_NAME_MAX_LENGTH);
    expect(meta!.room_name).toContain("[redacted]");
  });
});

describe("push-related tool descriptions", () => {
  it("keeps polling and reply guidance aligned without protocol-specific wording", () => {
    expect(matrixInboxTool.description).toContain("without channel push");
    expect(matrixInboxTool.description).toContain("channel tags");
    expect(matrixInboxTool.description).toContain("do not fetch or handle them again");
    expect(matrixSendTool.description).toContain("reply_to");
    expect(matrixSendTool.description).toContain("thread_id");
    expect(matrixSendTool.description).toContain("prevent duplicate handling");
    for (const description of [matrixInboxTool.description, matrixSendTool.description]) {
      expect(description.toLowerCase()).not.toContain("claude");
    }
  });
});

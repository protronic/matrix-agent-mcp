import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_TEXT_LENGTH } from "../../src/core/message-content.js";
import {
  DEFAULT_READ_LIMIT,
  MAX_READ_LIMIT,
  matrixReadInputSchema,
  normalizeReadLimit,
} from "../../src/tools/read.js";
import { eventIdSchema, roomIdSchema } from "../../src/tools/room-id.js";
import { matrixSendInputSchema } from "../../src/tools/send.js";

describe("room tool input schemas", () => {
  it("accepts room IDs and explains that aliases need matrix_rooms", () => {
    expect(roomIdSchema.safeParse("!room:test").success).toBe(true);
    const alias = roomIdSchema.safeParse("#room:test");
    expect(alias.success).toBe(false);
    if (alias.success) {
      throw new Error("Expected the alias to be rejected");
    }
    const messages = alias.error.issues.map((issue) => issue.message).join(" ");
    expect(messages).toContain("matrix_rooms");
    expect(messages).toContain("'!'");
    expect(roomIdSchema.safeParse("room:test").success).toBe(false);
    expect(roomIdSchema.safeParse("!").success).toBe(false);
    expect(roomIdSchema.safeParse("!room\nforge:test").success).toBe(false);
  });

  it("requires event IDs to begin with $", () => {
    expect(eventIdSchema.safeParse("$event").success).toBe(true);
    expect(eventIdSchema.safeParse("event").success).toBe(false);
    expect(eventIdSchema.safeParse("$").success).toBe(false);
  });

  it("defaults read limit, caps large values in the handler, and validates input", () => {
    const defaulted = matrixReadInputSchema.parse({ room_id: "!room:test" });
    expect(defaulted.limit).toBe(DEFAULT_READ_LIMIT);
    expect(normalizeReadLimit(defaulted.limit)).toBe(20);
    expect(normalizeReadLimit(500)).toBe(MAX_READ_LIMIT);
    expect(matrixReadInputSchema.parse({ room_id: "!room:test", limit: 500 }).limit).toBe(500);
    expect(matrixReadInputSchema.safeParse({ room_id: "!room:test", limit: 0 }).success).toBe(false);
    expect(matrixReadInputSchema.safeParse({ room_id: "!room:test", limit: 1.5 }).success).toBe(false);
    expect(matrixReadInputSchema.safeParse({ room_id: "!room:test", before: " " }).success).toBe(false);
    expect(matrixReadInputSchema.safeParse({ room_id: "!room:test", extra: true }).success).toBe(false);
  });

  it("leaves message length enforcement to buildMessageContent", () => {
    const tooLong = "x".repeat(DEFAULT_MAX_TEXT_LENGTH + 1);
    expect(matrixSendInputSchema.safeParse({ room_id: "!room:test", text: tooLong }).success).toBe(true);
    expect(matrixSendInputSchema.safeParse({ room_id: "!room:test", text: " " }).success).toBe(false);
    expect(matrixSendInputSchema.safeParse({
      room_id: "!room:test",
      text: "hello",
      reply_to: "not-an-event",
    }).success).toBe(false);
  });
});

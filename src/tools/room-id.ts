import * as z from "zod";

const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** A room ID, deliberately without alias resolution. */
export const roomIdSchema = z
  .string()
  .min(2, "room_id must be a Matrix room ID beginning with '!'")
  .max(1024, "room_id is too long")
  .superRefine((value, context) => {
    if (value.startsWith("#")) {
      context.addIssue({
        code: "custom",
        message:
          "Room aliases beginning with '#' are not resolved. Use a room ID beginning with '!'; matrix_rooms lists the available IDs.",
      });
      return;
    }
    if (!value.startsWith("!") || value.slice(1).trim().length === 0) {
      context.addIssue({
        code: "custom",
        message:
          "room_id must be a Matrix room ID beginning with '!'. Use matrix_rooms to list room IDs; aliases are not resolved.",
      });
    }
    if (CONTROL_CHARACTERS.test(value)) {
      context.addIssue({
        code: "custom",
        message: "room_id must not contain line breaks or control characters",
      });
    }
  })
  .describe("Matrix room ID beginning with '!' (not a '#' room alias)");

/** An event ID used by reply_to and thread_id. */
export const eventIdSchema = z
  .string()
  .min(2, "Event ID must be a Matrix event ID beginning with '$'")
  .max(2048, "Event ID is too long")
  .superRefine((value, context) => {
    if (!value.startsWith("$") || value.slice(1).trim().length === 0) {
      context.addIssue({
        code: "custom",
        message: "Event ID must begin with '$'",
      });
    }
    if (CONTROL_CHARACTERS.test(value)) {
      context.addIssue({
        code: "custom",
        message: "Event ID must not contain line breaks or control characters",
      });
    }
  })
  .describe("Matrix event ID beginning with '$'");

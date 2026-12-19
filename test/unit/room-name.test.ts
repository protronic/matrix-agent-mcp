import { describe, expect, it } from "vitest";
import {
  computeRoomName,
  type RoomNameInput,
} from "../../src/core/room-name.js";

const ROOM_ID = "!room:example.org";

describe("computeRoomName", () => {
  it("prefers a non-empty trimmed m.room.name over every other source", () => {
    expect(
      computeRoomName({
        roomId: ROOM_ID,
        name: { name: "  Project room  " },
        canonicalAlias: { alias: "#project:example.org" },
        members: { "@alice:example.org": { display_name: "Alice" } },
      }),
    ).toBe("Project room");
  });

  it("falls back to the canonical alias and ignores alternative aliases", () => {
    expect(
      computeRoomName({
        roomId: ROOM_ID,
        name: { name: " " },
        canonicalAlias: {
          alias: " #project:example.org ",
          alt_aliases: ["#other:example.org"],
        },
      }),
    ).toBe("#project:example.org");

    expect(
      computeRoomName({
        roomId: ROOM_ID,
        canonicalAlias: { alias: "", alt_aliases: ["#other:example.org"] },
      }),
    ).toBe(ROOM_ID);
  });

  it("sorts other members by display name and excludes the own account", () => {
    expect(
      computeRoomName({
        roomId: ROOM_ID,
        members: {
          "@bob:example.org": { display_name: "Bob" },
          "@me:example.org": { display_name: "Aaron" },
          "@alice:example.org": { display_name: " Alice " },
        },
        ownUserId: "@me:example.org",
      }),
    ).toBe("Alice and Bob");
  });

  it("uses the Matrix ID when a display name is missing or blank", () => {
    expect(
      computeRoomName({
        roomId: ROOM_ID,
        members: { "@alice:example.org": { display_name: null } },
      }),
    ).toBe("@alice:example.org");

    expect(
      computeRoomName({
        roomId: ROOM_ID,
        members: { "@bob:example.org": { display_name: "  " } },
      }),
    ).toBe("@bob:example.org");
  });

  it("shortens larger member lists with a deterministic remaining count", () => {
    expect(
      computeRoomName({
        roomId: ROOM_ID,
        members: {
          "@erin:example.org": { display_name: "Erin" },
          "@dave:example.org": { display_name: "Dave" },
          "@carol:example.org": { display_name: "Carol" },
          "@bob:example.org": { display_name: "Bob" },
          "@alice:example.org": { display_name: "Alice" },
          "@me:example.org": { display_name: "Aaron" },
        },
        ownUserId: "@me:example.org",
      }),
    ).toBe("Alice, Bob and 3 others");
  });

  it("uses singular wording when one member is omitted", () => {
    expect(
      computeRoomName({
        roomId: ROOM_ID,
        members: {
          "@carol:example.org": { display_name: "Carol" },
          "@alice:example.org": { display_name: "Alice" },
          "@bob:example.org": { display_name: "Bob" },
        },
      }),
    ).toBe("Alice, Bob and 1 other");
  });

  it("falls back to the room ID when there are no other members", () => {
    expect(computeRoomName({ roomId: ROOM_ID })).toBe(ROOM_ID);
    expect(computeRoomName({ roomId: ROOM_ID, members: {} })).toBe(ROOM_ID);
    expect(
      computeRoomName({
        roomId: ROOM_ID,
        members: { "@me:example.org": { display_name: "Me" } },
        ownUserId: "@me:example.org",
      }),
    ).toBe(ROOM_ID);
  });

  it("ignores empty and malformed values without throwing", () => {
    const inputs = [
      {
        roomId: ROOM_ID,
        name: { name: 42 },
        canonicalAlias: { alias: false },
        members: null,
      },
      {
        roomId: ROOM_ID,
        name: [],
        canonicalAlias: { alias: " " },
        members: [],
      },
      {
        roomId: ROOM_ID,
        name: null,
        canonicalAlias: { alt_aliases: ["#other:example.org"] },
        members: {},
      },
      {
        roomId: ROOM_ID,
        name: { name: "" },
        canonicalAlias: null,
        members: { "@alice:example.org": null },
      },
    ] as unknown as RoomNameInput[];

    expect(() => inputs.map((input) => computeRoomName(input))).not.toThrow();
    expect(inputs.map((input) => computeRoomName(input))).toEqual([
      ROOM_ID,
      ROOM_ID,
      ROOM_ID,
      "@alice:example.org",
    ]);
  });
});

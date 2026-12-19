import { describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "../../src/matrix/types.js";
import { Session } from "../../src/session.js";
import { displayNamesOf, loadRoomDetails } from "../../src/tools/room-details.js";

describe("shared room details", () => {
  it("uses the session cache for names and display names", async () => {
    const roomState = vi.fn(async (_roomId: string, type: string) =>
      type === "m.room.name" ? { name: "Cached room" } : null,
    );
    const joinedMembers = vi.fn(async () => ({
      joined: {
        "@alice:test": { display_name: "Alice" },
        "@bot:test": { display_name: null },
      },
    }));
    const client = { roomState, joinedMembers } as unknown as MatrixClient;
    const session = new Session();
    const signal = new AbortController().signal;

    const first = await loadRoomDetails(session, client, "@bot:test", "!room:test", signal);
    const second = await loadRoomDetails(session, client, "@bot:test", "!room:test", signal);

    expect(first.name).toBe("Cached room");
    expect(second).toEqual(first);
    expect(roomState).toHaveBeenCalledTimes(2);
    expect(joinedMembers).toHaveBeenCalledTimes(1);
    expect(displayNamesOf(second)).toEqual({
      "@alice:test": "Alice",
      "@bot:test": null,
    });
  });
});

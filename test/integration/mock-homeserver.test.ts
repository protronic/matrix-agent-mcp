import { request as httpRequest } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MatrixEvent } from "../../src/matrix/types.js";
import {
  startMockHomeserver,
  type MockHomeserver,
} from "../mock-homeserver/index.js";

const ALICE = "@alice:mock.test";
const BOB = "@bob:mock.test";
const TOKEN = "alice-test-token";
const BOB_TOKEN = "bob-test-token";
const SECOND_ALICE_TOKEN = "alice-second-test-token";
const API_PREFIX = "/_matrix/client/v3";

interface MessagePage {
  start: string;
  end?: string;
  chunk: MatrixEvent[];
}

interface SyncStrippedEvent {
  type: string;
  state_key: string;
  sender: string;
  content: Record<string, unknown>;
}

interface SyncRoom {
  timeline: {
    events: MatrixEvent[];
    limited: boolean;
    prev_batch: string;
  };
  state: { events: MatrixEvent[] };
}

interface SyncPage {
  next_batch: string;
  rooms: {
    join: Record<string, SyncRoom>;
    invite: Record<string, { invite_state: { events: SyncStrippedEvent[] } }>;
    leave: Record<string, SyncRoom>;
  };
}

let homeserver: MockHomeserver;
let roomId: string;

beforeEach(async () => {
  homeserver = await startMockHomeserver();
  homeserver.addUser(ALICE, TOKEN, "Alice");
  homeserver.addUser(BOB, BOB_TOKEN, "Bob");
  roomId = homeserver.createRoom({
    roomId: "!room:mock.test",
    name: "Test room",
    alias: "#test:mock.test",
    members: [ALICE],
  });
});

afterEach(async () => {
  await homeserver.close();
});

function api(path: string): string {
  return `${homeserver.baseUrl}${API_PREFIX}${path}`;
}

function auth(token = TOKEN): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function json(response: Response): Promise<unknown> {
  return await response.json() as unknown;
}

async function messages(
  room: string,
  params: Record<string, string> = {},
  token = TOKEN,
): Promise<{ response: Response; body: MessagePage }> {
  const query = new URLSearchParams(params).toString();
  const response = await fetch(api(`/rooms/${encodeURIComponent(room)}/messages${query ? `?${query}` : ""}`), {
    headers: auth(token),
  });
  return { response, body: await response.json() as MessagePage };
}

async function syncRequest(
  params: Record<string, string> = {},
  token = TOKEN,
): Promise<{ response: Response; body: SyncPage }> {
  const query = new URLSearchParams(params).toString();
  const response = await fetch(api(`/sync${query ? `?${query}` : ""}`), {
    headers: auth(token),
  });
  return { response, body: await response.json() as SyncPage };
}

function joinedRoom(body: SyncPage, id = roomId): SyncRoom {
  const room = body.rooms.join[id];
  if (room === undefined) {
    throw new Error(`Missing joined room in sync response: ${id}`);
  }
  return room;
}

function invitedRoom(
  body: SyncPage,
  id = roomId,
): SyncPage["rooms"]["invite"][string] {
  const room = body.rooms.invite[id];
  if (room === undefined) {
    throw new Error(`Missing invited room in sync response: ${id}`);
  }
  return room;
}

function leftRoom(body: SyncPage, id = roomId): SyncRoom {
  const room = body.rooms.leave[id];
  if (room === undefined) {
    throw new Error(`Missing left room in sync response: ${id}`);
  }
  return room;
}

async function collectMessages(
  room: string,
  dir: "b" | "f",
  limit = 2,
): Promise<MessagePage[]> {
  const pages: MessagePage[] = [];
  let from: string | undefined;
  do {
    const { response, body } = await messages(room, {
      dir,
      limit: String(limit),
      ...(from === undefined ? {} : { from }),
    });
    expect(response.status).toBe(200);
    pages.push(body);
    from = body.end;
    if (pages.length > 100) {
      throw new Error("Pagination did not terminate.");
    }
  } while (from !== undefined);
  return pages;
}

describe("mock homeserver endpoints", () => {
  it("answers whoami and joined_rooms for the authenticated user", async () => {
    const whoami = await fetch(api("/account/whoami"), { headers: auth() });
    expect(whoami.status).toBe(200);
    expect(await json(whoami)).toEqual({
      user_id: ALICE,
      device_id: expect.any(String),
    });

    const otherRoom = homeserver.createRoom({ members: [BOB] });
    const joined = await fetch(api("/joined_rooms"), { headers: auth() });
    expect(joined.status).toBe(200);
    expect(await json(joined)).toEqual({ joined_rooms: [roomId] });
    expect(otherRoom).not.toBe(roomId);

    homeserver.addUser(ALICE, SECOND_ALICE_TOKEN);
    const secondToken = await fetch(api("/account/whoami"), {
      headers: auth(SECOND_ALICE_TOKEN),
    });
    expect(await json(secondToken)).toMatchObject({ user_id: ALICE });
  });

  it("returns state content for empty and non-empty state keys", async () => {
    for (const suffix of ["m.room.name", "m.room.name/"]) {
      const response = await fetch(
        api(`/rooms/${encodeURIComponent(roomId)}/state/${suffix}`),
        { headers: auth() },
      );
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({ name: "Test room" });
    }

    const type = "com.example:state/type";
    const stateKey = "key /?";
    homeserver.setState(roomId, type, stateKey, { value: 42 }, ALICE);
    const response = await fetch(
      api(
        `/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(type)}/${encodeURIComponent(stateKey)}`,
      ),
      { headers: auth() },
    );
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ value: 42 });

    const eventResponse = await fetch(
      api(
        `/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(type)}/${encodeURIComponent(stateKey)}?format=event`,
      ),
      { headers: auth() },
    );
    expect(await json(eventResponse)).toMatchObject({
      type,
      state_key: stateKey,
      content: { value: 42 },
    });
  });

  it("exposes canonical aliases and records arbitrary timeline events", async () => {
    const aliasResponse = await fetch(
      api(`/rooms/${encodeURIComponent(roomId)}/state/m.room.canonical_alias/`),
      { headers: auth() },
    );
    expect(aliasResponse.status).toBe(200);
    expect(await json(aliasResponse)).toEqual({ alias: "#test:mock.test" });

    const encrypted = homeserver.postEvent(roomId, "m.room.encrypted", ALICE, {
      algorithm: "m.megolm.v1.aes-sha2",
      ciphertext: "secret",
    });
    expect(encrypted).toMatchObject({
      type: "m.room.encrypted",
      sender: ALICE,
      content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "secret" },
    });
    expect(homeserver.events(roomId).find((event) => event.event_id === encrypted.event_id))
      .toEqual(encrypted);
  });

  it("lists joined members with their display names", async () => {
    homeserver.addMember(roomId, BOB, "Bob in this room");
    const response = await fetch(
      api(`/rooms/${encodeURIComponent(roomId)}/joined_members`),
      { headers: auth() },
    );
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({
      joined: {
        [ALICE]: { display_name: "Alice" },
        [BOB]: { display_name: "Bob in this room" },
      },
    });
  });

  it("gets one event and sends an event", async () => {
    const posted = homeserver.postMessage(roomId, ALICE, "hello");
    const getResponse = await fetch(
      api(`/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(posted.event_id)}`),
      { headers: auth() },
    );
    expect(getResponse.status).toBe(200);
    expect(await json(getResponse)).toMatchObject({
      event_id: posted.event_id,
      room_id: roomId,
      sender: ALICE,
      type: "m.room.message",
      content: { msgtype: "m.text", body: "hello" },
    });

    const sendResponse = await fetch(
      api(`/rooms/${encodeURIComponent(roomId)}/send/m.room.message/txn-happy`),
      {
        method: "PUT",
        headers: { ...auth(), "Content-Type": "application/json" },
        body: JSON.stringify({ msgtype: "m.text", body: "sent" }),
      },
    );
    expect(sendResponse.status).toBe(200);
    const sent = await json(sendResponse) as { event_id: string };
    expect(sent.event_id).toMatch(/^\$/);
    expect(homeserver.events(roomId).some((event) =>
      event.event_id === sent.event_id && event.content.body === "sent"
    )).toBe(true);
  });

  it("joins by invitation and alias, and consumes the invitation", async () => {
    homeserver.invite(roomId, ALICE, BOB);
    const joinResponse = await fetch(api(`/join/${encodeURIComponent("#test:mock.test")}`), {
      method: "POST",
      headers: { ...auth(BOB_TOKEN), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(joinResponse.status).toBe(200);
    expect(await json(joinResponse)).toEqual({ room_id: roomId });
    expect(homeserver.events(roomId).some((event) =>
      event.type === "m.room.member" &&
      event.state_key === BOB &&
      event.content.membership === "join"
    )).toBe(true);

    homeserver.removeMember(roomId, BOB);
    const rejoined = await fetch(api(`/join/${encodeURIComponent(roomId)}`), {
      method: "POST",
      headers: { ...auth(BOB_TOKEN), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(rejoined.status).toBe(403);
    expect(await json(rejoined)).toMatchObject({ errcode: "M_FORBIDDEN" });
  });

  it("joins a public room through the room join endpoint", async () => {
    const publicRoom = homeserver.createRoom({ public: true });
    const response = await fetch(
      api(`/rooms/${encodeURIComponent(publicRoom)}/join`),
      {
        method: "POST",
        headers: { ...auth(BOB_TOKEN), "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ room_id: publicRoom });
    const joined = await fetch(api("/joined_rooms"), { headers: auth(BOB_TOKEN) });
    expect(await json(joined)).toEqual({ joined_rooms: [publicRoom] });
  });

  it("refuses a private room join without an invitation", async () => {
    const response = await fetch(api(`/join/${encodeURIComponent(roomId)}`), {
      method: "POST",
      headers: { ...auth(BOB_TOKEN), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(403);
    expect(await json(response)).toMatchObject({
      errcode: "M_FORBIDDEN",
      error: expect.any(String),
    });
  });
});

describe("mock homeserver errors and authentication", () => {
  it("rejects missing, wrong, and query-string tokens", async () => {
    const missing = await fetch(api("/account/whoami"));
    expect(missing.status).toBe(401);
    expect(await json(missing)).toMatchObject({ errcode: "M_MISSING_TOKEN" });

    const wrong = await fetch(api("/account/whoami"), { headers: auth("wrong-token") });
    expect(wrong.status).toBe(401);
    expect(await json(wrong)).toMatchObject({ errcode: "M_UNKNOWN_TOKEN" });

    const queryOnly = await fetch(api(`/account/whoami?access_token=${encodeURIComponent(TOKEN)}`));
    expect(queryOnly.status).toBe(401);
    expect(await json(queryOnly)).toMatchObject({ errcode: "M_MISSING_TOKEN" });
    expect(homeserver.requests.at(-1)?.query.access_token).toBe(TOKEN);
  });

  it("checks unknown rooms before membership and returns 403 for non-members", async () => {
    const unknown = await fetch(
      api(`/rooms/${encodeURIComponent("!missing:mock.test")}/joined_members`),
      { headers: auth(BOB_TOKEN) },
    );
    expect(unknown.status).toBe(404);
    expect(await json(unknown)).toMatchObject({ errcode: "M_NOT_FOUND" });

    const nonMember = await fetch(
      api(`/rooms/${encodeURIComponent(roomId)}/joined_members`),
      { headers: auth(BOB_TOKEN) },
    );
    expect(nonMember.status).toBe(403);
    expect(await json(nonMember)).toMatchObject({ errcode: "M_FORBIDDEN" });
  });

  it("returns 404 for unset state and unknown events", async () => {
    const unset = await fetch(
      api(`/rooms/${encodeURIComponent(roomId)}/state/com.example.unset/`),
      { headers: auth() },
    );
    expect(unset.status).toBe(404);
    expect(await json(unset)).toMatchObject({ errcode: "M_NOT_FOUND" });

    const unknownEvent = await fetch(
      api(`/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent("$missing")}`),
      { headers: auth() },
    );
    expect(unknownEvent.status).toBe(404);
    expect(await json(unknownEvent)).toMatchObject({ errcode: "M_NOT_FOUND" });
  });

  it("answers unknown endpoints with M_UNRECOGNIZED", async () => {
    const response = await fetch(api("/not-an-endpoint"), { headers: auth() });
    expect(response.status).toBe(404);
    expect(await json(response)).toMatchObject({ errcode: "M_UNRECOGNIZED" });
  });

  it("throws clear helper errors for unknown room ids", () => {
    expect(() => homeserver.events("!missing:mock.test")).toThrow(/Unknown mock room id/);
    expect(() => homeserver.postMessage("!missing:mock.test", ALICE, "x")).toThrow(/Unknown mock room id/);
  });
});

describe("mock homeserver pagination", () => {
  it("paginates backwards over several pages, newest first", async () => {
    for (let index = 0; index < 5; index += 1) {
      homeserver.postMessage(roomId, ALICE, `message-${index}`);
    }
    const expected = homeserver.events(roomId).map((event) => event.event_id).reverse();
    const pages = await collectMessages(roomId, "b", 2);

    expect(pages.length).toBeGreaterThan(2);
    expect(pages.flatMap((page) => page.chunk.map((event) => event.event_id))).toEqual(expected);
    expect(pages.at(-1)?.end).toBeUndefined();
    for (let index = 1; index < pages.length; index += 1) {
      expect(pages[index]?.start).toBe(pages[index - 1]?.end);
    }
    const positions = pages.map((page) => Number(page.end)).filter((position) => Number.isFinite(position));
    for (let index = 1; index < positions.length; index += 1) {
      expect(positions[index]).toBeLessThan(positions[index - 1] ?? 0);
    }
  });

  it("paginates forwards over several pages, oldest first", async () => {
    for (let index = 0; index < 5; index += 1) {
      homeserver.postMessage(roomId, ALICE, `message-${index}`);
    }
    const expected = homeserver.events(roomId).map((event) => event.event_id);
    const pages = await collectMessages(roomId, "f", 2);

    expect(pages.length).toBeGreaterThan(2);
    expect(pages[0]?.start).toBe("0");
    expect(pages.flatMap((page) => page.chunk.map((event) => event.event_id))).toEqual(expected);
    expect(pages.at(-1)?.end).toBeUndefined();
    for (let index = 1; index < pages.length; index += 1) {
      expect(pages[index]?.start).toBe(pages[index - 1]?.end);
    }
    const positions = pages.map((page) => Number(page.end)).filter((position) => Number.isFinite(position));
    for (let index = 1; index < positions.length; index += 1) {
      expect(positions[index]).toBeGreaterThan(positions[index - 1] ?? 0);
    }
  });

  it("uses limit 10 and treats a missing dir as backwards", async () => {
    for (let index = 0; index < 12; index += 1) {
      homeserver.postMessage(roomId, ALICE, `message-${index}`);
    }
    const expected = homeserver.events(roomId).map((event) => event.event_id);
    const defaultPage = await messages(roomId);
    expect(defaultPage.response.status).toBe(200);
    expect(defaultPage.body.chunk).toHaveLength(10);
    expect(defaultPage.body.chunk.map((event) => event.event_id)).toEqual(expected.slice(-10).reverse());

    const explicitBackwards = await messages(roomId, { dir: "b" });
    expect(explicitBackwards.body).toEqual(defaultPage.body);
  });

  it("uses one global position stream across rooms", async () => {
    const firstRoom = homeserver.createRoom({ members: [ALICE] });
    const secondRoom = homeserver.createRoom({ members: [ALICE] });
    const first = homeserver.postMessage(firstRoom, ALICE, "first");
    homeserver.postMessage(secondRoom, ALICE, "other room");
    const second = homeserver.postMessage(firstRoom, ALICE, "second");
    homeserver.postMessage(firstRoom, ALICE, "third");

    const pages = await collectMessages(firstRoom, "f", 1);
    const positionOf = (eventId: string): number => {
      const page = pages.find((candidate) => candidate.chunk[0]?.event_id === eventId);
      expect(page?.end).toBeDefined();
      return Number(page?.end);
    };
    expect(positionOf(second.event_id)).toBeGreaterThan(positionOf(first.event_id) + 1);
  });
});

describe("mock homeserver transactions and failures", () => {
  it("is idempotent per token and transaction id", async () => {
    const path = api(`/rooms/${encodeURIComponent(roomId)}/send/m.room.message/txn-idempotent`);
    const send = (token: string, body: string) => fetch(path, {
      method: "PUT",
      headers: { ...auth(token), "Content-Type": "application/json" },
      body: JSON.stringify({ msgtype: "m.text", body }),
    });

    const first = await send(TOKEN, "one");
    const duplicate = await send(TOKEN, "changed");
    expect(first.status).toBe(200);
    expect(duplicate.status).toBe(200);
    const firstBody = await json(first);
    expect(await json(duplicate)).toEqual(firstBody);
    expect(homeserver.events(roomId).filter((event) => event.content.body === "one")).toHaveLength(1);
    expect(homeserver.events(roomId).some((event) => event.content.body === "changed")).toBe(false);

    homeserver.addUser(ALICE, SECOND_ALICE_TOKEN);
    const otherToken = await send(SECOND_ALICE_TOKEN, "other token");
    expect(otherToken.status).toBe(200);
    expect(await json(otherToken)).not.toEqual(firstBody);
  });

  it("injects default and custom forced failures only once by default", async () => {
    homeserver.failNext({ status: 500, error: "temporary failure" });
    const failed = await fetch(api("/account/whoami"), { headers: auth() });
    expect(failed.status).toBe(500);
    expect(await json(failed)).toEqual({ errcode: "M_UNKNOWN", error: "temporary failure" });
    const recovered = await fetch(api("/account/whoami"), { headers: auth() });
    expect(recovered.status).toBe(200);

    homeserver.failNext({ status: 401 });
    const unauthorized = await fetch(api("/account/whoami"), { headers: auth() });
    expect(unauthorized.status).toBe(401);
    expect(await json(unauthorized)).toMatchObject({ errcode: "M_UNKNOWN_TOKEN" });
  });

  it("destroys the socket for a close failure and records the request", async () => {
    homeserver.failNext("close");
    await expect(fetch(api("/account/whoami"), { headers: auth() })).rejects.toThrow();
    expect(homeserver.requests.at(-1)?.path).toBe(`${API_PREFIX}/account/whoami`);
    const recovered = await fetch(api("/account/whoami"), { headers: auth() });
    expect(recovered.status).toBe(200);
  });

  it("supports times, match, and clearFailures", async () => {
    homeserver.failNext(
      { status: 500 },
      { times: 2, match: ({ method, path }) => method === "GET" && path.endsWith("/joined_rooms") },
    );
    const nonMatching = await fetch(api("/account/whoami"), { headers: auth() });
    expect(nonMatching.status).toBe(200);
    for (let index = 0; index < 2; index += 1) {
      const failed = await fetch(api("/joined_rooms"), { headers: auth() });
      expect(failed.status).toBe(500);
    }
    const recovered = await fetch(api("/joined_rooms"), { headers: auth() });
    expect(recovered.status).toBe(200);

    homeserver.failNext({ status: 500 }, { times: 2 });
    homeserver.clearFailures();
    const cleared = await fetch(api("/account/whoami"), { headers: auth() });
    expect(cleared.status).toBe(200);
  });

  it("records method, raw URL, query, headers, and JSON body", async () => {
    homeserver.clearRequests();
    const target = `${API_PREFIX}/account/whoami?foo=bar%20baz`;
    const response = await fetch(`${homeserver.baseUrl}${target}`, {
      headers: { ...auth(), "X-Mock-Test": "present" },
    });
    expect(response.status).toBe(200);
    const recorded = homeserver.requests[0];
    expect(recorded).toMatchObject({
      method: "GET",
      url: target,
      path: `${API_PREFIX}/account/whoami`,
      query: { foo: "bar baz" },
      body: undefined,
    });
    expect(recorded?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(recorded?.headers["x-mock-test"]).toBe("present");

    await fetch(api(`/rooms/${encodeURIComponent(roomId)}/send/m.room.message/txn-recorded`), {
      method: "PUT",
      headers: { ...auth(), "Content-Type": "application/json" },
      body: JSON.stringify({ msgtype: "m.text", body: "recorded" }),
    });
    expect(homeserver.requests.at(-1)?.body).toEqual({ msgtype: "m.text", body: "recorded" });
  });

  it("close() resolves while a request body is still pending", async () => {
    const pending = httpRequest(api("/account/whoami"), {
      method: "POST",
      headers: { ...auth(), "Content-Length": "100" },
    });
    pending.on("error", () => undefined);
    pending.write("{");
    await vi.waitFor(() => {
      expect(homeserver.requests).toHaveLength(1);
    });

    await expect(homeserver.close()).resolves.toBeUndefined();
    pending.destroy();
  });
});

describe("mock homeserver sync responses and filters", () => {
  it("returns initial joined timelines and stripped invite state", async () => {
    const message = homeserver.postMessage(roomId, ALICE, "hello");
    homeserver.invite(roomId, ALICE, BOB);

    const alice = await syncRequest({
      filter: JSON.stringify({
        room: {
          timeline: { types: ["m.room.message"] },
          state: { types: ["m.room.name", "m.room.member"] },
        },
      }),
    });
    expect(alice.response.status).toBe(200);
    expect(alice.body.next_batch).toMatch(/^s\d+$/);
    const joined = joinedRoom(alice.body);
    expect(joined.timeline.events.map((event) => event.event_id)).toEqual([message.event_id]);
    expect(joined.timeline.limited).toBe(false);
    expect(joined.timeline.prev_batch).toEqual(expect.any(String));
    expect(joined.state.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "m.room.name", content: { name: "Test room" } }),
    ]));
    for (const event of [...joined.timeline.events, ...joined.state.events]) {
      expect(event).not.toHaveProperty("room_id");
    }

    const bob = await syncRequest({}, BOB_TOKEN);
    expect(bob.response.status).toBe(200);
    expect(bob.body.rooms.join).toEqual({});
    const invite = invitedRoom(bob.body).invite_state.events;
    const ownMember = invite.find((event) =>
      event.type === "m.room.member" && event.state_key === BOB
    );
    expect(ownMember).toMatchObject({
      type: "m.room.member",
      state_key: BOB,
      sender: ALICE,
      content: { membership: "invite" },
    });
    expect(Object.keys(ownMember ?? {}).sort()).toEqual([
      "content",
      "sender",
      "state_key",
      "type",
    ]);
    expect(ownMember).not.toHaveProperty("event_id");
    expect(ownMember).not.toHaveProperty("origin_server_ts");
    expect(ownMember).not.toHaveProperty("room_id");
    expect(invite).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "m.room.name", state_key: "" }),
      expect.objectContaining({
        type: "m.room.join_rules",
        state_key: "",
        content: { join_rule: "invite" },
      }),
    ]));
  });

  it("returns only events after since", async () => {
    const filter = JSON.stringify({
      room: { timeline: { types: ["m.room.message"] }, state: { types: [] } },
    });
    const before = homeserver.postMessage(roomId, ALICE, "before");
    const initial = await syncRequest({ filter });
    expect(joinedRoom(initial.body).timeline.events.map((event) => event.event_id))
      .toEqual([before.event_id]);

    const after = homeserver.postMessage(roomId, ALICE, "after");
    const delta = await syncRequest({ since: initial.body.next_batch, filter });
    expect(delta.response.status).toBe(200);
    expect(delta.body.next_batch).not.toBe(initial.body.next_batch);
    expect(joinedRoom(delta.body).timeline.events.map((event) => event.event_id))
      .toEqual([after.event_id]);
    expect(joinedRoom(delta.body).state.events).toEqual([]);
  });

  it("applies exact timeline types, trailing wildcards, and not_types", async () => {
    const message = homeserver.postMessage(roomId, ALICE, "plain");
    const encrypted = homeserver.postEvent(roomId, "m.room.encrypted", ALICE, {
      algorithm: "m.megolm.v1.aes-sha2",
      ciphertext: "secret",
    });
    homeserver.postEvent(roomId, "com.example.other", ALICE, { value: true });

    const exact = await syncRequest({
      filter: JSON.stringify({
        room: {
          timeline: { types: ["m.room.message", "m.room.encrypted"] },
          state: { types: [] },
        },
      }),
    });
    expect(joinedRoom(exact.body).timeline.events.map((event) => event.event_id))
      .toEqual([message.event_id, encrypted.event_id]);

    const wildcard = await syncRequest({
      filter: JSON.stringify({
        room: {
          timeline: { types: ["m.room.m*"], not_types: ["m.room.member"] },
          state: { types: [] },
        },
      }),
    });
    expect(joinedRoom(wildcard.body).timeline.events.map((event) => event.event_id))
      .toEqual([message.event_id]);
  });

  it("keeps the newest events under limit and handles zero limits and empty types", async () => {
    homeserver.postMessage(roomId, ALICE, "older");
    const newest = homeserver.postMessage(roomId, ALICE, "newest");
    const limited = await syncRequest({
      filter: JSON.stringify({
        room: {
          timeline: { types: ["m.room.message"], limit: 1 },
          state: { types: [] },
        },
      }),
    });
    expect(joinedRoom(limited.body).timeline.events.map((event) => event.event_id))
      .toEqual([newest.event_id]);
    expect(joinedRoom(limited.body).timeline.limited).toBe(true);

    const zero = await syncRequest({
      filter: JSON.stringify({
        room: {
          timeline: { types: ["m.room.message"], limit: 0 },
          state: { types: [] },
        },
      }),
    });
    expect(joinedRoom(zero.body).timeline.events).toEqual([]);
    expect(joinedRoom(zero.body).timeline.limited).toBe(true);
    expect(joinedRoom(zero.body).state.events).toEqual([]);

    const noTypes = await syncRequest({
      filter: JSON.stringify({
        room: { timeline: { types: [] }, state: { types: [] } },
      }),
    });
    expect(joinedRoom(noTypes.body).timeline.events).toEqual([]);
    expect(joinedRoom(noTypes.body).timeline.limited).toBe(false);
    expect(joinedRoom(noTypes.body).state.events).toEqual([]);
  });
});

describe("mock homeserver sync long-polling", () => {
  const messageFilter = JSON.stringify({
    room: { timeline: { types: ["m.room.message"] }, state: { types: [] } },
  });

  it("returns immediately when a matching event arrives", async () => {
    const initial = await syncRequest({ filter: messageFilter });
    const started = Date.now();
    const pending = syncRequest({
      since: initial.body.next_batch,
      timeout: "1000",
      filter: messageFilter,
    });
    await vi.waitFor(() => {
      expect(homeserver.pendingSyncCount()).toBe(1);
    });

    const message = homeserver.postMessage(roomId, ALICE, "wake up");
    const { response, body } = await pending;
    expect(Date.now() - started).toBeLessThan(500);
    expect(response.status).toBe(200);
    expect(joinedRoom(body).timeline.events.map((event) => event.event_id))
      .toEqual([message.event_id]);
    expect(homeserver.pendingSyncCount()).toBe(0);
  });

  it("returns empty rooms after a short timeout", async () => {
    const initial = await syncRequest({ filter: messageFilter });
    const started = Date.now();
    const { response, body } = await syncRequest({
      since: initial.body.next_batch,
      timeout: "60",
      filter: messageFilter,
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(response.status).toBe(200);
    expect(body).toEqual({
      next_batch: initial.body.next_batch,
      rooms: { join: {}, invite: {}, leave: {} },
    });
    expect(homeserver.pendingSyncCount()).toBe(0);
  });

  it("wakes two simultaneous long-polls using the same token", async () => {
    const initial = await syncRequest({ filter: messageFilter });
    const params = {
      since: initial.body.next_batch,
      timeout: "500",
      filter: messageFilter,
    };
    const first = syncRequest(params);
    const second = syncRequest(params);
    await vi.waitFor(() => {
      expect(homeserver.pendingSyncCount()).toBe(2);
    });

    const message = homeserver.postMessage(roomId, ALICE, "for both");
    const responses = await Promise.all([first, second]);
    for (const { response, body } of responses) {
      expect(response.status).toBe(200);
      expect(joinedRoom(body).timeline.events.map((event) => event.event_id))
        .toEqual([message.event_id]);
    }
    expect(homeserver.pendingSyncCount()).toBe(0);
  });

  it("wakes for an invitation and reports a later join and leave", async () => {
    const initial = await syncRequest({}, BOB_TOKEN);
    const pending = syncRequest({
      since: initial.body.next_batch,
      timeout: "500",
    }, BOB_TOKEN);
    await vi.waitFor(() => {
      expect(homeserver.pendingSyncCount()).toBe(1);
    });

    homeserver.invite(roomId, ALICE, BOB);
    const invited = await pending;
    expect(invited.response.status).toBe(200);
    expect(invitedRoom(invited.body).invite_state.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "m.room.member",
        state_key: BOB,
        sender: ALICE,
        content: expect.objectContaining({ membership: "invite" }),
      }),
    ]));

    const joinResponse = await fetch(api(`/rooms/${encodeURIComponent(roomId)}/join`), {
      method: "POST",
      headers: { ...auth(BOB_TOKEN), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(joinResponse.status).toBe(200);
    const joined = await syncRequest({ since: invited.body.next_batch }, BOB_TOKEN);
    expect(joinedRoom(joined.body).timeline.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "m.room.member",
        state_key: BOB,
        content: expect.objectContaining({ membership: "join" }),
      }),
    ]));
    expect(joinedRoom(joined.body).state.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "m.room.name" }),
    ]));

    homeserver.removeMember(roomId, BOB);
    const left = await syncRequest({ since: joined.body.next_batch }, BOB_TOKEN);
    expect(leftRoom(left.body).timeline.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "m.room.member",
        state_key: BOB,
        content: expect.objectContaining({ membership: "leave" }),
      }),
    ]));
    expect(left.body.rooms.join[roomId]).toBeUndefined();
    expect(left.body.rooms.invite[roomId]).toBeUndefined();
  });

  it("close() ends a pending long-poll promptly", async () => {
    const initial = await syncRequest({ filter: messageFilter });
    const pending = syncRequest({
      since: initial.body.next_batch,
      timeout: "1000",
      filter: messageFilter,
    });
    const outcome = pending.then(
      () => "resolved" as const,
      () => "rejected" as const,
    );
    await vi.waitFor(() => {
      expect(homeserver.pendingSyncCount()).toBe(1);
    });

    const started = Date.now();
    await expect(homeserver.close()).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
    expect(["resolved", "rejected"]).toContain(await outcome);
    expect(homeserver.pendingSyncCount()).toBe(0);
  });
});

describe("mock homeserver sync errors and failures", () => {
  it("revokes a token and answers its pending long-poll with 401", async () => {
    const initial = await syncRequest();
    const pending = syncRequest({
      since: initial.body.next_batch,
      timeout: "500",
    });
    await vi.waitFor(() => {
      expect(homeserver.pendingSyncCount()).toBe(1);
    });

    homeserver.revokeToken(TOKEN);
    const revoked = await pending;
    expect(revoked.response.status).toBe(401);
    expect(revoked.body).toMatchObject({ errcode: "M_UNKNOWN_TOKEN" });
    expect(homeserver.pendingSyncCount()).toBe(0);

    const laterSync = await syncRequest();
    expect(laterSync.response.status).toBe(401);
    expect(laterSync.body).toMatchObject({ errcode: "M_UNKNOWN_TOKEN" });
    const laterWhoami = await fetch(api("/account/whoami"), { headers: auth() });
    expect(laterWhoami.status).toBe(401);
    expect(await json(laterWhoami)).toMatchObject({ errcode: "M_UNKNOWN_TOKEN" });
  });

  it("injects a matched 500 failure on /sync only once", async () => {
    homeserver.failNext(
      { status: 500, error: "sync failed" },
      {
        match: ({ method, path }) => method === "GET" && path === `${API_PREFIX}/sync`,
      },
    );
    const failed = await syncRequest();
    expect(failed.response.status).toBe(500);
    expect(failed.body).toMatchObject({ errcode: "M_UNKNOWN", error: "sync failed" });
    const recovered = await syncRequest();
    expect(recovered.response.status).toBe(200);
  });

  it("includes retry_after_ms in a 429 sync failure", async () => {
    homeserver.failNext(
      { status: 429, retryAfterMs: 25 },
      {
        match: ({ method, path }) => method === "GET" && path === `${API_PREFIX}/sync`,
      },
    );
    const failed = await syncRequest();
    expect(failed.response.status).toBe(429);
    expect(failed.body).toMatchObject({
      errcode: "M_LIMIT_EXCEEDED",
      retry_after_ms: 25,
    });
  });

  it("destroys the socket for a matched close failure on /sync", async () => {
    homeserver.failNext("close", {
      match: ({ method, path }) => method === "GET" && path === `${API_PREFIX}/sync`,
    });
    await expect(syncRequest()).rejects.toThrow();
    expect(homeserver.requests.at(-1)?.path).toBe(`${API_PREFIX}/sync`);
    const recovered = await syncRequest();
    expect(recovered.response.status).toBe(200);
  });

  it("rejects invalid since and filter parameters and unknown tokens", async () => {
    for (const since of ["not-a-token", "4", "s999999"]) {
      const invalidSince = await syncRequest({ since });
      expect(invalidSince.response.status).toBe(400);
      expect(invalidSince.body).toMatchObject({ errcode: "M_INVALID_PARAM" });
    }

    const invalidFilter = await syncRequest({ filter: "{" });
    expect(invalidFilter.response.status).toBe(400);
    expect(invalidFilter.body).toMatchObject({ errcode: "M_BAD_JSON" });
    const nonObjectFilter = await syncRequest({ filter: "[]" });
    expect(nonObjectFilter.response.status).toBe(400);
    expect(nonObjectFilter.body).toMatchObject({ errcode: "M_INVALID_PARAM" });

    const wrongToken = await syncRequest({}, "wrong-token");
    expect(wrongToken.response.status).toBe(401);
    expect(wrongToken.body).toMatchObject({ errcode: "M_UNKNOWN_TOKEN" });
  });
});

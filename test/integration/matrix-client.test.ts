import { once } from "node:events";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMatrixClient, MatrixError } from "../../src/matrix/client.js";
import type { MatrixClient } from "../../src/matrix/types.js";
import {
  startMockHomeserver,
  type MockHomeserver,
} from "../mock-homeserver/index.js";

const USER_ID = "@alice:mock.test";
const OTHER_USER_ID = "@bob:mock.test";
const TOKEN = "syt_SECRET_TOKEN_do_not_leak_123";
const WRONG_TOKEN = "syt_WRONG_SECRET_TOKEN_do_not_leak_456";
const OTHER_TOKEN = "other-test-token";

let homeserver: MockHomeserver;
let client: MatrixClient;
let roomId: string;

beforeEach(async () => {
  homeserver = await startMockHomeserver();
  homeserver.addUser(USER_ID, TOKEN, "Alice");
  homeserver.addUser(OTHER_USER_ID, OTHER_TOKEN, "Bob");
  roomId = homeserver.createRoom({
    roomId: "!room:mock.test",
    name: "Test room",
    alias: "#test:mock.test",
    members: [USER_ID],
  });
  client = createMatrixClient({
    homeserverUrl: homeserver.baseUrl,
    accessToken: TOKEN,
  });
});

afterEach(async () => {
  await homeserver.close();
});

describe("MatrixClient endpoints", () => {
  it("gets the logged-in user and keeps the token out of the URL", async () => {
    await expect(client.whoami()).resolves.toMatchObject({ user_id: USER_ID });

    const request = homeserver.requests.at(-1);
    expect(request).toBeDefined();
    expect(request?.method).toBe("GET");
    expect(request?.path).toBe("/_matrix/client/v3/account/whoami");
    expect(request?.url).not.toContain(TOKEN);
    expect(request?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    for (const [name, value] of Object.entries(request?.headers ?? {})) {
      if (name !== "authorization") {
        expect(String(value)).not.toContain(TOKEN);
      }
    }
  });

  it("lists joined rooms", async () => {
    await expect(client.joinedRooms()).resolves.toEqual({
      joined_rooms: expect.arrayContaining([roomId]),
    });
    expect(homeserver.requests.at(-1)?.path).toBe(
      "/_matrix/client/v3/joined_rooms",
    );
  });

  it("gets room state and retains the trailing slash for an empty state key", async () => {
    homeserver.setState(roomId, "m.room.name", "", { name: "Updated name" }, USER_ID);

    await expect(client.roomState(roomId, "m.room.name")).resolves.toEqual({
      name: "Updated name",
    });
    expect(homeserver.requests.at(-1)?.url).toContain(
      `/rooms/${encodeURIComponent(roomId).replace(/!/g, "%21")}/state/m.room.name/`,
    );
  });

  it("encodes state types and non-empty state keys as single path segments", async () => {
    const type = "com.example:state/type";
    const stateKey = "key /?";
    homeserver.setState(roomId, type, stateKey, { value: 42 }, USER_ID);

    await expect(client.roomState(roomId, type, stateKey)).resolves.toEqual({
      value: 42,
    });
    const url = homeserver.requests.at(-1)?.url ?? "";
    expect(url).toContain(encodeURIComponent(type));
    expect(url).toContain(encodeURIComponent(stateKey));
    expect(url).toContain("%3A");
    expect(url).toContain("%2F");
  });

  it("resolves null for unset room state", async () => {
    await expect(client.roomState(roomId, "com.example.unset")).resolves.toBeNull();
  });

  it("lists joined members", async () => {
    const response = await client.joinedMembers(roomId);

    expect(response.joined[USER_ID]).toMatchObject({ display_name: "Alice" });
    expect(homeserver.requests.at(-1)?.url).toContain("/joined_members");
  });

  it("gets messages with all pagination parameters", async () => {
    homeserver.postMessage(roomId, USER_ID, "first");
    homeserver.postMessage(roomId, USER_ID, "second");

    const response = await client.messages(roomId, {
      from: "batch /?",
      limit: 2,
      dir: "f",
    });

    expect(Array.isArray(response.chunk)).toBe(true);
    const request = homeserver.requests.at(-1);
    expect(request?.method).toBe("GET");
    expect(request?.query).toMatchObject({
      from: "batch /?",
      limit: "2",
      dir: "f",
    });
  });

  it("uses backwards pagination by default and omits unset options", async () => {
    homeserver.postMessage(roomId, USER_ID, "hello");

    await client.messages(roomId);

    const request = homeserver.requests.at(-1);
    expect(request?.query.dir).toBe("b");
    expect(request?.query).not.toHaveProperty("from");
    expect(request?.query).not.toHaveProperty("limit");
  });

  it("gets one event and percent-encodes room and event IDs", async () => {
    const event = homeserver.postMessage(roomId, USER_ID, "hello");

    await expect(client.getEvent(roomId, event.event_id)).resolves.toMatchObject({
      event_id: event.event_id,
      content: { msgtype: "m.text", body: "hello" },
    });
    const url = homeserver.requests.at(-1)?.url ?? "";
    expect(url).toContain("%21");
    expect(url).toContain("%3A");
    expect(url).toContain("%24");
    expect(url).toContain(encodeURIComponent(event.event_id));
  });

  it("sends messages with distinct UUID transaction IDs", async () => {
    const first = await client.sendMessage(roomId, { msgtype: "m.text", body: "one" });
    const second = await client.sendMessage(roomId, { msgtype: "m.text", body: "two" });

    const sendRequests = homeserver.requests.filter((request) =>
      request.path.includes("/send/m.room.message/"),
    );
    expect(sendRequests).toHaveLength(2);
    const transactionIds = sendRequests.map((request) => {
      const match = request.url.match(/\/send\/m\.room\.message\/([^/?]+)/);
      expect(match).not.toBeNull();
      return decodeURIComponent(match?.[1] ?? "");
    });
    expect(transactionIds[0]).not.toBe(transactionIds[1]);
    for (const transactionId of transactionIds) {
      expect(transactionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    }
    expect(sendRequests.map((request) => request.method)).toEqual(["PUT", "PUT"]);
    expect(sendRequests[0]?.body).toEqual({ msgtype: "m.text", body: "one" });
    expect(homeserver.events(roomId).map((event) => event.event_id)).toEqual(
      expect.arrayContaining([first.event_id, second.event_id]),
    );
    expect(homeserver.events(roomId).map((event) => event.content.body)).toEqual(
      expect.arrayContaining(["one", "two"]),
    );
  });

  it("joins an invited room by encoded alias", async () => {
    homeserver.invite(roomId, USER_ID, OTHER_USER_ID);
    const otherClient = createMatrixClient({
      homeserverUrl: homeserver.baseUrl,
      accessToken: OTHER_TOKEN,
    });

    await expect(otherClient.join("#test:mock.test")).resolves.toEqual({
      room_id: roomId,
    });
    const request = homeserver.requests.at(-1);
    expect(request?.method).toBe("POST");
    expect(request?.body).toEqual({});
    expect(request?.url).toContain("%23");
    expect(request?.url).toContain("%3A");
    expect(homeserver.events(roomId).some((event) =>
      event.type === "m.room.member" &&
      event.state_key === OTHER_USER_ID &&
      event.content.membership === "join"
    )).toBe(true);
  });

  it("passes since, timeout, and a JSON filter to sync", async () => {
    const requests: { url: string; init?: RequestInit }[] = [];
    const fetchStub: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return jsonResponse({ next_batch: "next-batch" });
    };
    const syncClient = createMatrixClient({
      homeserverUrl: "http://matrix.invalid",
      accessToken: TOKEN,
      fetch: fetchStub,
    });
    const filter = { room: { timeline: { limit: 7, types: ["m.room.message"] } } };

    await expect(
      syncClient.sync({ since: "since /?", timeout: 1234, filter }),
    ).resolves.toEqual({ next_batch: "next-batch" });

    expect(requests).toHaveLength(1);
    const url = new URL(requests[0]?.url ?? "");
    expect(url.pathname).toBe("/_matrix/client/v3/sync");
    expect(url.searchParams.get("since")).toBe("since /?");
    expect(url.searchParams.get("timeout")).toBe("1234");
    expect(JSON.parse(url.searchParams.get("filter") ?? "")).toEqual(filter);
    expect(url.href).not.toContain(TOKEN);
    const headers = requests[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });
});

describe("MatrixClient errors", () => {
  it("maps a wrong token to an unauthorized MatrixError without leaking it", async () => {
    const wrongClient = createMatrixClient({
      homeserverUrl: homeserver.baseUrl,
      accessToken: WRONG_TOKEN,
    });

    const error = await getMatrixError(wrongClient.whoami());

    expect(error.status).toBe(401);
    expect(error.errcode).toBe("M_UNKNOWN_TOKEN");
    expect(error.unauthorized).toBe(true);
    expect(error.message).toContain("HTTP 401");
    expect(error.message).toContain("M_UNKNOWN_TOKEN");
    expectTokenAbsent(error, WRONG_TOKEN);
    expect(homeserver.requests.at(-1)?.url).not.toContain(WRONG_TOKEN);
    expect(homeserver.requests.at(-1)?.headers.authorization).toBe(
      `Bearer ${WRONG_TOKEN}`,
    );
  });

  it("maps a non-member response to 403 M_FORBIDDEN", async () => {
    const otherClient = createMatrixClient({
      homeserverUrl: homeserver.baseUrl,
      accessToken: OTHER_TOKEN,
    });

    const error = await getMatrixError(otherClient.joinedMembers(roomId));

    expect(error).toMatchObject({
      status: 403,
      errcode: "M_FORBIDDEN",
      unauthorized: false,
    });
    expect(error.message).toContain("HTTP 403");
  });

  it("does not turn a 403 roomState response into null", async () => {
    const otherClient = createMatrixClient({
      homeserverUrl: homeserver.baseUrl,
      accessToken: OTHER_TOKEN,
    });

    const error = await getMatrixError(otherClient.roomState(roomId, "m.room.name"));

    expect(error.status).toBe(403);
    expect(error.errcode).toBe("M_FORBIDDEN");
  });

  it("maps an unknown room to 404 M_NOT_FOUND", async () => {
    const error = await getMatrixError(client.joinedMembers("!missing:mock.test"));

    expect(error).toMatchObject({
      status: 404,
      errcode: "M_NOT_FOUND",
      unauthorized: false,
    });
    expect(error.message).toContain("HTTP 404");
  });

  it("maps a 500 response and redacts the token from all error renderings", async () => {
    homeserver.failNext({
      status: 500,
      errcode: "M_UNKNOWN",
      error: "temporary failure",
    });

    const error = await getMatrixError(client.whoami());

    expect(error).toMatchObject({
      status: 500,
      errcode: "M_UNKNOWN",
      unauthorized: false,
    });
    expect(error.message).toContain("HTTP 500");
    expect(error.message).toContain("temporary failure");
    expectTokenAbsent(error);
    const request = homeserver.requests.at(-1);
    expect(request?.url).not.toContain(TOKEN);
    expect(request?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("translates a socket destroyed without a response", async () => {
    homeserver.failNext("close");

    const error = await getMatrixError(client.whoami());

    expect(error).toMatchObject({
      status: 0,
      errcode: "NETWORK_ERROR",
      unauthorized: false,
    });
    expect(error.message).toContain("Homeserver not reachable");
    expectTokenAbsent(error);
    const request = homeserver.requests.at(-1);
    expect(request?.url).not.toContain(TOKEN);
    expect(request?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("translates an unreachable port and includes the cause code", async () => {
    const url = await getClosedServerUrl();
    const requestedUrls: string[] = [];
    const fetchStub: typeof fetch = (input, init) => {
      requestedUrls.push(String(input));
      return fetch(input, init);
    };
    const unreachableClient = createMatrixClient({
      homeserverUrl: url,
      accessToken: TOKEN,
      fetch: fetchStub,
    });

    const error = await getMatrixError(unreachableClient.whoami());

    expect(error).toMatchObject({
      status: 0,
      errcode: "NETWORK_ERROR",
      unauthorized: false,
    });
    expect(error.message).toContain("Homeserver not reachable");
    expect(error.message).toContain("ECONNREFUSED");
    expectTokenAbsent(error);
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).not.toContain(TOKEN);
  });

  it("rejects an aborted request with ABORTED", async () => {
    const fetchStub: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal?.aborted) {
          abort();
        } else {
          signal?.addEventListener("abort", abort, { once: true });
        }
      });
    const abortClient = createMatrixClient({
      homeserverUrl: "http://matrix.invalid",
      accessToken: TOKEN,
      fetch: fetchStub,
    });
    const controller = new AbortController();

    const pending = abortClient.whoami(controller.signal);
    const assertion = getMatrixError(pending);
    controller.abort();
    const error = await assertion;

    expect(error).toMatchObject({
      status: 0,
      errcode: "ABORTED",
      unauthorized: false,
    });
    expect(error.message).toContain("aborted");
    expectTokenAbsent(error);
  });

  it("redacts a token echoed in a server error", async () => {
    const requestedUrls: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      requestedUrls.push(String(input));
      return jsonResponse(
        {
          errcode: "M_UNKNOWN",
          error: `The server echoed ${TOKEN}`,
        },
        500,
      );
    };
    const echoClient = createMatrixClient({
      homeserverUrl: "http://matrix.invalid",
      accessToken: TOKEN,
      fetch: fetchStub,
    });

    const error = await getMatrixError(echoClient.whoami());

    expect(error.status).toBe(500);
    expect(error.message).toContain("[redacted]");
    expectTokenAbsent(error);
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).not.toContain(TOKEN);
  });

  it("redacts a token in an underlying network error", async () => {
    const fetchStub: typeof fetch = async () => {
      const cause = Object.assign(new Error(`connection failed for ${TOKEN}`), {
        code: "ECONNREFUSED",
      });
      throw new TypeError(`fetch failed for ${TOKEN}`, { cause });
    };
    const failingClient = createMatrixClient({
      homeserverUrl: "http://matrix.invalid",
      accessToken: TOKEN,
      fetch: fetchStub,
    });

    const error = await getMatrixError(failingClient.whoami());

    expect(error.errcode).toBe("NETWORK_ERROR");
    expect(error.message).toContain("ECONNREFUSED");
    expectTokenAbsent(error);
  });

  it("handles a non-JSON error response", async () => {
    const fetchStub: typeof fetch = async () =>
      new Response(`<html>Bad Gateway ${TOKEN}</html>`, { status: 502 });
    const proxyClient = createMatrixClient({
      homeserverUrl: "http://matrix.invalid",
      accessToken: TOKEN,
      fetch: fetchStub,
    });

    const error = await getMatrixError(proxyClient.whoami());

    expect(error).toMatchObject({ status: 502, errcode: "M_UNKNOWN" });
    expect(error.message).toContain("HTTP 502");
    expect(error.message).toContain("Bad Gateway");
    expectTokenAbsent(error);
  });

  it("rejects invalid JSON in a successful response", async () => {
    const fetchStub: typeof fetch = async () =>
      new Response("<html>not JSON</html>", { status: 200 });
    const invalidClient = createMatrixClient({
      homeserverUrl: "http://matrix.invalid",
      accessToken: TOKEN,
      fetch: fetchStub,
    });

    const error = await getMatrixError(invalidClient.whoami());

    expect(error).toMatchObject({
      status: 200,
      errcode: "M_UNKNOWN",
      unauthorized: false,
    });
    expect(error.message).toContain("invalid JSON");
    expect(error.message).toContain("HTTP 200");
    expectTokenAbsent(error);
  });
});

async function getMatrixError(promise: Promise<unknown>): Promise<MatrixError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MatrixError);
    return error as MatrixError;
  }
  throw new Error("Expected the request to reject");
}

function expectTokenAbsent(error: MatrixError, token = TOKEN): void {
  const renderings = [error.message, String(error), JSON.stringify(error)];
  for (const rendering of renderings) {
    expect(rendering).not.toContain(token);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function getClosedServerUrl(): Promise<string> {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}`;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
  return url;
}

import { createServer, STATUS_CODES } from "node:http";
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";

import type { MatrixEvent } from "../../src/matrix/types.js";

export interface RecordedRequest {
  method: string;
  /** The raw request target (path and query), exactly as received. */
  url: string;
  /** The raw pathname, without the query string. */
  path: string;
  query: Record<string, string>;
  headers: IncomingHttpHeaders;
  /** Parsed JSON, the raw string for invalid JSON, or undefined for no body. */
  body: unknown;
}

export interface MockHomeserver {
  readonly baseUrl: string;
  readonly serverName: string;
  addUser(userId: string, token: string, displayName?: string): void;
  createRoom(opts?: {
    roomId?: string;
    name?: string;
    alias?: string;
    members?: string[];
    public?: boolean;
  }): string;
  addMember(roomId: string, userId: string, displayName?: string): void;
  removeMember(roomId: string, userId: string): void;
  invite(roomId: string, inviter: string, invitee: string): void;
  setState(
    roomId: string,
    type: string,
    stateKey: string,
    content: Record<string, unknown>,
    sender?: string,
  ): MatrixEvent;
  postMessage(
    roomId: string,
    sender: string,
    content: string | Record<string, unknown>,
  ): MatrixEvent;
  postEvent(
    roomId: string,
    type: string,
    sender: string,
    content: Record<string, unknown>,
  ): MatrixEvent;
  events(roomId: string): MatrixEvent[];
  failNext(
    failure: { status: number; errcode?: string; error?: string } | "close",
    options?: {
      times?: number;
      match?: (req: { method: string; path: string }) => boolean;
    },
  ): void;
  clearFailures(): void;
  readonly requests: RecordedRequest[];
  clearRequests(): void;
  close(): Promise<void>;
}

interface UserProfile {
  displayName?: string | null;
  avatarUrl?: string | null;
}

interface TokenInfo {
  userId: string;
  deviceId: string;
}

interface InvitationInfo {
  inviter: string;
  invitee: string;
}

interface StreamEntry {
  position: number;
  roomId: string;
  event: MatrixEvent;
  invitation?: InvitationInfo;
}

interface Room {
  id: string;
  isPublic: boolean;
  members: Set<string>;
  invited: Set<string>;
  profiles: Map<string, UserProfile>;
  events: StreamEntry[];
  eventById: Map<string, StreamEntry>;
  state: Map<string, Map<string, StreamEntry>>;
}

interface FailureRule {
  failure: { status: number; errcode?: string; error?: string } | "close";
  remaining: number;
  match?: (req: { method: string; path: string }) => boolean;
}

interface AuthInfo {
  userId: string;
  deviceId: string;
  token: string;
}

class HttpError extends Error {
  readonly status: number;
  readonly errcode: string;

  constructor(status: number, errcode: string, message: string) {
    super(message);
    this.status = status;
    this.errcode = errcode;
  }
}

/**
 * An in-memory Matrix Client-Server API v3 server for integration tests.
 *
 * Pagination cursors are decimal global stream positions. They are exclusive
 * boundaries: backwards pagination selects positions < cursor and forwards
 * pagination selects positions > cursor. An initial backwards cursor is the
 * current position + 1; an initial forwards cursor is 0. Unknown cursor strings
 * are treated as the initial boundary for the requested direction, which keeps
 * the mock useful for clients that only need to verify cursor transport.
 */
class MockHomeserverImpl implements MockHomeserver {
  readonly serverName: string;
  private readonly server: Server;
  private readonly users = new Map<string, UserProfile>();
  private readonly tokens = new Map<string, TokenInfo>();
  private readonly rooms = new Map<string, Room>();
  private readonly aliases = new Map<string, Room>();
  private readonly stream: StreamEntry[] = [];
  private readonly failureRules: FailureRule[] = [];
  private readonly recordedRequests: RecordedRequest[] = [];
  private readonly transactions = new Map<string, { eventId: string }>();
  private baseUrlValue = "";
  private position = 0;
  private eventCounter = 0;
  private roomCounter = 0;
  private deviceCounter = 0;
  private lastTimestamp = 0;
  private closePromise: Promise<void> | undefined;

  constructor(serverName: string) {
    this.serverName = serverName;
    this.server = createServer((request, response) => {
      void this.handleRequest(request, response).catch(() => {
        // Do not write diagnostics to stdout/stderr: this is a test double.
        if (!response.destroyed && !response.writableEnded) {
          this.sendError(response, 500, "M_UNKNOWN", "Internal mock server error.");
        }
      });
    });
  }

  get baseUrl(): string {
    return this.baseUrlValue;
  }

  get requests(): RecordedRequest[] {
    return this.recordedRequests;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      this.server.once("error", onError);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    const address = this.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Mock homeserver did not bind to a TCP port.");
    }
    this.baseUrlValue = `http://127.0.0.1:${address.port}`;
  }

  addUser(userId: string, token: string, displayName?: string): void {
    if (token.length === 0) {
      throw new Error("A mock access token must not be empty.");
    }
    const existingToken = this.tokens.get(token);
    if (existingToken !== undefined && existingToken.userId !== userId) {
      throw new Error("A mock access token cannot belong to two users.");
    }

    const profile = this.users.get(userId) ?? {};
    if (displayName !== undefined) {
      profile.displayName = displayName;
    }
    this.users.set(userId, profile);

    if (existingToken === undefined) {
      this.deviceCounter += 1;
      this.tokens.set(token, {
        userId,
        deviceId: `MOCK_DEVICE_${this.deviceCounter}`,
      });
    }
  }

  createRoom(opts: {
    roomId?: string;
    name?: string;
    alias?: string;
    members?: string[];
    public?: boolean;
  } = {}): string {
    let roomId = opts.roomId;
    if (roomId === undefined) {
      do {
        this.roomCounter += 1;
        roomId = `!room-${this.roomCounter}:${this.serverName}`;
      } while (this.rooms.has(roomId));
    }
    if (this.rooms.has(roomId)) {
      throw new Error(`Room already exists: ${roomId}`);
    }

    const alias = opts.alias === undefined ? undefined : this.normalizeAlias(opts.alias);
    if (alias !== undefined && this.aliases.has(alias)) {
      throw new Error(`Room alias already exists: ${alias}`);
    }

    const room: Room = {
      id: roomId,
      isPublic: opts.public ?? false,
      members: new Set<string>(),
      invited: new Set<string>(),
      profiles: new Map<string, UserProfile>(),
      events: [],
      eventById: new Map<string, StreamEntry>(),
      state: new Map<string, Map<string, StreamEntry>>(),
    };
    this.rooms.set(roomId, room);
    if (alias !== undefined) {
      this.aliases.set(alias, room);
    }

    const members = [...new Set(opts.members ?? [])];
    const sender = members[0] ?? `@mock:${this.serverName}`;
    if (opts.name !== undefined) {
      this.appendEvent(room, "m.room.name", { name: opts.name }, sender, {
        stateKey: "",
      });
    }
    if (alias !== undefined) {
      this.appendEvent(room, "m.room.canonical_alias", { alias }, sender, {
        stateKey: "",
      });
    }
    // Keep join rules as real state so state endpoints and later join calls
    // observe the same room configuration.
    this.appendEvent(
      room,
      "m.room.join_rules",
      { join_rule: room.isPublic ? "public" : "invite" },
      sender,
      { stateKey: "" },
    );
    for (const member of members) {
      this.addMember(roomId, member);
    }
    return roomId;
  }

  addMember(roomId: string, userId: string, displayName?: string): void {
    const room = this.requireRoom(roomId);
    const profile = this.profileFor(room, userId);
    if (displayName !== undefined) {
      profile.displayName = displayName;
    }
    room.profiles.set(userId, profile);
    const content: Record<string, unknown> = { membership: "join" };
    if (profile.displayName !== undefined) {
      content.displayname = profile.displayName;
    }
    if (profile.avatarUrl !== undefined) {
      content.avatar_url = profile.avatarUrl;
    }
    this.appendEvent(room, "m.room.member", content, userId, { stateKey: userId });
  }

  removeMember(roomId: string, userId: string): void {
    const room = this.requireRoom(roomId);
    room.members.delete(userId);
    room.invited.delete(userId);
    this.appendEvent(
      room,
      "m.room.member",
      { membership: "leave" },
      userId,
      { stateKey: userId },
    );
  }

  invite(roomId: string, inviter: string, invitee: string): void {
    const room = this.requireRoom(roomId);
    const profile = this.profileFor(room, invitee);
    room.profiles.set(invitee, profile);
    const content: Record<string, unknown> = { membership: "invite" };
    if (profile.displayName !== undefined) {
      content.displayname = profile.displayName;
    }
    if (profile.avatarUrl !== undefined) {
      content.avatar_url = profile.avatarUrl;
    }
    this.appendEvent(room, "m.room.member", content, inviter, {
      stateKey: invitee,
      invitation: { inviter, invitee },
    });
  }

  setState(
    roomId: string,
    type: string,
    stateKey: string,
    content: Record<string, unknown>,
    sender?: string,
  ): MatrixEvent {
    const room = this.requireRoom(roomId);
    const eventSender = sender ?? this.defaultSender(room);
    return cloneEvent(
      this.appendEvent(room, type, content, eventSender, { stateKey }).event,
    );
  }

  postMessage(
    roomId: string,
    sender: string,
    content: string | Record<string, unknown>,
  ): MatrixEvent {
    const eventContent = typeof content === "string"
      ? { msgtype: "m.text", body: content }
      : content;
    return this.postEvent(roomId, "m.room.message", sender, eventContent);
  }

  postEvent(
    roomId: string,
    type: string,
    sender: string,
    content: Record<string, unknown>,
  ): MatrixEvent {
    const room = this.requireRoom(roomId);
    return cloneEvent(this.appendEvent(room, type, content, sender).event);
  }

  events(roomId: string): MatrixEvent[] {
    return this.requireRoom(roomId).events.map((entry) => cloneEvent(entry.event));
  }

  failNext(
    failure: { status: number; errcode?: string; error?: string } | "close",
    options: {
      times?: number;
      match?: (req: { method: string; path: string }) => boolean;
    } = {},
  ): void {
    const times = options.times ?? 1;
    if (!Number.isInteger(times) || times < 1) {
      throw new Error("failNext times must be a positive integer.");
    }
    if (failure !== "close" && (!Number.isInteger(failure.status) || failure.status < 100 || failure.status > 599)) {
      throw new Error("A forced HTTP failure needs a valid status code.");
    }
    this.failureRules.push({ failure, remaining: times, match: options.match });
  }

  clearFailures(): void {
    this.failureRules.length = 0;
  }

  clearRequests(): void {
    this.recordedRequests.length = 0;
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) {
      return this.closePromise;
    }
    this.closePromise = new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
      // Destroy idle keep-alive sockets and sockets with pending requests.
      this.server.closeAllConnections();
    });
    return this.closePromise;
  }

  private normalizeAlias(alias: string): string {
    if (alias.startsWith("#")) {
      return alias.includes(":") ? alias : `${alias}:${this.serverName}`;
    }
    return `#${alias.includes(":") ? alias : `${alias}:${this.serverName}`}`;
  }

  private requireRoom(roomId: string): Room {
    const room = this.rooms.get(roomId);
    if (room === undefined) {
      throw new Error(`Unknown mock room id: ${roomId}`);
    }
    return room;
  }

  private defaultSender(room: Room): string {
    return room.members.values().next().value ?? `@mock:${this.serverName}`;
  }

  private profileFor(room: Room, userId: string): UserProfile {
    return {
      ...(this.users.get(userId) ?? {}),
      ...(room.profiles.get(userId) ?? {}),
    };
  }

  private appendEvent(
    room: Room,
    type: string,
    content: Record<string, unknown>,
    sender: string,
    options: { stateKey?: string; invitation?: InvitationInfo } = {},
  ): StreamEntry {
    this.position += 1;
    this.eventCounter += 1;
    const now = Date.now();
    this.lastTimestamp = Math.max(now, this.lastTimestamp + 1);
    const event: MatrixEvent = {
      type,
      event_id: `$mock-${this.eventCounter}`,
      sender,
      origin_server_ts: this.lastTimestamp,
      room_id: room.id,
      content: structuredClone(content),
      ...(options.stateKey !== undefined ? { state_key: options.stateKey } : {}),
    };
    const entry: StreamEntry = {
      position: this.position,
      roomId: room.id,
      event,
      ...(options.invitation !== undefined ? { invitation: options.invitation } : {}),
    };
    room.events.push(entry);
    room.eventById.set(event.event_id, entry);
    this.stream.push(entry);

    if (options.stateKey !== undefined) {
      let stateForType = room.state.get(type);
      if (stateForType === undefined) {
        stateForType = new Map<string, StreamEntry>();
        room.state.set(type, stateForType);
      }
      stateForType.set(options.stateKey, entry);
      this.applyState(room, entry.event);
    }

    // Future /sync long-polling hooks belong here: notify awaitable waiters
    // when an entry with position > their requested position is appended.
    // The global stream above is the source for both timeline and invite sync.
    return entry;
  }

  private applyState(room: Room, event: MatrixEvent): void {
    const stateKey = event.state_key;
    if (stateKey === undefined) {
      return;
    }
    if (event.type === "m.room.join_rules") {
      room.isPublic = event.content.join_rule === "public";
      return;
    }
    if (event.type === "m.room.member") {
      const membership = event.content.membership;
      const profile = this.profileFor(room, stateKey);
      if ("displayname" in event.content) {
        const displayName = event.content.displayname;
        if (typeof displayName === "string" || displayName === null) {
          profile.displayName = displayName;
        }
      }
      if ("avatar_url" in event.content) {
        const avatarUrl = event.content.avatar_url;
        if (typeof avatarUrl === "string" || avatarUrl === null) {
          profile.avatarUrl = avatarUrl;
        }
      }
      room.profiles.set(stateKey, profile);
      if (membership === "join") {
        room.members.add(stateKey);
        room.invited.delete(stateKey);
      } else if (membership === "invite") {
        room.members.delete(stateKey);
        room.invited.add(stateKey);
      } else if (membership === "leave" || membership === "ban") {
        room.members.delete(stateKey);
        room.invited.delete(stateKey);
      }
    }
  }

  private async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const recorded = this.recordRequest(request);
    const failureRule = this.takeFailure(recorded);
    if (failureRule?.failure === "close") {
      request.socket.destroy();
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readRequestBody(request);
    } catch {
      // A destroyed socket (including close() during a pending request) has no
      // response channel left. In particular, do not log or throw here.
      return;
    }
    const parsedBody = parseRecordedBody(rawBody);
    recorded.body = parsedBody.body;

    if (failureRule !== undefined) {
      this.sendForcedFailure(response, failureRule.failure);
      return;
    }

    const auth = this.authenticate(request.headers);
    if (auth === undefined) {
      const authorization = request.headers.authorization;
      const hasBearer = typeof authorization === "string" && /^Bearer\s+\S+/i.test(authorization.trim());
      this.sendError(
        response,
        401,
        hasBearer ? "M_UNKNOWN_TOKEN" : "M_MISSING_TOKEN",
        hasBearer ? "Unknown access token." : "Missing access token.",
      );
      return;
    }
    if (parsedBody.invalidJson) {
      this.sendError(response, 400, "M_BAD_JSON", "Request body is not valid JSON.");
      return;
    }

    try {
      this.route(request, response, recorded, auth);
    } catch (error) {
      if (error instanceof HttpError) {
        this.sendError(response, error.status, error.errcode, error.message);
      } else if (!response.destroyed && !response.writableEnded) {
        this.sendError(response, 500, "M_UNKNOWN", "Internal mock server error.");
      }
    }
  }

  private recordRequest(request: IncomingMessage): RecordedRequest {
    const url = request.url ?? "/";
    const queryStart = url.indexOf("?");
    const path = queryStart === -1 ? url : url.slice(0, queryStart);
    const rawQuery = queryStart === -1 ? "" : url.slice(queryStart + 1);
    const query: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(rawQuery)) {
      query[key] = value;
    }
    const recorded: RecordedRequest = {
      method: request.method ?? "",
      url,
      path,
      query,
      headers: request.headers,
      body: undefined,
    };
    this.recordedRequests.push(recorded);
    return recorded;
  }

  private takeFailure(request: RecordedRequest): FailureRule | undefined {
    const index = this.failureRules.findIndex((rule) =>
      rule.remaining > 0 &&
      (rule.match === undefined || rule.match({ method: request.method, path: request.path })),
    );
    if (index === -1) {
      return undefined;
    }
    const rule = this.failureRules[index];
    if (rule === undefined) {
      return undefined;
    }
    rule.remaining -= 1;
    if (rule.remaining === 0) {
      this.failureRules.splice(index, 1);
    }
    return rule;
  }

  private authenticate(headers: IncomingHttpHeaders): AuthInfo | undefined {
    const header = Array.isArray(headers.authorization)
      ? headers.authorization[0]
      : headers.authorization;
    if (typeof header !== "string") {
      return undefined;
    }
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
    const token = match?.[1];
    if (token === undefined) {
      return undefined;
    }
    const info = this.tokens.get(token);
    if (info === undefined) {
      return undefined;
    }
    return { ...info, token };
  }

  private route(
    request: IncomingMessage,
    response: ServerResponse,
    recorded: RecordedRequest,
    auth: AuthInfo,
  ): void {
    let segments: string[];
    try {
      segments = decodePath(recorded.path);
    } catch {
      throw new HttpError(400, "M_INVALID_PARAM", "Malformed path encoding.");
    }
    if (
      segments.length < 3 ||
      segments[0] !== "_matrix" ||
      segments[1] !== "client" ||
      segments[2] !== "v3"
    ) {
      this.sendError(response, 404, "M_UNRECOGNIZED", "Unrecognized endpoint.");
      return;
    }
    const rest = segments.slice(3);
    const method = request.method ?? "";

    if (method === "GET" && rest.length === 2 && rest[0] === "account" && rest[1] === "whoami") {
      this.sendJson(response, 200, {
        user_id: auth.userId,
        device_id: auth.deviceId,
      });
      return;
    }
    if (method === "GET" && rest.length === 1 && rest[0] === "joined_rooms") {
      const joinedRooms = [...this.rooms.values()]
        .filter((room) => room.members.has(auth.userId))
        .map((room) => room.id);
      this.sendJson(response, 200, { joined_rooms: joinedRooms });
      return;
    }
    if (method === "POST" && rest.length === 2 && rest[0] === "join") {
      this.join(response, rest[1] ?? "", auth.userId);
      return;
    }
    if (rest[0] === "rooms" && rest.length >= 2) {
      const roomId = rest[1] ?? "";
      const resource = rest[2];
      if (method === "POST" && resource === "join" && rest.length === 3) {
        this.join(response, roomId, auth.userId);
        return;
      }
      if (method === "GET" && resource === "joined_members" && rest.length === 3) {
        const room = this.accessRoom(response, roomId, auth.userId);
        if (room !== undefined) {
          this.sendJson(response, 200, { joined: this.joinedMembers(room) });
        }
        return;
      }
      if (method === "GET" && resource === "messages" && rest.length === 3) {
        const room = this.accessRoom(response, roomId, auth.userId);
        if (room !== undefined) {
          this.sendJson(response, 200, this.messages(room, recorded.query));
        }
        return;
      }
      if (method === "GET" && resource === "event" && rest.length === 4) {
        const room = this.accessRoom(response, roomId, auth.userId);
        if (room !== undefined) {
          const entry = room.eventById.get(rest[3] ?? "");
          if (entry === undefined) {
            this.sendError(response, 404, "M_NOT_FOUND", "Event not found.");
          } else {
            this.sendJson(response, 200, cloneEvent(entry.event));
          }
        }
        return;
      }
      if (method === "PUT" && resource === "send" && rest.length === 5) {
        const room = this.accessRoom(response, roomId, auth.userId);
        if (room !== undefined) {
          this.sendEvent(
            response,
            room,
            rest[3] ?? "",
            rest[4] ?? "",
            recorded.body,
            auth,
          );
        }
        return;
      }
      if (method === "GET" && resource === "state" && rest.length >= 3 && rest.length <= 5) {
        const room = this.accessRoom(response, roomId, auth.userId);
        if (room === undefined) {
          return;
        }
        if (rest.length === 3) {
          const state = [...room.state.values()].flatMap((byKey) =>
            [...byKey.values()].map((entry) => cloneEvent(entry.event)),
          );
          this.sendJson(response, 200, state);
          return;
        }
        const type = rest[3] ?? "";
        const stateKey = rest.length === 4 ? "" : rest[4] ?? "";
        const entry = room.state.get(type)?.get(stateKey);
        if (entry === undefined) {
          this.sendError(response, 404, "M_NOT_FOUND", "State event not found.");
        } else if (recorded.query.format === "event") {
          this.sendJson(response, 200, cloneEvent(entry.event));
        } else {
          this.sendJson(response, 200, structuredClone(entry.event.content));
        }
        return;
      }
    }

    // This includes /sync intentionally: it is added in a later subtask.
    this.sendError(response, 404, "M_UNRECOGNIZED", "Unrecognized endpoint.");
  }

  private accessRoom(
    response: ServerResponse,
    roomId: string,
    userId: string,
  ): Room | undefined {
    const room = this.rooms.get(roomId);
    if (room === undefined) {
      this.sendError(response, 404, "M_NOT_FOUND", "Room not found.");
      return undefined;
    }
    if (!room.members.has(userId)) {
      this.sendError(response, 403, "M_FORBIDDEN", "User is not a member of this room.");
      return undefined;
    }
    return room;
  }

  private joinedMembers(room: Room): Record<string, { display_name?: string | null; avatar_url?: string | null }> {
    const joined: Record<string, { display_name?: string | null; avatar_url?: string | null }> = {};
    for (const userId of room.members) {
      const profile = this.profileFor(room, userId);
      const member: { display_name?: string | null; avatar_url?: string | null } = {};
      if (profile.displayName !== undefined) {
        member.display_name = profile.displayName;
      }
      if (profile.avatarUrl !== undefined) {
        member.avatar_url = profile.avatarUrl;
      }
      joined[userId] = member;
    }
    return joined;
  }

  private messages(room: Room, query: Record<string, string>): {
    start: string;
    end?: string;
    chunk: MatrixEvent[];
  } {
    // The spec requires dir; accepting an omitted dir as "b" is intentional
    // and matches the client's default while remaining easy to tighten later.
    const dir = query.dir ?? "b";
    if (dir !== "b" && dir !== "f") {
      throw new HttpError(400, "M_INVALID_PARAM", "dir must be 'b' or 'f'.");
    }
    const limit = parseLimit(query.limit);
    const from = query.from;
    const parsedFrom = from === undefined ? undefined : parsePosition(from);
    const cursor = parsedFrom ?? (dir === "b" ? this.position + 1 : 0);
    const eligible = dir === "b"
      ? room.events.filter((entry) => entry.position < cursor).reverse()
      : room.events.filter((entry) => entry.position > cursor);
    const selected = eligible.slice(0, limit);
    const last = selected[selected.length - 1];
    const end = eligible.length > selected.length && last !== undefined
      ? String(last.position)
      : undefined;
    return {
      start: from ?? String(cursor),
      ...(end !== undefined ? { end } : {}),
      chunk: selected.map((entry) => cloneEvent(entry.event)),
    };
  }

  private sendEvent(
    response: ServerResponse,
    room: Room,
    eventType: string,
    txnId: string,
    body: unknown,
    auth: AuthInfo,
  ): void {
    // The spec scopes transactions to the access token/device and endpoint.
    // The token is used directly here because several tokens can map to one
    // user and one token can be shared by multiple client instances.
    const transactionKey = JSON.stringify([auth.token, room.id, eventType, txnId]);
    const previous = this.transactions.get(transactionKey);
    if (previous !== undefined) {
      this.sendJson(response, 200, { event_id: previous.eventId });
      return;
    }
    if (!isRecord(body)) {
      throw new HttpError(400, "M_BAD_JSON", "Event content must be a JSON object.");
    }
    const entry = this.appendEvent(room, eventType, body, auth.userId);
    this.transactions.set(transactionKey, { eventId: entry.event.event_id });
    this.sendJson(response, 200, { event_id: entry.event.event_id });
  }

  private join(response: ServerResponse, roomIdOrAlias: string, userId: string): void {
    const room = this.rooms.get(roomIdOrAlias) ?? this.aliases.get(roomIdOrAlias);
    if (room === undefined) {
      this.sendError(response, 404, "M_NOT_FOUND", "Room or alias not found.");
      return;
    }
    if (room.members.has(userId)) {
      this.sendJson(response, 200, { room_id: room.id });
      return;
    }
    if (!room.isPublic && !room.invited.has(userId)) {
      this.sendError(response, 403, "M_FORBIDDEN", "Joining this room is forbidden.");
      return;
    }
    // Joining consumes an invitation; appendEvent applies the join membership
    // and removes it from the invited set as well.
    room.invited.delete(userId);
    const profile = this.profileFor(room, userId);
    const content: Record<string, unknown> = { membership: "join" };
    if (profile.displayName !== undefined) {
      content.displayname = profile.displayName;
    }
    if (profile.avatarUrl !== undefined) {
      content.avatar_url = profile.avatarUrl;
    }
    this.appendEvent(room, "m.room.member", content, userId, { stateKey: userId });
    this.sendJson(response, 200, { room_id: room.id });
  }

  private sendForcedFailure(
    response: ServerResponse,
    failure: { status: number; errcode?: string; error?: string },
  ): void {
    const errcode = failure.errcode ?? defaultErrcode(failure.status);
    const error = failure.error ?? STATUS_CODES[failure.status] ?? "Forced mock failure.";
    this.sendError(response, failure.status, errcode, error);
  }

  private sendError(
    response: ServerResponse,
    status: number,
    errcode: string,
    error: string,
  ): void {
    this.sendJson(response, status, { errcode, error });
  }

  private sendJson(response: ServerResponse, status: number, body: unknown): void {
    if (response.destroyed || response.writableEnded) {
      return;
    }
    const payload = JSON.stringify(body);
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
    });
    response.end(payload);
  }
}

export async function startMockHomeserver(options: { serverName?: string } = {}): Promise<MockHomeserver> {
  const homeserver = new MockHomeserverImpl(options.serverName ?? "mock.test");
  await homeserver.listen();
  return homeserver;
}

function decodePath(path: string): string[] {
  const parts = path.split("/");
  const withoutLeadingSlash = parts[0] === "" ? parts.slice(1) : parts;
  return withoutLeadingSlash.map((segment) => decodeURIComponent(segment));
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseRecordedBody(raw: string): { body: unknown; invalidJson: boolean } {
  if (raw.length === 0) {
    return { body: undefined, invalidJson: false };
  }
  try {
    return { body: JSON.parse(raw) as unknown, invalidJson: false };
  } catch {
    return { body: raw, invalidJson: true };
  }
}

function parseLimit(value: string | undefined): number {
  if (value === undefined) {
    return 10;
  }
  if (!/^[1-9]\d*$/.test(value)) {
    throw new HttpError(400, "M_INVALID_PARAM", "limit must be a positive integer.");
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit)) {
    throw new HttpError(400, "M_INVALID_PARAM", "limit is too large.");
  }
  return limit;
}

function parsePosition(value: string): number | undefined {
  if (!/^(0|[1-9]\d*)$/.test(value)) {
    return undefined;
  }
  const position = Number(value);
  return Number.isSafeInteger(position) ? position : undefined;
}

function defaultErrcode(status: number): string {
  if (status === 401) {
    return "M_UNKNOWN_TOKEN";
  }
  if (status === 403) {
    return "M_FORBIDDEN";
  }
  if (status === 404) {
    return "M_NOT_FOUND";
  }
  return "M_UNKNOWN";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneEvent(event: MatrixEvent): MatrixEvent {
  return structuredClone(event);
}

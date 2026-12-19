/** Response from GET /_matrix/client/v3/account/whoami. */
export interface WhoamiResponse {
  user_id: string;
  device_id?: string;
  is_guest?: boolean;
}

export interface JoinedRoomsResponse {
  joined_rooms: string[];
}

export interface RoomMember {
  display_name?: string | null;
  avatar_url?: string | null;
}

export interface JoinedMembersResponse {
  joined: Record<string, RoomMember>;
}

/** Event as returned inside a room (ClientEvent). */
export interface MatrixEvent {
  type: string;
  event_id: string;
  sender: string;
  origin_server_ts: number;
  room_id?: string;
  state_key?: string;
  content: Record<string, unknown>;
  unsigned?: Record<string, unknown>;
}

export interface MessagesOptions {
  from?: string;
  limit?: number;
  /** Pagination direction; defaults to "b" (backwards). */
  dir?: "b" | "f";
}

export interface MessagesResponse {
  start: string;
  end?: string;
  chunk: MatrixEvent[];
  state?: MatrixEvent[];
}

export interface MessageContent {
  msgtype: string;
  body: string;
  [key: string]: unknown;
}

export interface SendResponse {
  event_id: string;
}

export interface JoinResponse {
  room_id: string;
}

export interface SyncOptions {
  since?: string;
  timeout?: number;
  filter?: SyncFilter;
}

interface RoomFilter {
  timeline?: RoomEventFilter;
  state?: RoomEventFilter;
  ephemeral?: RoomEventFilter;
  account_data?: RoomEventFilter;
  rooms?: string[];
  not_rooms?: string[];
  include_leave?: boolean;
}

/** Filter object accepted by POST /_matrix/client/v3/user/{userId}/filter and /sync. */
export interface SyncFilter {
  room?: RoomFilter;
  presence?: EventFilter;
  account_data?: EventFilter;
  event_fields?: string[];
  event_format?: "client" | "federation";
}

export interface EventFilter {
  /** Maximum number of events to return; must be greater than zero. */
  limit?: number;
  types?: string[];
  not_types?: string[];
  senders?: string[];
  not_senders?: string[];
}

export interface RoomEventFilter extends EventFilter {
  contains_url?: boolean;
  include_redundant_members?: boolean;
  lazy_load_members?: boolean;
  rooms?: string[];
  not_rooms?: string[];
  /** Return per-thread unread counts; only applies to /sync. */
  unread_thread_notifications?: boolean;
}

export interface JoinedRoomSync {
  timeline?: {
    events: MatrixEvent[];
    limited?: boolean;
    prev_batch?: string;
  };
  state?: {
    events: MatrixEvent[];
  };
}

export interface InvitedRoomSync {
  invite_state?: {
    events: StrippedStateEvent[];
  };
}

export interface SyncResponse {
  next_batch: string;
  rooms?: {
    join?: Record<string, JoinedRoomSync>;
    invite?: Record<string, InvitedRoomSync>;
    leave?: Record<string, unknown>;
  };
}

export interface StrippedStateEvent {
  type: string;
  state_key: string;
  sender: string;
  content: Record<string, unknown>;
}

/** Body of a Matrix error response. */
export interface MatrixErrorBody {
  errcode: string;
  error?: string;
  retry_after_ms?: number;
}

/** Matrix client implemented in src/matrix/client.ts. */
export interface MatrixClient {
  whoami(signal?: AbortSignal): Promise<WhoamiResponse>;
  joinedRooms(signal?: AbortSignal): Promise<JoinedRoomsResponse>;
  /** Resolves to the state content, or null when the state is not set (404). */
  roomState(
    roomId: string,
    type: string,
    stateKey?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null>;
  joinedMembers(roomId: string, signal?: AbortSignal): Promise<JoinedMembersResponse>;
  messages(
    roomId: string,
    options?: MessagesOptions,
    signal?: AbortSignal,
  ): Promise<MessagesResponse>;
  getEvent(roomId: string, eventId: string, signal?: AbortSignal): Promise<MatrixEvent>;
  sendMessage(
    roomId: string,
    content: MessageContent,
    signal?: AbortSignal,
  ): Promise<SendResponse>;
  join(roomIdOrAlias: string, signal?: AbortSignal): Promise<JoinResponse>;
  sync(options?: SyncOptions, signal?: AbortSignal): Promise<SyncResponse>;
}

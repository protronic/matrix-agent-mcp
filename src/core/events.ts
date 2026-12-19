/**
 * Simple events produced by an EventSource. They are free of /sync details so
 * that another source (for example an appservice) can produce the same shapes.
 */

/** A room message as seen in a timeline (m.room.message or m.room.encrypted). */
export interface MessageEvent {
  kind: "message";
  roomId: string;
  eventId: string;
  sender: string;
  /** origin_server_ts in milliseconds. */
  timestamp: number;
  /** Matrix event type: "m.room.message" or "m.room.encrypted". */
  eventType: string;
  /** content.msgtype, when it is a string. */
  msgtype?: string;
  /** content.body, or "" when missing or not a string. */
  body: string;
  /** Thread root event ID (m.relates_to with rel_type "m.thread"). */
  threadId?: string;
  /** Event ID in m.relates_to["m.in_reply_to"].event_id. */
  replyTo?: string;
  /** True when m.relates_to.is_falling_back is true (thread fallback reply). */
  replyIsFallback: boolean;
  /** True for edits (m.relates_to.rel_type "m.replace" or content["m.new_content"]). */
  isEdit: boolean;
  /** content["m.mentions"].user_ids, strings only; [] when absent. */
  mentionedUserIds: string[];
  /** content["io.github.protronic.agent.session"], when it is a string. */
  sessionName?: string;
}

/** An open invitation for the signed-in account. */
export interface InviteEvent {
  kind: "invite";
  roomId: string;
  /** Sender of the account's own m.room.member invite event, when present. */
  inviter?: string;
}

/** The account left (or was removed from) a room. */
export interface LeaveEvent {
  kind: "leave";
  roomId: string;
}

export type SimpleEvent = MessageEvent | InviteEvent | LeaveEvent;

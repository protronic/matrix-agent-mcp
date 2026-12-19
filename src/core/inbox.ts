export const DEFAULT_INBOX_LIMIT = 50;

const MAX_SEEN_EVENT_IDS = 1000;

export interface InboxEntry {
  room_id: string;
  room_name: string;
  sender: string;
  sender_name: string;
  event_id: string;
  thread_id?: string;
  /** origin_server_ts in milliseconds. */
  timestamp: number;
  text: string;
}

/** A bounded FIFO inbox with duplicate suppression and overflow accounting. */
export class Inbox {
  private readonly limit: number;
  private entries: InboxEntry[] = [];
  private droppedCount = 0;
  private readonly seenEventIds = new Set<string>();

  constructor(limit = DEFAULT_INBOX_LIMIT) {
    this.limit = Math.max(0, Math.floor(limit));
  }

  /** Add a new event ID, dropping the oldest waiting entry when full. */
  add(entry: InboxEntry): boolean {
    if (this.seenEventIds.has(entry.event_id)) {
      return false;
    }

    this.seenEventIds.add(entry.event_id);
    if (this.seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest !== undefined) {
        this.seenEventIds.delete(oldest);
      }
    }

    if (this.limit === 0) {
      this.droppedCount += 1;
      return true;
    }
    if (this.entries.length >= this.limit) {
      this.entries.shift();
      this.droppedCount += 1;
    }
    this.entries.push(entry);
    return true;
  }

  /** Empty the queue and return its entries and the overflow count. */
  drain(): { entries: InboxEntry[]; dropped: number } {
    const entries = this.entries;
    const dropped = this.droppedCount;
    this.entries = [];
    this.droppedCount = 0;
    return { entries, dropped };
  }

  /** Remove a reply target or entries in the same explicitly identified thread. */
  removeAnswered(sent: { roomId: string; replyTo?: string; threadId?: string }): number {
    let removed = 0;
    this.entries = this.entries.filter((entry) => {
      const inRoom = entry.room_id === sent.roomId;
      const isReply =
        inRoom && sent.replyTo !== undefined && entry.event_id === sent.replyTo;
      const isSameThread =
        inRoom && sent.threadId !== undefined && entry.thread_id === sent.threadId;
      if (isReply || isSameThread) {
        removed += 1;
        return false;
      }
      return true;
    });
    return removed;
  }

  /** Return whether this event ID was already accepted, including after drain. */
  has(eventId: string): boolean {
    return this.seenEventIds.has(eventId);
  }

  get size(): number {
    return this.entries.length;
  }

  get dropped(): number {
    return this.droppedCount;
  }
}

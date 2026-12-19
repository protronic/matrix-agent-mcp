import { describe, expect, it } from "vitest";
import {
  ENCRYPTED_NOTICE,
  OPENCLOUD_FILE_FIELD,
  SESSION_FIELD,
  toTimelineEntries,
} from "../../src/core/timeline.js";
import type { MatrixEvent } from "../../src/matrix/types.js";

const SENDER = "@alice:example.org";
const TIME = 1_700_000_000_000;
const TIME_ISO = "2023-11-14T22:13:20.000Z";
const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

function event(
  content: unknown,
  overrides: Record<string, unknown> = {},
): MatrixEvent {
  return {
    type: "m.room.message",
    event_id: "$event",
    sender: SENDER,
    origin_server_ts: TIME,
    content,
    ...overrides,
  } as unknown as MatrixEvent;
}

describe("toTimelineEntries", () => {
  it("preserves order and uses raw text bodies and UTC ISO timestamps", () => {
    const entries = toTimelineEntries([
      event(
        {
          msgtype: "m.text",
          body: "plain **text**",
          formatted_body: "<b>formatted</b>",
        },
        { event_id: "$first" },
      ),
      event(
        { msgtype: "m.notice", body: "notice" },
        { event_id: "$second", origin_server_ts: 0 },
      ),
      event({ msgtype: "m.emote", body: "waves" }, { event_id: "$third" }),
    ]);

    expect(entries.map((entry) => entry.eventId)).toEqual(["$first", "$second", "$third"]);
    expect(entries[0]).toEqual({
      eventId: "$first",
      sender: SENDER,
      time: TIME_ISO,
      kind: "message",
      msgtype: "m.text",
      text: "plain **text**",
    });
    expect(entries[1]?.time).toBe(EPOCH_ISO);
    expect(entries[1]?.text).toBe("notice");
    expect(entries[2]?.text).toBe("waves");
  });

  it("uses the thread root and distinguishes real replies from fallbacks", () => {
    const entries = toTimelineEntries([
      event(
        {
          msgtype: "m.text",
          body: "real reply",
          "m.relates_to": {
            rel_type: "m.thread",
            event_id: "$root",
            "m.in_reply_to": { event_id: "$parent" },
            is_falling_back: false,
          },
        },
        { event_id: "$real" },
      ),
      event(
        {
          msgtype: "m.text",
          body: "fallback",
          "m.relates_to": {
            rel_type: "m.thread",
            event_id: "$root",
            "m.in_reply_to": { event_id: "$latest-seen" },
            is_falling_back: true,
          },
        },
        { event_id: "$fallback" },
      ),
      event(
        {
          msgtype: "m.text",
          body: "default is not fallback",
          "m.relates_to": {
            rel_type: "m.thread",
            event_id: "$root",
            "m.in_reply_to": { event_id: "$actual-parent" },
          },
        },
        { event_id: "$default" },
      ),
    ]);

    expect(entries[0]).toMatchObject({ threadId: "$root", replyTo: "$parent" });
    expect(entries[1]?.threadId).toBe("$root");
    expect(entries[1]).not.toHaveProperty("replyTo");
    expect(entries[2]).toMatchObject({ threadId: "$root", replyTo: "$actual-parent" });
  });

  it("reads a rich reply when there is no thread relation", () => {
    const entries = toTimelineEntries([
      event({
        msgtype: "m.text",
        body: "reply",
        "m.relates_to": { "m.in_reply_to": { event_id: "$original" } },
      }),
    ]);

    expect(entries[0]?.replyTo).toBe("$original");
    expect(entries[0]).not.toHaveProperty("threadId");
  });

  it("omits edits, redacted messages, and unrelated event types", () => {
    const entries = toTimelineEntries([
      event({ msgtype: "m.text", body: "kept" }, { event_id: "$kept" }),
      event(
        {
          msgtype: "m.text",
          body: "replacement",
          "m.relates_to": { rel_type: "m.replace", event_id: "$kept" },
        },
        { event_id: "$edit" },
      ),
      event({}, { event_id: "$redacted" }),
      event({ body: "missing msgtype" }, { event_id: "$missing-msgtype" }),
      event({ msgtype: 42, body: "wrong msgtype" }, { event_id: "$wrong-msgtype" }),
      event(
        { msgtype: "m.text", body: "reaction" },
        { type: "m.reaction", event_id: "$reaction" },
      ),
      event(
        { name: "Room state" },
        { type: "m.room.name", event_id: "$state", state_key: "" },
      ),
    ]);

    expect(entries.map((entry) => entry.eventId)).toEqual(["$kept"]);
  });

  it("shows encrypted events as notices and retains clear relation metadata", () => {
    const entries = toTimelineEntries([
      event(
        {
          algorithm: "m.megolm.v1.aes-sha2",
          ciphertext: "secret",
          "m.relates_to": {
            rel_type: "m.thread",
            event_id: "$root",
            "m.in_reply_to": { event_id: "$parent" },
          },
        },
        { type: "m.room.encrypted", event_id: "$encrypted" },
      ),
      event(
        {
          algorithm: "m.megolm.v1.aes-sha2",
          "m.relates_to": {
            rel_type: "m.thread",
            event_id: "$root",
            "m.in_reply_to": { event_id: "$fallback-target" },
            is_falling_back: true,
          },
        },
        { type: "m.room.encrypted", event_id: "$encrypted-fallback" },
      ),
    ]);

    expect(entries[0]).toEqual({
      eventId: "$encrypted",
      sender: SENDER,
      time: TIME_ISO,
      kind: "encrypted",
      text: ENCRYPTED_NOTICE,
      threadId: "$root",
      replyTo: "$parent",
    });
    expect(entries[1]?.text).toBe("encrypted, not supported");
    expect(entries[1]).not.toHaveProperty("replyTo");
  });

  it("keeps an OpenCloud file reference as unchanged text", () => {
    const body = "Quarterly report\nreport.pdf\nhttps://cloud.example.org/report.pdf";
    const entries = toTimelineEntries([
      event({
        msgtype: "m.text",
        body,
        [OPENCLOUD_FILE_FIELD]: {
          name: "report.pdf",
          url: "https://cloud.example.org/report.pdf",
        },
      }),
    ]);

    expect(OPENCLOUD_FILE_FIELD).toBe("io.github.protronic.opencloud.file");
    expect(entries[0]?.text).toBe(body);
    expect(entries[0]?.msgtype).toBe("m.text");
  });

  it("labels media and unknown msgtypes without interpreting their content", () => {
    const entries = toTimelineEntries([
      event({ msgtype: "m.image", body: "photo.png", url: "mxc://example.org/photo" }),
      event({ msgtype: "m.file", body: "report.pdf", url: "mxc://example.org/report" }),
      event({ msgtype: "m.image", body: "" }),
      event({ msgtype: "m.audio", body: 42 }),
      event({ msgtype: "m.location", body: "Berlin" }),
      event({ msgtype: "com.example.custom", body: "payload", value: { nested: true } }),
    ]);

    expect(entries.map((entry) => entry.text)).toEqual([
      "[m.image] photo.png",
      "[m.file] report.pdf",
      "[m.image]",
      "[m.audio]",
      "[m.location] Berlin",
      "[com.example.custom] payload",
    ]);
  });

  it("includes only non-empty session names", () => {
    const entries = toTimelineEntries([
      event(
        { msgtype: "m.text", body: "work", [SESSION_FIELD]: "project" },
        { event_id: "$valid" },
      ),
      ...["", " ", null, 42].map((value, index) =>
        event(
          { msgtype: "m.text", body: "invalid", [SESSION_FIELD]: value },
          { event_id: `$invalid-${index}` },
        ),
      ),
    ]);

    expect(SESSION_FIELD).toBe("io.github.protronic.agent.session");
    expect(entries[0]?.sessionName).toBe("project");
    for (const entry of entries.slice(1)) {
      expect(entry).not.toHaveProperty("sessionName");
    }
  });

  it("looks up display names in both Maps and records", () => {
    const alice = event(
      { msgtype: "m.text", body: "from Alice" },
      { event_id: "$alice", sender: "@alice:example.org" },
    );
    const bob = event(
      { msgtype: "m.text", body: "from Bob" },
      { event_id: "$bob", sender: "@bob:example.org" },
    );

    const fromMap = toTimelineEntries(
      [alice, bob],
      new Map([
        ["@alice:example.org", "Alice"],
        ["@bob:example.org", " "],
      ]),
    );
    expect(fromMap[0]?.senderName).toBe("Alice");
    expect(fromMap[1]).not.toHaveProperty("senderName");

    const fromRecord = toTimelineEntries([alice, bob], {
      "@alice:example.org": null,
      "@bob:example.org": "Bob",
    });
    expect(fromRecord[0]).not.toHaveProperty("senderName");
    expect(fromRecord[1]?.senderName).toBe("Bob");
  });

  it("does not throw for malformed data and replaces invalid timestamps", () => {
    const malformed = [
      null,
      event(null, { event_id: "$null-content" }),
      event(
        {
          msgtype: "m.text",
          body: { text: "not a string" },
          formatted_body: "<b>must not be used</b>",
          "m.relates_to": ["not", "a", "relation"],
          [SESSION_FIELD]: {},
        },
        { event_id: "$bad-body", origin_server_ts: Number.NaN },
      ),
      event(
        { msgtype: "m.image", body: "ok", "m.relates_to": { "m.in_reply_to": null } },
        { event_id: "$infinite", origin_server_ts: Number.POSITIVE_INFINITY },
      ),
      event(null, {
        type: "m.room.encrypted",
        event_id: "$encrypted",
        origin_server_ts: Number.MAX_VALUE,
      }),
      event(
        { msgtype: "m.text", body: "ok" },
        { event_id: "$out-of-range", origin_server_ts: 8.64e15 + 1 },
      ),
      event(
        { msgtype: "m.text", body: "ok" },
        { event_id: "$wrong-type", origin_server_ts: "yesterday" },
      ),
      event(
        { msgtype: "m.text", body: "ok" },
        { event_id: "$fractional", origin_server_ts: 1.5 },
      ),
    ] as unknown as readonly MatrixEvent[];

    expect(() => toTimelineEntries(malformed)).not.toThrow();
    const entries = toTimelineEntries(malformed);
    expect(entries.map((entry) => entry.eventId)).toEqual([
      "$bad-body",
      "$infinite",
      "$encrypted",
      "$out-of-range",
      "$wrong-type",
      "$fractional",
    ]);
    expect(entries.every((entry) => entry.time === EPOCH_ISO)).toBe(true);
    expect(entries[0]?.text).toBe("");
    expect(entries[1]?.text).toBe("[m.image] ok");
    expect(entries[2]?.kind).toBe("encrypted");
  });
});

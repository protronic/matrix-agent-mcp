import { describe, expect, it } from "vitest";
import {
  buildMessageContent,
  DEFAULT_MAX_TEXT_LENGTH,
  MAX_EVENT_CONTENT_BYTES,
  MessageContentError,
  SESSION_FIELD,
} from "../../src/core/message-content.js";

describe("buildMessageContent", () => {
  it("builds m.text with Markdown, a session field, and a visible prefix", () => {
    const content = buildMessageContent({
      text: "# Titel\n\nHallo **Welt**",
      sessionName: "web1",
    });

    expect(content).toMatchObject({
      msgtype: "m.text",
      body: "[web1] # Titel\n\nHallo **Welt**",
      format: "org.matrix.custom.html",
      formatted_body: "[web1] <h1>Titel</h1>\n<p>Hallo <strong>Welt</strong></p>",
      [SESSION_FIELD]: "web1",
      "m.mentions": {},
    });
  });

  it("puts the prefix inside a leading paragraph and escapes the session name", () => {
    const content = buildMessageContent({ text: "Hallo", sessionName: 'web<&"' });
    expect(content.body).toBe('[web<&"] Hallo');
    expect(content.formatted_body).toBe("<p>[web&lt;&amp;&quot;] Hallo</p>");
    expect(content[SESSION_FIELD]).toBe('web<&"');
  });

  it("keeps the prefix first for headings, lists, and code blocks", () => {
    for (const text of ["# Titel", "- one\n- two", "```ts\nconst x = 1;\n```"]) {
      const content = buildMessageContent({ text, sessionName: "web1" });
      expect(content.formatted_body, text).toMatch(/^\[web1\] /);
      expect(content.body, text).toMatch(/^\[web1\] /);
    }
  });

  it("can disable the prefix without removing the session field", () => {
    const content = buildMessageContent({
      text: "Hallo **Welt**",
      sessionName: "web1",
      showPrefix: false,
    });
    expect(content.body).toBe("Hallo **Welt**");
    expect(content.formatted_body).toBe("<p>Hallo <strong>Welt</strong></p>");
    expect(content[SESSION_FIELD]).toBe("web1");
  });

  it("omits the prefix and field without a session name", () => {
    for (const sessionName of [undefined, ""]) {
      const content = buildMessageContent({ text: "Hallo", sessionName });
      expect(content.body).toBe("Hallo");
      expect(content.formatted_body).toBe("<p>Hallo</p>");
      expect(content).not.toHaveProperty(SESSION_FIELD);
    }
  });

  it("adds a plain reply relation without a fallback quote", () => {
    const content = buildMessageContent({ text: "hello", replyTo: "$reply" });
    expect(content["m.relates_to"]).toEqual({
      "m.in_reply_to": { event_id: "$reply" },
    });
    expect(content["m.mentions"]).toEqual({});
    expect(content.body).toBe("hello");
    expect(content.formatted_body).not.toContain("mx-reply");
    expect(content.formatted_body).not.toContain("&gt; ");
  });

  it("adds a thread relation with fallback when no reply target is given", () => {
    const content = buildMessageContent({ text: "hello", threadId: "$root" });
    expect(content["m.relates_to"]).toEqual({
      rel_type: "m.thread",
      event_id: "$root",
      "m.in_reply_to": { event_id: "$root" },
      is_falling_back: true,
    });
  });

  it("adds a thread relation with an explicit reply target", () => {
    const content = buildMessageContent({
      text: "hello",
      threadId: "$root",
      replyTo: "$reply",
    });
    expect(content["m.relates_to"]).toEqual({
      rel_type: "m.thread",
      event_id: "$root",
      "m.in_reply_to": { event_id: "$reply" },
      is_falling_back: false,
    });
  });

  it("treats empty relation IDs as unset", () => {
    expect(buildMessageContent({ text: "hello", replyTo: "" })).not.toHaveProperty(
      "m.relates_to",
    );
    expect(
      buildMessageContent({ text: "hello", threadId: "", replyTo: "$reply" })["m.relates_to"],
    ).toEqual({ "m.in_reply_to": { event_id: "$reply" } });
  });

  it("rejects empty and whitespace-only text", () => {
    for (const text of ["", " ", "\n\t"]) {
      expect(() => buildMessageContent({ text }), text).toThrow(MessageContentError);
    }
  });

  it("accepts the character limit and rejects one character more with both values", () => {
    const atLimit = "a".repeat(DEFAULT_MAX_TEXT_LENGTH);
    expect(buildMessageContent({ text: atLimit }).body).toBe(atLimit);

    let thrown: unknown;
    try {
      buildMessageContent({ text: `${atLimit}a` });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MessageContentError);
    expect((thrown as Error).message).toBe(
      "Message text is too long: 16001 characters, limit is 16000.",
    );
  });

  it("rejects oversized UTF-8 and expanded HTML without truncating", () => {
    for (const text of ["é".repeat(24000), "&".repeat(DEFAULT_MAX_TEXT_LENGTH)]) {
      let thrown: unknown;
      try {
        buildMessageContent({ text, maxTextLength: text.length });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(MessageContentError);
      const message = (thrown as Error).message;
      const match = /^Message content is too large: (\d+) bytes, limit is 48000\.$/.exec(message);
      expect(match, message).not.toBeNull();
      expect(Number(match?.[1])).toBeGreaterThan(MAX_EVENT_CONTENT_BYTES);
    }
  });
});

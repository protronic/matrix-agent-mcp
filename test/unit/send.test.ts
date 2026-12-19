import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { clearRegisteredSecrets } from "../../src/log.js";
import type { MatrixClient, MessageContent } from "../../src/matrix/types.js";
import { Session } from "../../src/session.js";
import { handleMatrixSend } from "../../src/tools/send.js";

const TOKEN = "syt_SECRET_SEND_UNIT_TOKEN_123";

afterEach(() => {
  clearRegisteredSecrets();
});

function readySession(sendMessage: ReturnType<typeof vi.fn>): Session {
  const config = loadConfig({
    MATRIX_HOMESERVER_URL: "https://matrix.test",
    MATRIX_ACCESS_TOKEN: TOKEN,
    MATRIX_SESSION_NAME: "web1",
  });
  return new Session({
    config,
    client: { sendMessage } as unknown as MatrixClient,
    userId: "@bot:test",
    localpart: "bot",
  });
}

describe("matrix_send handler", () => {
  it("passes cancellation through, sends once, and remembers the event ID", async () => {
    const sendMessage = vi.fn(
      async (_roomId: string, _content: MessageContent, _signal?: AbortSignal) => ({
        event_id: "$sent",
      }),
    );
    const session = readySession(sendMessage);
    const controller = new AbortController();

    const result = await handleMatrixSend(
      { room_id: "!room:test", text: "hello" },
      { session, signal: controller.signal },
    );

    expect(result.isError).not.toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const call = sendMessage.mock.calls[0];
    expect(call?.[0]).toBe("!room:test");
    expect(call?.[1]).toMatchObject({ body: "[web1] hello" });
    expect(call?.[2]).toBe(controller.signal);
    expect(session.wasSentByThisSession("$sent")).toBe(true);
  });

  it("returns MessageContentError text without calling the client", async () => {
    const sendMessage = vi.fn(
      async (_roomId: string, _content: MessageContent, _signal?: AbortSignal) => ({
        event_id: "$unused",
      }),
    );
    const session = readySession(sendMessage);

    const result = await handleMatrixSend(
      { room_id: "!room:test", text: " " },
      { session, signal: new AbortController().signal },
    );

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("must not be empty");
    expect(sendMessage).not.toHaveBeenCalled();
    expect(session.wasSentByThisSession("$unused")).toBe(false);
  });
});

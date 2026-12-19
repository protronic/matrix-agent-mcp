import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { clearRegisteredSecrets } from "../../src/log.js";
import type { MatrixClient } from "../../src/matrix/types.js";
import {
  localpartOf,
  Session,
  SessionNotReadyError,
  sessionAddress,
} from "../../src/session.js";

const TOKEN = "syt_SECRET_TOKEN_do_not_leak_123";
const client = {
  whoami: async () => ({ user_id: "@mistral:example.org" }),
} as unknown as MatrixClient;

function config(sessionName?: string) {
  return loadConfig({
    MATRIX_HOMESERVER_URL: "https://matrix.example.org/",
    MATRIX_ACCESS_TOKEN: TOKEN,
    ...(sessionName ? { MATRIX_SESSION_NAME: sessionName } : {}),
    MATRIX_ALLOWED_SENDERS: "@alice:example.org",
  });
}

afterEach(() => {
  clearRegisteredSecrets();
});

describe("session helpers", () => {
  it("derives localparts and addresses from the authenticated account", () => {
    expect(localpartOf("@mistral:example.org")).toBe("mistral");
    expect(localpartOf("@some_bot:matrix.example.org:8448")).toBe("some_bot");
    expect(sessionAddress("mistral", "work")).toBe("@mistral-work");
    expect(sessionAddress("mistral", undefined)).toBeUndefined();
    expect(() => localpartOf("not-a-matrix-id")).toThrow(/Matrix user ID/);
  });

  it("returns a ready snapshot without hard-coding an account name", () => {
    const session = new Session({
      config: config("work"),
      client,
      userId: "@mistral:example.org",
      localpart: "mistral",
    });
    const ready = session.requireReady();
    expect(ready.client).toBe(client);
    expect(ready.userId).toBe("@mistral:example.org");
    expect(ready.localpart).toBe("mistral");
    expect(ready.address).toBe("@mistral-work");
    expect(ready.allowedSenders).toEqual(["@alice:example.org"]);
    expect(ready.attachedRooms.size).toBe(0);
  });

  it("throws the recorded startup reason and does not expose the token", () => {
    const session = new Session({
      config: config(),
      startupError: `whoami failed for ${TOKEN}`,
    });
    expect(() => session.requireReady()).toThrow(SessionNotReadyError);
    try {
      session.requireReady();
    } catch (error) {
      expect((error as Error).message).toContain("whoami failed");
      expect((error as Error).message).not.toContain(TOKEN);
    }
  });

  it("waits for a pending startup promise", async () => {
    let finish: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const session = new Session({ startupPromise: pending });
    let completed = false;
    const waiting = session.waitForStartup().then(() => {
      completed = true;
    });
    await Promise.resolve();
    expect(completed).toBe(false);
    finish?.();
    await waiting;
    expect(completed).toBe(true);
  });
});

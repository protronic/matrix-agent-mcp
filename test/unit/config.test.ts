import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config.js";

const TOKEN = "syt_SECRET_TOKEN_do_not_leak_123";

function validEnv(): Record<string, string | undefined> {
  return {
    MATRIX_HOMESERVER_URL: "https://matrix.example.org",
    MATRIX_ACCESS_TOKEN: TOKEN,
  };
}

function expectConfigError(env: Record<string, string | undefined>, variable: string): void {
  try {
    loadConfig(env);
    throw new Error("Expected loadConfig to throw");
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(variable);
    expect((error as Error).message).not.toContain(TOKEN);
  }
}

describe("loadConfig", () => {
  it("requires the homeserver URL", () => {
    const env = validEnv();
    delete env.MATRIX_HOMESERVER_URL;
    expectConfigError(env, "MATRIX_HOMESERVER_URL");
    expectConfigError({ ...validEnv(), MATRIX_HOMESERVER_URL: "  " }, "MATRIX_HOMESERVER_URL");
  });

  it("requires a non-empty access token", () => {
    const env = validEnv();
    delete env.MATRIX_ACCESS_TOKEN;
    expectConfigError(env, "MATRIX_ACCESS_TOKEN");
    expectConfigError({ ...validEnv(), MATRIX_ACCESS_TOKEN: " " }, "MATRIX_ACCESS_TOKEN");
  });

  it("accepts only valid http(s) URLs and removes trailing slashes", () => {
    expect(loadConfig(validEnv()).homeserverUrl).toBe("https://matrix.example.org");
    expect(
      loadConfig({ ...validEnv(), MATRIX_HOMESERVER_URL: "http://localhost:8008///" })
        .homeserverUrl,
    ).toBe("http://localhost:8008");
    expect(
      loadConfig({
        ...validEnv(),
        MATRIX_HOMESERVER_URL: "https://matrix.example.org/prefix///",
      }).homeserverUrl,
    ).toBe("https://matrix.example.org/prefix");
    expectConfigError(
      { ...validEnv(), MATRIX_HOMESERVER_URL: "not a URL" },
      "MATRIX_HOMESERVER_URL",
    );
    expectConfigError(
      { ...validEnv(), MATRIX_HOMESERVER_URL: "ftp://matrix.example.org" },
      "MATRIX_HOMESERVER_URL",
    );
  });

  it("does not echo credentials or other URL values in errors", () => {
    expectConfigError(
      {
        ...validEnv(),
        MATRIX_HOMESERVER_URL: `https://${TOKEN}@matrix.example.org`,
      },
      "MATRIX_HOMESERVER_URL",
    );
  });

  it("validates session names and treats only the empty value as unset", () => {
    expect(loadConfig(validEnv()).sessionName).toBeUndefined();
    expect(loadConfig({ ...validEnv(), MATRIX_SESSION_NAME: "" }).sessionName).toBeUndefined();
    for (const name of ["a", "agent-1", "123", "a--b"]) {
      expect(loadConfig({ ...validEnv(), MATRIX_SESSION_NAME: name }).sessionName).toBe(name);
    }
    for (const name of ["Upper", "has_underscore", "has space", " leading", "-leading", "trailing-"]) {
      expectConfigError({ ...validEnv(), MATRIX_SESSION_NAME: name }, "MATRIX_SESSION_NAME");
    }
  });

  it("trims sender entries, skips empty entries, and validates their shape", () => {
    expect(loadConfig(validEnv()).allowedSenders).toEqual([]);
    expect(
      loadConfig({
        ...validEnv(),
        MATRIX_ALLOWED_SENDERS: " @alice:example.org, ,@bob:matrix.example.org:8448,,",
      }).allowedSenders,
    ).toEqual(["@alice:example.org", "@bob:matrix.example.org:8448"]);
    for (const senders of ["alice:example.org", "@alice", "@:example.org", "@alice:", "@alice:exa mple.org"]) {
      expectConfigError(
        { ...validEnv(), MATRIX_ALLOWED_SENDERS: senders },
        "MATRIX_ALLOWED_SENDERS",
      );
    }
  });

  it("parses the session prefix switch", () => {
    expect(loadConfig(validEnv()).sessionPrefix).toBe(true);
    for (const value of ["0", "false", " FALSE ", "off", "Off"]) {
      expect(loadConfig({ ...validEnv(), MATRIX_SESSION_PREFIX: value }).sessionPrefix).toBe(false);
    }
    for (const value of ["1", "true", " TRUE ", "on"]) {
      expect(loadConfig({ ...validEnv(), MATRIX_SESSION_PREFIX: value }).sessionPrefix).toBe(true);
    }
    expectConfigError(
      { ...validEnv(), MATRIX_SESSION_PREFIX: "sometimes" },
      "MATRIX_SESSION_PREFIX",
    );
  });

  it("never includes the token in validation errors", () => {
    const cases = [
      { ...validEnv(), MATRIX_HOMESERVER_URL: `not a URL ${TOKEN}` },
      { ...validEnv(), MATRIX_SESSION_NAME: TOKEN },
      { ...validEnv(), MATRIX_ALLOWED_SENDERS: TOKEN },
      { ...validEnv(), MATRIX_SESSION_PREFIX: TOKEN },
    ];
    for (const env of cases) {
      let thrown: unknown;
      try {
        loadConfig(env);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ConfigError);
      expect((thrown as Error).message).not.toContain(TOKEN);
      expect((thrown as Error).message).not.toContain(encodeURIComponent(TOKEN));
    }
  });
});

#!/usr/bin/env node
import { realpathSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { createDelivery, type DeliveryController } from "./delivery.js";
import { createSyncSource } from "./events/sync-source.js";
import { createMatrixClient, MatrixError } from "./matrix/client.js";
import { errorText, logError, redact, registerSecret } from "./log.js";
import { buildServer } from "./server.js";
import { localpartOf, Session, sessionAddress } from "./session.js";
import { createToolRegistry } from "./tools/registry.js";

export const STARTUP_TIMEOUT_MS = 10_000;

export interface MainOptions {
  env?: Record<string, string | undefined>;
  stdin?: Readable;
  stdout?: Writable;
  fetch?: typeof fetch;
  startupTimeoutMs?: number;
}

function startupFailureText(
  error: unknown,
  timedOut: boolean,
  timeoutMs: number,
  token: string,
): string {
  let message: string;
  if (timedOut) {
    message = `Matrix whoami timed out after ${Math.ceil(timeoutMs / 1000)} seconds`;
  } else if (error instanceof MatrixError && error.unauthorized) {
    message = "Matrix whoami failed: the homeserver rejected the access token (HTTP 401)";
  } else if (error instanceof MatrixError && error.errcode === "ABORTED") {
    message = "Matrix whoami was aborted";
  } else if (error instanceof MatrixError) {
    message = `Matrix whoami failed: ${error.message}`;
  } else {
    message = `Matrix whoami failed: ${errorText(error)}`;
  }
  return redact(message, [token]);
}

async function runMatrixStartup(
  session: Session,
  config: Config,
  shutdownSignal: AbortSignal,
  timeoutMs: number,
  fetchImpl: typeof fetch | undefined,
): Promise<boolean> {
  const timeoutController = new AbortController();
  const timeout = setTimeout(() => {
    timeoutController.abort(new DOMException("Matrix whoami timeout", "TimeoutError"));
  }, timeoutMs);
  const signal = AbortSignal.any([shutdownSignal, timeoutController.signal]);

  try {
    const client = createMatrixClient({
      homeserverUrl: config.homeserverUrl,
      accessToken: config.accessToken,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
    const whoami = await client.whoami(signal);
    if (shutdownSignal.aborted) {
      return false;
    }
    if (typeof whoami.user_id !== "string" || whoami.user_id.length === 0) {
      throw new Error("Matrix whoami returned an invalid user ID");
    }
    const localpart = localpartOf(whoami.user_id);
    session.client = client;
    session.userId = whoami.user_id;
    session.localpart = localpart;
    session.address = sessionAddress(localpart, session.sessionName);
    return true;
  } catch (error) {
    if (!shutdownSignal.aborted) {
      session.startupError = startupFailureText(
        error,
        timeoutController.signal.aborted,
        timeoutMs,
        config.accessToken,
      );
    }
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Run the stdio entry point. The returned promise resolves after connecting;
 * stdin and signal listeners own the subsequent lifetime of the process.
 */
export async function main(options: MainOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const input = options.stdin ?? process.stdin;
  const output = options.stdout ?? process.stdout;
  let session = new Session();
  const shutdownController = new AbortController();
  const shutdownSignal = shutdownController.signal;

  // Register even when another setting is invalid, so every later diagnostic
  // has the token safety net available.
  registerSecret(env.MATRIX_ACCESS_TOKEN);

  let config: Config | undefined;
  try {
    config = loadConfig(env);
    // Construct with the loaded limits so the owned inbox gets MATRIX_INBOX_LIMIT.
    session = new Session({ config });
    registerSecret(config.accessToken);
  } catch (error) {
    const reason = error instanceof ConfigError
      ? error.message
      : `Unexpected configuration error: ${errorText(error)}`;
    session.startupError = redact(`Configuration error: ${reason}`, [
      env.MATRIX_ACCESS_TOKEN ?? "",
    ]);
  }

  let server: Server | undefined;
  let transport: StdioServerTransport | undefined;
  let delivery: DeliveryController | undefined;
  let connected = false;
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | undefined;
  let exitCode = 0;
  const cleanup: Array<() => void> = [];

  const shutdown = (code = 0): Promise<void> => {
    exitCode = Math.max(exitCode, code);
    if (shuttingDown) {
      return shutdownPromise ?? Promise.resolve();
    }
    shuttingDown = true;
    shutdownPromise = (async () => {
      // If a third-party handle ignores cancellation, do not hang forever.
      const fallback = setTimeout(() => process.exit(exitCode), 1000);
      fallback.unref();
      shutdownController.abort(new DOMException("Server shutdown", "AbortError"));
      try {
        await delivery?.stop();
      } catch (error) {
        logError(error);
      }
      for (const dispose of cleanup.splice(0)) {
        dispose();
      }
      try {
        if (server && connected) {
          await server.close();
        } else if (transport) {
          await transport.close();
        }
      } catch (error) {
        logError(error);
      } finally {
        input.pause();
        process.exitCode = exitCode;
      }
    })();
    return shutdownPromise;
  };

  const onSignal = () => {
    void shutdown(0);
  };
  const onInputEnd = () => {
    void shutdown(0);
  };
  const onInputError = (error: Error) => {
    logError(error);
    void shutdown(1);
  };
  const onUncaughtException = (error: Error) => {
    logError(error);
    void shutdown(1);
  };
  const onUnhandledRejection = (reason: unknown) => {
    logError(reason instanceof Error ? reason : new Error(String(reason)));
    void shutdown(1);
  };

  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  process.once("uncaughtException", onUncaughtException);
  process.once("unhandledRejection", onUnhandledRejection);
  input.once("end", onInputEnd);
  input.once("close", onInputEnd);
  input.once("error", onInputError);
  cleanup.push(
    () => process.off("SIGTERM", onSignal),
    () => process.off("SIGINT", onSignal),
    () => process.off("uncaughtException", onUncaughtException),
    () => process.off("unhandledRejection", onUnhandledRejection),
    () => input.off("end", onInputEnd),
    () => input.off("close", onInputEnd),
    () => input.off("error", onInputError),
  );

  if (config) {
    const activeConfig = config;
    session.startupPromise = (async () => {
      const started = await runMatrixStartup(
        session,
        activeConfig,
        shutdownSignal,
        options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
        options.fetch,
      );
      const client = session.client;
      const userId = session.userId;
      if (!started || shutdownSignal.aborted || !client || !userId) {
        return;
      }

      const source = createSyncSource({
        client,
        userId,
        signal: shutdownSignal,
        timeoutMs: activeConfig.syncTimeoutMs,
        backoffMinMs: activeConfig.syncBackoffMinMs,
        backoffMaxMs: activeConfig.syncBackoffMaxMs,
      });
      delivery = createDelivery({
        session,
        client,
        source,
        signal: shutdownSignal,
        rateLimitPerMinute: activeConfig.rateLimitPerMinute,
        maxDeliveredLength: activeConfig.maxDeliveredLength,
      });
      delivery.start();
    })();
  } else {
    session.startupPromise = Promise.resolve();
  }

  try {
    server = buildServer({
      session,
      tools: createToolRegistry(),
      signal: shutdownSignal,
    });
    server.onerror = (error) => logError(error);
    server.onclose = () => {
      void shutdown(0);
    };
    transport = new StdioServerTransport(input, output);
    await server.connect(transport);
    connected = true;
    if (input.readableEnded) {
      await shutdown(0);
    }
  } catch (error) {
    await shutdown(1);
    throw error;
  }
}

function isDirectEntryPoint(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectEntryPoint()) {
  void main().catch((error: unknown) => {
    logError(error);
    process.exitCode = 1;
  });
}

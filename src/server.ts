import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { mergeCapabilities } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type ServerCapabilities,
} from "@modelcontextprotocol/sdk/types.js";
import type { Session } from "./session.js";
import {
  createToolRegistry,
  ToolRegistry,
} from "./tools/registry.js";
import type { AnyToolDefinition } from "./tools/types.js";

export interface BuildServerOptions {
  session: Session;
  tools?: ToolRegistry | Iterable<AnyToolDefinition>;
  capabilities?: ServerCapabilities;
  instructions?: string;
  name?: string;
  version?: string;
  /** Aborted by the entry point during process shutdown. */
  signal?: AbortSignal;
}

function requestSignal(extraSignal: AbortSignal, options: BuildServerOptions): AbortSignal {
  const signals = [extraSignal, options.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  if (signals.length === 1) {
    return signals[0]!;
  }
  return AbortSignal.any(signals);
}

/**
 * Build the low-level MCP server. Additional capabilities and instructions
 * are supplied by callers through this options object.
 */
export function buildServer(options: BuildServerOptions): Server {
  const {
    session,
    capabilities,
    instructions,
    name = "matrix-agent-mcp",
    version = "0.1.0",
  } = options;
  const registry =
    options.tools instanceof ToolRegistry
      ? options.tools
      : createToolRegistry(options.tools);

  const server = new Server(
    { name, version },
    {
      capabilities: mergeCapabilities({ tools: {} }, capabilities ?? {}),
      ...(instructions === undefined ? {} : { instructions }),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: registry.list(),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    registry.call(request.params.name, request.params.arguments, {
      session,
      signal: requestSignal(extra.signal, options),
    }),
  );

  return server;
}

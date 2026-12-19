import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { errorText } from "../log.js";
import { errorResult, redactToolResult } from "./results.js";
import { SYNC_UNAUTHORIZED_MESSAGE } from "./matrix-errors.js";
import { matrixAttachTool } from "./attach.js";
import { matrixDetachTool } from "./detach.js";
import { matrixInboxTool } from "./inbox.js";
import { matrixReadTool } from "./read.js";
import { matrixRoomsTool } from "./rooms.js";
import { matrixSendTool } from "./send.js";
import { matrixStatusTool } from "./status.js";
import type {
  AnyToolDefinition,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from "./types.js";

function secretsFor(ctx: ToolContext): readonly string[] {
  const token = ctx.session.config?.accessToken;
  return token ? [token] : [];
}

function objectJsonSchema(
  schema: z.ZodType<any>,
  toolName: string,
  kind: "input" | "output",
): Tool["inputSchema"] {
  const generated = z.toJSONSchema(schema, {
    target: "draft-07",
    io: kind,
  }) as unknown;
  if (
    generated === null ||
    typeof generated !== "object" ||
    (generated as { type?: unknown }).type !== "object"
  ) {
    throw new Error(`Tool ${toolName} ${kind} schema must describe an object`);
  }
  return generated as Tool["inputSchema"];
}

function definitionToTool(definition: AnyToolDefinition): Tool {
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: objectJsonSchema(definition.inputSchema, definition.name, "input"),
    ...(definition.outputSchema
      ? {
          outputSchema: objectJsonSchema(
            definition.outputSchema,
            definition.name,
            "output",
          ),
        }
      : {}),
  };
}

function validationErrorText(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

/** A small mutable registry for tool definitions. */
export class ToolRegistry {
  private readonly definitions: AnyToolDefinition[];

  constructor(definitions: Iterable<AnyToolDefinition> = []) {
    this.definitions = [];
    for (const definition of definitions) {
      this.register(definition);
    }
  }

  register<Args>(definition: ToolDefinition<Args>): this {
    if (this.definitions.some((candidate) => candidate.name === definition.name)) {
      throw new Error(`Duplicate tool name: ${definition.name}`);
    }
    this.definitions.push(definition as AnyToolDefinition);
    return this;
  }

  list(): Tool[] {
    return this.definitions.map(definitionToTool);
  }

  async call(name: string, args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const definition = this.definitions.find((candidate) => candidate.name === name);
    if (!definition) {
      return errorResult(`Unknown tool: ${name}`, undefined, secretsFor(ctx));
    }

    try {
      // No tool may observe a half-initialized identity during startup.
      await ctx.session.waitForStartup(ctx.signal);
      if (
        ctx.session.syncState === "unauthorized" &&
        definition.requiresHomeserver !== false
      ) {
        return errorResult(SYNC_UNAUTHORIZED_MESSAGE, undefined, secretsFor(ctx));
      }
      const parsed = await definition.inputSchema.safeParseAsync(
        args === undefined ? {} : args,
      );
      if (!parsed.success) {
        return errorResult(
          `Invalid arguments for tool ${name}: ${validationErrorText(parsed.error)}`,
          undefined,
          secretsFor(ctx),
        );
      }
      const result = await definition.handler(parsed.data, ctx);
      return redactToolResult(result, secretsFor(ctx));
    } catch (error) {
      return errorResult(errorText(error), undefined, secretsFor(ctx));
    }
  }

}

/** To add a tool, append its definition to this array literal. */
export const tools: AnyToolDefinition[] = [
  matrixStatusTool,
  matrixRoomsTool,
  matrixAttachTool,
  matrixDetachTool,
  matrixInboxTool,
  matrixReadTool,
  matrixSendTool,
];

export function createToolRegistry(
  definitions: Iterable<AnyToolDefinition> = tools,
): ToolRegistry {
  return new ToolRegistry(definitions);
}

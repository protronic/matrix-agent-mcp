import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type * as z from "zod";
import type { Session } from "../session.js";

export interface ToolContext {
  session: Session;
  signal: AbortSignal;
}

export type ToolResult = CallToolResult;

export interface ToolDefinition<Args = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodType<Args>;
  outputSchema?: z.ZodType<Record<string, unknown>>;
  /** False only for tools that can work from local state after sync stops. */
  requiresHomeserver?: boolean;
  handler(args: Args, ctx: ToolContext): Promise<ToolResult> | ToolResult;
}

/** Heterogeneous definitions are erased only at the registry boundary. */
export type AnyToolDefinition = ToolDefinition<any>;

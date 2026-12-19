import { redact, redactValue } from "../log.js";
import type { ToolResult } from "./types.js";

/** Create a text result, optionally accompanied by structured JSON data. */
export function textResult(
  text: string,
  structuredContent?: Record<string, unknown>,
  additionalSecrets: readonly string[] = [],
): ToolResult {
  return {
    content: [{ type: "text", text: redact(text, additionalSecrets) }],
    ...(structuredContent === undefined
      ? {}
      : {
          structuredContent: redactValue(
            structuredContent,
            additionalSecrets,
          ) as Record<string, unknown>,
        }),
  };
}

/** Create an MCP tool error result with redacted text and optional data. */
export function errorResult(
  text: string,
  structuredContent?: Record<string, unknown>,
  additionalSecrets: readonly string[] = [],
): ToolResult {
  return {
    ...textResult(text, structuredContent, additionalSecrets),
    isError: true,
  };
}

/** Apply the secret safety net to every string in a tool result. */
export function redactToolResult(
  result: ToolResult,
  additionalSecrets: readonly string[] = [],
): ToolResult {
  return redactValue(result, additionalSecrets) as ToolResult;
}

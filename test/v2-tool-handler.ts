import { testToolContext, type RequestCustomization } from "@test/authenticated-request.js";
import { Schema } from "effect";
import { McpSchema } from "effect/ai";
import type { ToolContext, ToolConfig } from "@/utils/effect-mcp.js";

/** Decode the wire shape and expose the text convenience property for tool tests. */
export function parseTestToolResult(value: unknown) {
  const result = Schema.decodeUnknownSync(McpSchema.CallToolResult)(value);

  return {
    _meta: result._meta,
    content: result.content,
    structuredContent: result.structuredContent,
    text: result.content.find((item) => item.type === "text")?.text ?? "",
    isError: result.isError ?? false,
  };
}

export type TestToolResult = ReturnType<typeof parseTestToolResult>;

export type ToolArguments = typeof McpSchema.CallTool.payloadSchema.Type.arguments;

export type TestToolHandler = (
  args: ToolArguments,
  requestContext?: RequestCustomization,
) => Promise<TestToolResult>;

type ToolResult = ConstructorParameters<typeof McpSchema.CallToolResult>[0];

export type RawToolHandler = (args: ToolArguments, context: ToolContext) => Promise<ToolResult>;

export type TestToolConfig = ToolConfig<Schema.ConstraintDecoder<unknown>>;

/** Applies the input contract before invoking a raw callback. */
export function wrapV2ToolHandler(
  handler: RawToolHandler,
  config: ToolConfig<Schema.ConstraintDecoder<ToolArguments>>,
): TestToolHandler {
  const invoke = wrapRawV2ToolHandler(handler);

  return async (args, requestContext) => {
    const parsed = Schema.decodeUnknownSync(config.inputSchema)(args);

    return invoke(parsed, requestContext);
  };
}

/** Explicit escape hatch for tests of a callback outside the MCP input boundary. */
export function wrapRawV2ToolHandler(handler: RawToolHandler): TestToolHandler {
  return async (args, requestContext) =>
    parseTestToolResult(await handler(args, testToolContext(requestContext)));
}

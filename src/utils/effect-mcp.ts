import { Context, Effect, Layer, Schema, SchemaAST } from "effect";
import { McpSchema, McpServer } from "effect/ai";

import type { AppError } from "../errors.js";
import { toMcpError } from "./mcp-result.js";
import { toolJsonSchema } from "./schema.js";
import { Shopper, type Props } from "./request-identity.js";

export type Progress = { progressToken: string | number; progress: number; total: number };

export type ToolContext = {
  signal: AbortSignal;
  progressToken?: string | number;
  progress: (progress: Progress) => Effect.Effect<void>;
};

type ToolUi = { resourceUri: string };

type AppMetadata = { ui: ToolUi; "ui/resourceUri"?: string };

type ToolArguments = typeof McpSchema.CallTool.payloadSchema.Type.arguments;

type PromptArguments = Record<string, string | undefined>;

export type ToolConfig<S> = {
  inputSchema: S;
  title?: string;
  description?: string;
  annotations?: McpSchema.ToolAnnotations;
  _meta?: AppMetadata;
};

type ToolProgram<I> = (
  input: I,
  context: ToolContext,
) => Effect.Effect<ConstructorParameters<typeof McpSchema.CallToolResult>[0], AppError>;

type ResourceConfig = { description?: string; mimeType?: string };

type ResourceRead = (uri: URL) => Effect.Effect<McpSchema.ReadResourceResult>;

type Completion = (prefix: string) => Effect.Effect<string[]>;

type PromptFields = Record<string, Schema.ConstraintDecoder<unknown>>;

type PromptConfig<Fields extends PromptFields> = {
  argsSchema: Schema.Struct<Fields>;
  title?: string;
  description?: string;
};

type PromptContent = ConstructorParameters<typeof McpSchema.GetPromptResult>[0];

type Registration = Effect.Effect<void, never, McpServer.McpServer>;

/** Collects this request's definitions for the Effect MCP registration layer. */
export class McpRegistration {
  private readonly definitions: Registration[] = [];

  layer() {
    return Layer.effectDiscard(Effect.all(this.definitions, { discard: true }));
  }

  constructor(private readonly shopper: Props | null = null) {}

  registerTool<S extends Schema.ConstraintDecoder<unknown>>(
    name: string,
    config: ToolConfig<S>,
    program: ToolProgram<NoInfer<S>["Type"]>,
  ) {
    const executor = (input: ToolArguments, context: ToolContext) =>
      Schema.decodeUnknownEffect(config.inputSchema)(input).pipe(
        Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
        Effect.flatMap((parsed) =>
          program(parsed, context).pipe(
            Effect.catch((error) => Effect.sync(() => toMcpError(error))),
            Effect.map((result) => {
              const payload = result.structuredContent;

              return new McpSchema.CallToolResult({
                ...result,
                structuredContent:
                  payload === undefined
                    ? undefined
                    : Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(
                        JSON.stringify(payload),
                      ),
              });
            }),
          ),
        ),
      );

    const inputSchema = toolJsonSchema(config.inputSchema);
    const { title, description, annotations, _meta } = config;

    const tool = new McpSchema.Tool({
      name,
      title,
      description,
      annotations,
      _meta,
      inputSchema: { ...inputSchema, type: "object" },
    });

    this.definitions.push(
      Effect.gen({ self: this }, function* () {
        const registry = yield* McpServer.McpServer;
        yield* registry.addTool({
          tool,
          annotations: Context.empty(),
          handle: (input: ToolArguments) =>
            Effect.gen({ self: this }, function* () {
              const request = yield* McpSchema.McpRequestContext;
              const context = yield* Effect.context();
              const token = request.requestMetadata?.progressToken;

              return yield* Effect.callback<McpSchema.CallToolResult, McpSchema.InvalidParams>(
                (resume, signal) => {
                  resume(
                    executor(input, {
                      signal,
                      progressToken: Schema.is(McpSchema.ProgressToken)(token) ? token : undefined,
                      progress: (progress) =>
                        registry.notifications["notifications/progress"](progress).pipe(
                          Effect.provideContext(context),
                        ),
                    }).pipe(Effect.provideService(Shopper, this.shopper)),
                  );
                },
              );
            }),
        });
      }),
    );

    return { inputSchema: config.inputSchema, executor };
  }

  registerResource(
    name: string,
    uri: string,
    metadata: ResourceConfig,
    readCallback: ResourceRead,
  ) {
    this.definitions.push(
      McpServer.registerResource({
        ...metadata,
        uri,
        name,
        content: Effect.map(
          Effect.suspend(() => readCallback(new URL(uri))).pipe(
            Effect.provideService(Shopper, this.shopper),
          ),
          (value) => McpSchema.ReadResourceResult.make(value),
        ),
      }),
    );

    return { metadata, readCallback };
  }

  registerProductResource(
    name: string,
    metadata: ResourceConfig,
    read: ResourceRead,
    complete: Completion,
  ) {
    const upc = McpSchema.param("upc", Schema.String);

    this.definitions.push(
      McpServer.registerResource`shopping://product/${upc}`({
        name,
        ...metadata,
        content: (uri) =>
          read(new URL(uri)).pipe(
            Effect.provideService(Shopper, this.shopper),
            Effect.map((value) => McpSchema.ReadResourceResult.make(value)),
          ),
        completion: {
          upc: (prefix) => complete(prefix).pipe(Effect.provideService(Shopper, this.shopper)),
        },
      }),
    );

    return { read, complete };
  }

  registerPrompt<const Fields extends PromptFields>(
    name: string,
    config: PromptConfig<Fields>,
    render: (args: Schema.Struct.Type<NoInfer<Fields>>) => PromptContent,
  ) {
    const executor = (args: PromptArguments) =>
      Schema.decodeUnknownEffect(config.argsSchema)(args).pipe(
        Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
        Effect.map((parsed) => new McpSchema.GetPromptResult(render(parsed))),
      );

    this.definitions.push(
      Effect.gen(function* () {
        const registry = yield* McpServer.McpServer;

        yield* registry.addPrompt({
          prompt: new McpSchema.Prompt({
            name,
            title: config.title,
            description: config.description,
            arguments: Object.entries(config.argsSchema.fields).map(([argument, schema]) => {
              const encoded = Schema.toEncoded(schema).ast;

              return {
                name: argument,
                description: SchemaAST.resolveDescription(encoded),
                required: !SchemaAST.isOptional(encoded),
              };
            }),
          }),
          annotations: Context.empty(),
          completions: {},
          handle: executor,
        });
      }),
    );

    return { executor };
  }
}

export function registerEffectAppTool<S extends Schema.ConstraintDecoder<unknown>>(
  server: McpRegistration,
  name: string,
  config: ToolConfig<S>,
  program: ToolProgram<NoInfer<S>["Type"]>,
) {
  const meta = config._meta;

  return server.registerTool(
    name,
    meta ? { ...config, _meta: { ...meta, "ui/resourceUri": meta.ui.resourceUri } } : config,
    program,
  );
}

export const registerEffectTool = registerEffectAppTool;

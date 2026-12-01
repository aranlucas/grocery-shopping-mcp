import { testToolContext } from "@test/authenticated-request.js";
import { Effect } from "effect";
import { vi } from "vitest";
import { McpRegistration } from "@/utils/effect-mcp.js";
import { Shopper, type Props } from "@/utils/request-identity.js";
import {
  parseTestToolResult,
  type TestToolConfig,
  type TestToolHandler,
} from "@test/v2-tool-handler.js";

export type CapturedTool = {
  name: string;
  config: TestToolConfig;
  handler: TestToolHandler;
};

type AuthContext = { props: Props };

export function capturingServer(tools: CapturedTool[], auth: () => AuthContext | undefined) {
  const server = new McpRegistration();
  const register = server.registerTool.bind(server);
  vi.spyOn(server, "registerTool").mockImplementation((name, config, program) => {
    const registered = register(name, config, program);

    tools.push({
      name,
      config: { ...config, inputSchema: registered.inputSchema },
      handler: async (args, context) => {
        const result = await Effect.runPromise(
          registered
            .executor(args, testToolContext(context))
            .pipe(Effect.provideService(Shopper, auth()?.props ?? null)),
        );

        return parseTestToolResult(result);
      },
    });

    return registered;
  });

  return server;
}

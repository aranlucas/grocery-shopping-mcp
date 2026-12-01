import { App } from "@modelcontextprotocol/ext-apps";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import {
  Client,
  InMemoryTransport,
  ProtocolError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Effect, Schema } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { HttpRouter } from "effect/http";
import { McpRegistration } from "@/utils/effect-mcp.js";
import { APP_VIEW_URI, registerViewResource } from "@/utils/view-resource.js";
import { strictFake } from "@test/strict-fake.js";

import { describe, expect, it } from "vitest";

import { callTool, parseToolResult, type ToolCall } from "../../views/shared/types.js";

describe("MCP Apps v2 protocol bridge", () => {
  it("handshakes, routes tool results, and preserves ProtocolError rejections", async () => {
    const [viewTransport, hostTransport] = InMemoryTransport.createLinkedPair();

    const resources = new McpRegistration();
    const html = "<!DOCTYPE html><html>Shopping test</html>";
    const assets = strictFake<Fetcher>({ fetch: async () => new Response(html) });

    registerViewResource(resources, () => ({ ASSETS: assets }), APP_VIEW_URI, "mcp-app.html");
    resources.registerTool(
      "search_products",
      { inputSchema: Schema.Struct({ terms: Schema.Array(Schema.String) }) },
      (_args, context) =>
        Effect.gen(function* () {
          if (context.progressToken !== undefined) {
            yield* context.progress({
              progressToken: context.progressToken,
              progress: 1,
              total: 1,
            });
          }

          return {
            content: [{ type: "text" as const, text: "called search_products" }],
            structuredContent: { accepted: true, name: "search_products" },
          };
        }),
    );

    const server = HttpRouter.toWebHandler(
      McpServer.layerHttpRequestScoped({
        name: "shopping-server-test",
        version: "2.0.0",
        path: "/mcp",
        protocols: [McpProtocol.v2026_07_28],
        registrations: resources.layer(),
      }),
      { disableLogger: true },
    );

    const client = new Client(
      { name: "shopping-client-test", version: "2.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );

    const transport = new StreamableHTTPClientTransport(new URL("https://shopping.example/mcp"), {
      fetch: (input, init) => server.handler(new Request(input, init)),
    });

    const app = new App(
      { name: "shopping-app-test", version: "1.0.0" },
      {},
      {
        autoResize: false,
        strict: true,
      },
    );

    const bridge = new AppBridge(
      client,
      { name: "shopping-host-test", version: "2.0.0" },
      { serverTools: {} },
    );

    let parsedResult: ReturnType<typeof parseToolResult> = null;
    app.ontoolresult = (result) => {
      parsedResult = parseToolResult(result);
    };

    try {
      await client.connect(transport);

      const resource = await client.readResource({ uri: APP_VIEW_URI });
      expect(resource.contents).toEqual([
        {
          uri: APP_VIEW_URI,
          mimeType: "text/html;profile=mcp-app",
          text: html,
          _meta: { ui: { csp: { resourceDomains: ["https://www.kroger.com"] } } },
        },
      ]);

      const progress: number[] = [];
      await client.callTool(
        { name: "search_products", arguments: { terms: ["milk"] } },
        {
          onprogress: (event) => {
            progress.push(event.progress);
          },
        },
      );
      expect(progress).toEqual([1]);

      await Promise.all([app.connect(viewTransport), bridge.connect(hostTransport)]);

      expect(app.getHostVersion()).toEqual({
        name: "shopping-host-test",
        version: "2.0.0",
      });
      expect(app.getHostCapabilities()?.serverTools).toEqual({});

      await bridge.sendToolInput({ arguments: { terms: ["milk"] } });
      await bridge.sendToolResult({
        content: [{ type: "text", text: "Found milk" }],
        _meta: { "dev.aranlucas/view": "search_products" },
        structuredContent: {
          results: [
            {
              term: "milk",
              products: [],
              failed: false,
            },
          ],
          totalProducts: 0,
        },
      });

      expect(parsedResult).toEqual({
        view: "search_products",
        results: [
          {
            term: "milk",
            products: [],
            failed: false,
          },
        ],
        totalProducts: 0,
      });

      const call: ToolCall = {
        name: "search_products",
        arguments: { terms: ["milk"] },
      };

      await expect(callTool(app, call)).resolves.toMatchObject({
        content: [{ type: "text", text: "called search_products" }],
        structuredContent: { accepted: true, name: "search_products" },
      });

      const rejectedCall = callTool(app, {
        name: "set_preferred_store",
        arguments: { storeId: "missing" },
      });

      await expect(rejectedCall).rejects.toMatchObject({
        code: -32602,
        // SAFETY: Vitest consumes this asymmetric matcher; unknown avoids leaking its any return into the expected payload.
        message: expect.stringContaining("set_preferred_store") as unknown,
      });
      await expect(rejectedCall).rejects.toSatisfy((cause) => cause instanceof ProtocolError);
    } finally {
      await Promise.all([app.close(), bridge.close(), client.close(), server.dispose()]);
    }
  });
});

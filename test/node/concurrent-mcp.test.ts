import { setTimeout as delay } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";
import { build } from "vite";
import { expect, it, vi } from "vitest";

import { compatibilityDate, compatibilityFlags } from "../../worker-runtime.ts";

// The Vitest Workers pool forces no_handle_cross_request_promise_resolution.
// Exercise independent fetch events with the deployed compatibility flags instead.
it("serves concurrent MCP requests while sharing one cold signing-key fetch", async () => {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["workerd", "worker", "browser", "module", "production"] },
    build: {
      write: false,
      lib: { entry: "src/index.ts", formats: ["es"], fileName: "worker" },
      rolldownOptions: { external: [/^cloudflare:/, /^node:/] },
    },
  });

  const [bundle] = [result].flat();

  if (!("output" in bundle)) {
    throw new Error("Expected a Worker bundle");
  }

  const issuer = "https://auth.aranlucas.workers.dev/api/auth";
  const resource = "https://example.com/mcp";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256", use: "sig" };

  const token = await new SignJWT({ sub: "user", client_id: "test", scope: "mcp:tools" })
    .setIssuer(issuer)
    .setAudience(resource)
    .setIssuedAt()
    .setExpirationTime("1h")
    .setProtectedHeader({ alg: "RS256", kid: key.kid, typ: "at+jwt" })
    .sign(privateKey);

  const fetchKeys = vi.fn(async () => {
    await delay(50);

    return Response.json({ keys: [key] });
  });

  // Miniflare forwards the local listener's Host header. Restore the public
  // host and provide a synthetic linked account without contacting Auth.
  const entry = `
    import worker from "./worker.js";
    export { CartOperations } from "./worker.js";
    export default {
      fetch(request, env, ctx) {
        const incoming = new Request(request);
        incoming.headers.set("Host", new URL(request.url).host);
        const AUTH = { async accessToken() { return { accessToken: "test", expiresAt: Date.now() + 60000 }; } };
        return worker.fetch(incoming, { ...env, AUTH }, ctx);
      }
    };`;

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate,
      compatibilityFlags,
      modules: [
        { type: "ESModule", path: "entry.js", contents: entry },
        { type: "ESModule", path: "worker.js", contents: bundle.output[0].code },
      ],
      bindings: {
        MCP_RESOURCE_URL: resource,
        BETTER_AUTH_ISSUER: issuer,
        BETTER_AUTH_JWKS_URL: "https://auth.example/jwks",
      },
      durableObjects: { CART_OPERATIONS: { className: "CartOperations", useSQLite: true } },
      d1Databases: ["SHOPPING_DB"],
      outboundService: fetchKeys,
    }),
  );

  try {
    const list = async (id: number) => {
      const response = await mf.dispatchFetch(resource, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id, result: { resultType: "complete" } });
    };

    await Promise.all([list(1), list(2)]);
    expect(fetchKeys).toHaveBeenCalledTimes(1);
  } finally {
    await mf.dispose();
  }
});

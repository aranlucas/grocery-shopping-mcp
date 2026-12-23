import { AUTH_ISSUER } from "@/auth-issuer.js";
import { SELF, env, reset } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Schema } from "effect";
import { McpRegistration } from "@/utils/effect-mcp.js";
import { getProps } from "@/utils/request-identity.js";
import { APP_VIEW_URI } from "@/utils/view-resource.js";
import * as composition from "@/composition.js";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  authSettings,
  authIdentity,
  SigningKeys,
  validateAccessToken,
} from "@/services/better-auth.js";
import { app } from "@/server.js";
import { krogerToken } from "@/services/kroger-token.js";
import {
  fixtureJwksResponse,
  fixtureToken,
  seedKrogerConnection,
} from "@test/better-auth-fixture.js";
import { ensureShoppingSchema } from "@test/d1-schema.js";

const appOrigin = new URL(env.MCP_RESOURCE_URL).origin;

function mcpRequest(token?: string) {
  return new Request(env.MCP_RESOURCE_URL, {
    method: "POST",
    headers: {
      Host: new URL(env.MCP_RESOURCE_URL).host,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "Mcp-Method": "tools/list",
      ...(token ? { Authorization: `Bearer ${token}` } : undefined),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

async function connectClient(token: string) {
  const client = new Client(
    { name: "better-auth-integration", version: "1" },
    { versionNegotiation: { mode: "auto" } },
  );

  await client.connect(
    new StreamableHTTPClientTransport(new URL(env.MCP_RESOURCE_URL), {
      fetch: (input, init) => SELF.fetch(new Request(input, init)),
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
          Host: new URL(env.MCP_RESOURCE_URL).host,
        },
      },
    }),
  );

  return client;
}

describe("Better Auth resource server", () => {
  beforeEach(async () => {
    await reset();
    await env.AUTH.fetch("https://auth-stub/reset");
    vi.stubGlobal(
      "fetch",
      vi.fn(() => fixtureJwksResponse()),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("rejects a conflicting legacy issuer setting", () => {
    const legacy = { ...env, BETTER_AUTH_ISSUER: "https://other.example/api/auth" };

    expect(() => authSettings(legacy)).toThrow(/BETTER_AUTH_ISSUER/u);
  });

  it.each(["ES256", "RS384", "EdDSA"] as const)(
    "rejects %s even with its matching public key",
    async (algorithm) => {
      const url = `https://auth.example/${algorithm}`;
      vi.stubGlobal("fetch", () => fixtureJwksResponse(url, algorithm));
      const token = await fixtureToken("auth-user", {}, "at+jwt", "fixture-key", algorithm);
      await expect(
        Effect.runPromise(
          validateAccessToken(
            { ...env, BETTER_AUTH_JWKS_URL: url },
            env.MCP_RESOURCE_URL,
            token,
          ).pipe(Effect.provide(SigningKeys.layer)),
        ),
      ).rejects.toMatchObject({ reason: { _tag: "AlgorithmNotAllowed" } });
    },
  );

  it("publishes the external issuer and scopes and challenges unauthenticated requests", async () => {
    const metadata = await SELF.fetch(`${appOrigin}/.well-known/oauth-protected-resource`);

    expect(metadata.headers.get("Access-Control-Allow-Origin")).toBe("*");

    expect(await metadata.json()).toMatchObject({
      resource: env.MCP_RESOURCE_URL,
      authorization_servers: [AUTH_ISSUER],
      scopes_supported: ["mcp:tools"],
    });
    const response = await SELF.fetch(mcpRequest());
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${appOrigin}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(response.headers.get("WWW-Authenticate")).not.toContain("invalid_token");
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
    expect(
      await (await SELF.fetch(`${appOrigin}/.well-known/oauth-protected-resource/mcp`)).json(),
    ).toEqual(await (await SELF.fetch(`${appOrigin}/.well-known/oauth-protected-resource`)).json());
  });

  it("allows browser preflight without requiring a token", async () => {
    const response = await SELF.fetch(
      new Request(env.MCP_RESOURCE_URL, {
        method: "OPTIONS",
        headers: {
          Host: new URL(env.MCP_RESOURCE_URL).host,
          Origin: "https://client.example",
          "Access-Control-Request-Headers": "authorization",
        },
      }),
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe("POST,OPTIONS");
    expect(response.headers.get("Access-Control-Allow-Headers")).toBe("authorization");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://client.example");
  });

  it.each([
    "https://attacker.example",
    "http://client.example",
    "https://client.example:8443",
    "null",
  ])(
    "rejects untrusted browser origin %s before authentication and on preflight",
    async (origin) => {
      const responses = await Promise.all(
        ["POST", "OPTIONS"].map((method) =>
          SELF.fetch(
            new Request(env.MCP_RESOURCE_URL, {
              method,
              headers: { Origin: origin },
            }),
          ),
        ),
      );

      for (const response of responses) {
        expect(response.status).toBe(403);
        expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
      }
    },
  );

  it.each([appOrigin, "https://client.example"])(
    "allows approved browser origin %s through the authenticated MCP transport",
    async (origin) => {
      await seedKrogerConnection();
      const request = mcpRequest(await fixtureToken());
      request.headers.set("Origin", origin);
      const response = await SELF.fetch(request);
      expect(response.status).toBe(200);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
      expect(response.headers.get("Vary")).toContain("Origin");
    },
  );

  it("rejects host mismatches before authentication", async () => {
    const request = new Request("https://attacker.example/mcp", {
      method: "POST",
      headers: { Host: "attacker.example" },
    });

    expect((await SELF.fetch(request)).status).toBe(403);
  });

  it("rejects legacy initialization instead of accepting a compatibility session", async () => {
    await seedKrogerConnection();

    const response = await SELF.fetch(
      new Request(env.MCP_RESOURCE_URL, {
        method: "POST",
        headers: {
          Host: new URL(env.MCP_RESOURCE_URL).host,
          Authorization: `Bearer ${await fixtureToken()}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "legacy-client", version: "1" },
          },
        }),
      }),
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("Mcp-Session-Id")).toBeNull();
  });

  it.each([
    "/connect/kroger",
    "/auth/callback",
    "/callback",
    "/authorize",
    "/register",
    "/token",
    "/userinfo",
    "/.well-known/oauth-authorization-server",
  ])("does not expose the old issuer route %s", async (path) => {
    expect((await SELF.fetch(`${appOrigin}${path}`)).status).toBe(404);
  });

  it.each([
    { iss: "https://attacker.example" },
    { aud: "https://another-api.example" },
    { aud: "https://example.com" },
    { sub: undefined },
    { client_id: undefined },
    { client_id: undefined, azp: "authorized-party" },
    { scope: undefined },
    { scope: "" },
    { scope: "mcp:tools  openid" },
    { iat: Math.floor(Date.now() / 1000) + 300 },
    { cnf: { jkt: "unverified-proof" } },
  ])("rejects invalid JWT claims %j", async (claims) => {
    await seedKrogerConnection();
    const token = await fixtureToken("user", claims);
    expect((await SELF.fetch(mcpRequest(token))).status).toBe(401);
  });

  it("challenges an expired MCP token so the client can refresh it", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await fixtureToken("user", { iat: now - 120, exp: now - 60 });
    const response = await SELF.fetch(mcpRequest(token));

    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(response.headers.get("WWW-Authenticate")).toContain("expired");
    expect(await response.json()).toMatchObject({ error: { message: "token expired" } });
  });

  it("rejects opaque credentials and insufficient scopes", async () => {
    expect((await SELF.fetch(mcpRequest("old-user:old-grant:old-secret"))).status).toBe(401);

    const response = await SELF.fetch(mcpRequest(await fixtureToken("user", { scope: "openid" })));

    expect(response.status).toBe(403);
    expect(response.headers.get("WWW-Authenticate")).toContain("insufficient_scope");
  });

  it("rejects a token with a modified signature", async () => {
    const token = await fixtureToken();
    const [header, payload, signature] = token.split(".");
    const tampered = `${header}.${payload}.${signature?.startsWith("A") ? "B" : "A"}${signature?.slice(1)}`;

    expect((await SELF.fetch(mcpRequest(tampered))).status).toBe(401);
  });

  it("rejects ID tokens even when their audience and scopes match the resource", async () => {
    const token = await fixtureToken("user", {}, "JWT");

    expect((await SELF.fetch(mcpRequest(token))).status).toBe(401);
  });

  it("distinguishes a signing-key service outage from invalid credentials", async () => {
    await seedKrogerConnection();
    const warmResponse = await SELF.fetch(mcpRequest(await fixtureToken()));

    expect(warmResponse.status).toBe(200);
    await warmResponse.text();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("key service unavailable");
      }),
    );

    await expect(
      Effect.runPromise(
        validateAccessToken(
          { ...env, BETTER_AUTH_JWKS_URL: "https://unavailable.example/jwks" },
          env.MCP_RESOURCE_URL,
          await fixtureToken(),
        ).pipe(Effect.provide(SigningKeys.layer)),
      ),
    ).rejects.toMatchObject({
      reason: {
        _tag: "KeySetUnavailable",
        cause: { cause: { message: "key service unavailable" } },
      },
    });

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);

    const response = await SELF.fetch(mcpRequest(await fixtureToken()));

    expect(response.status).toBe(503);
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
  });

  it("keeps the verified subject and OAuth client separate from Kroger credentials", async () => {
    const token = await fixtureToken("subject-a", { client_id: "client-a" });

    const validated = await Effect.runPromise(
      validateAccessToken(env, env.MCP_RESOURCE_URL, token).pipe(Effect.provide(SigningKeys.layer)),
    );

    expect(validated).toMatchObject({
      props: authIdentity(AUTH_ISSUER, "subject-a"),
      clientId: "client-a",
      scope: ["mcp:tools"],
    });
    expect(JSON.stringify(validated)).not.toContain("refreshToken");
    expect(JSON.stringify(validated)).not.toContain("kroger-access-token");
  });

  it("keeps the provider's authorized party as the cart client identity", async () => {
    const token = await fixtureToken("subject-a", {
      client_id: "original-client",
      azp: "authorized-party",
    });

    const identity = await Effect.runPromise(
      validateAccessToken(env, env.MCP_RESOURCE_URL, token).pipe(Effect.provide(SigningKeys.layer)),
    );

    expect(identity?.clientId).toBe("authorized-party");
  });

  it("shares a cold signing-key fetch across authenticated requests", async () => {
    const jwksUrl = "https://auth.example/shared-jwks";

    const fetchKeys = vi.fn(async () => {
      await scheduler.wait(1);

      return fixtureJwksResponse(jwksUrl);
    });

    vi.stubGlobal("fetch", fetchKeys);
    await seedKrogerConnection();

    const request = mcpRequest(await fixtureToken());
    const init = { method: request.method, headers: request.headers, body: await request.text() };
    const bindings = { ...env, BETTER_AUTH_JWKS_URL: jwksUrl };

    const responses = await Promise.all([
      app.request("/mcp", init, bindings),
      app.request("/mcp", init, bindings),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(fetchKeys).toHaveBeenCalledTimes(1);
    await Promise.all(responses.map((response) => response.text()));
  });

  it("challenges users to sign in again when Kroger is not linked", async () => {
    const response = await SELF.fetch(mcpRequest(await fixtureToken()));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata");
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(await response.json()).toMatchObject({
      error: { message: "Sign in again to reconnect Kroger." },
    });
  });

  it("returns a service error without a re-login challenge when Auth RPC is unavailable", async () => {
    await env.AUTH.fetch("https://auth-stub/fail");
    const response = await SELF.fetch(mcpRequest(await fixtureToken()));
    expect(response.status).toBe(503);
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
  });

  it.each(["malformed", "expired"])(
    "returns a service error without a re-login challenge for %s Kroger credentials",
    async (failure) => {
      await env.AUTH.fetch("https://auth-stub/seed", {
        method: "POST",
        body: JSON.stringify({
          userId: "auth-user",
          token: {
            accessToken: failure === "malformed" ? "" : "kroger-access-token",
            expiresAt: Date.now() + (failure === "expired" ? -1000 : 1_800_000),
          },
        }),
      });

      const response = await SELF.fetch(mcpRequest(await fixtureToken()));
      expect(response.status).toBe(503);
      expect(response.headers.get("WWW-Authenticate")).toBeNull();
    },
  );

  it("requires re-login after an existing Kroger link is removed", async () => {
    await seedKrogerConnection();
    const token = await fixtureToken();
    expect((await SELF.fetch(mcpRequest(token))).status).toBe(200);
    await env.AUTH.fetch("https://auth-stub/seed", {
      method: "POST",
      body: JSON.stringify({ userId: "auth-user", token: null }),
    });
    const response = await SELF.fetch(mcpRequest(token));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata");
  });

  it.each([
    { grant: "authorization code", clientId: "client-a", extraClaims: {} },
    {
      grant: "token exchange",
      clientId: "exchange-service",
      extraClaims: { sid: "auth-session", reference_id: "auth-reference" },
    },
  ])(
    "passes the verified $grant client and shopping user into the MCP context",
    async ({ clientId, extraClaims }) => {
      await seedKrogerConnection("subject-a");
      vi.spyOn(composition, "buildServer").mockImplementation((_env, context) => {
        const server = new McpRegistration(context.props);
        server.registerTool("probe", { inputSchema: Schema.Struct({}) }, () =>
          Effect.map(getProps, ({ id }) => ({
            content: [
              { type: "text", text: JSON.stringify({ userId: id, clientId: context.clientId }) },
            ],
          })),
        );

        return Effect.succeed(server);
      });

      // Auth's exchange preserves the user/session claims but sets client_id to the exchanging service.
      const client = await connectClient(
        await fixtureToken("subject-a", { ...extraClaims, client_id: clientId }),
      );

      try {
        expect(await client.callTool({ name: "probe", arguments: {} })).toMatchObject({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                userId: authIdentity(AUTH_ISSUER, "subject-a").id,
                clientId,
              }),
            },
          ],
        });
      } finally {
        await client.close();
      }
    },
  );

  it("serves shopping over a real MCP client after linking and isolates auth subjects", async () => {
    await ensureShoppingSchema();
    await seedKrogerConnection("subject-a");
    const token = await fixtureToken("subject-a");

    const client = await connectClient(token);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain("get_shopping_profile");
    expect(tools.find((tool) => tool.name === "search_products")?._meta).toMatchObject({
      ui: { resourceUri: APP_VIEW_URI },
      "ui/resourceUri": APP_VIEW_URI,
    });
    const prompt = await client.getPrompt({ name: "shop_recipe_ingredients", arguments: {} });
    const message = prompt.messages[0]?.content;
    expect(message?.type).toBe("text");
    expect(message?.type === "text" ? message.text : "").toContain("classic apple pie");
    expect(
      (await client.callTool({ name: "get_shopping_profile", arguments: {} })).isError,
    ).toBeFalsy();
    await client.close();
    const other = await SELF.fetch(mcpRequest(await fixtureToken("subject-b")));
    expect(other.status).toBe(401);
    expect(await krogerToken(env, "subject-b")).toBeNull();
  });
});

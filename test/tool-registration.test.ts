import { env } from "cloudflare:test";
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { buildServer } from "@/composition.js";
import { authIdentity } from "@/services/better-auth.js";
import { McpRegistration } from "@/utils/effect-mcp.js";

// A schema created during registration is converted to JSON Schema again on every request.
it("reuses every tool's input schema across requests", async () => {
  const register = vi.spyOn(McpRegistration.prototype, "registerTool");

  const registeredSchemas = async (subject: string) => {
    register.mockClear();

    await Effect.runPromise(
      Effect.scoped(
        buildServer(env, {
          props: {
            id: authIdentity("https://auth.example", subject).id,
            accessToken: "token",
            tokenExpiresAt: Date.now() + 60_000,
          },
          clientId: "client",
          signal: new AbortController().signal,
        }),
      ),
    );

    return new Map(register.mock.calls.map(([name, config]) => [name, config.inputSchema]));
  };

  const first = await registeredSchemas("first");
  const second = await registeredSchemas("second");
  const recreated = [...second].filter(([name, schema]) => first.get(name) !== schema);

  expect(first.size).toBeGreaterThan(0);
  expect(second.size).toBe(first.size);
  expect(recreated.map(([name]) => name)).toEqual([]);
});

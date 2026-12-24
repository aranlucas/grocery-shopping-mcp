/** Several signed-in shoppers calling the real Worker over MCP, for tests of who may do what. */
import type { Client } from "@modelcontextprotocol/client";
import { expect } from "vitest";
import { z } from "zod";
import { createEvalMcpClient } from "@test/evals/harness.js";
import type { ToolArguments } from "@test/v2-tool-handler.js";

export const householdSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  members: z.array(
    z.object({ id: z.string(), name: z.string().nullable(), role: z.string(), isYou: z.boolean() }),
  ),
  invites: z.array(z.object({ code: z.string(), usedCount: z.number(), maxUses: z.number() })),
});

const outcomeSchema = z.object({
  household: householdSchema.nullable(),
  invite: z.object({ code: z.string(), expiresAt: z.string() }).optional(),
});

/** A signed-in shopper with a new identity, calling the real Worker over MCP. */
export async function person(name: string) {
  const subject = `${name}-${crypto.randomUUID()}`;

  return { subject, client: await createEvalMcpClient(subject) };
}

export async function call(client: Client, name: string, args: ToolArguments) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);

  return result.structuredContent;
}

export async function refusal(client: Client, name: string, args: ToolArguments) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).toBe(true);

  return z.object({ error: z.object({ code: z.string() }) }).parse(result.structuredContent, {
    error: () => `${name}: ${JSON.stringify([args, result.content])}`,
  }).error.code;
}

export const change = async (client: Client, input: ToolArguments) =>
  outcomeSchema.parse(await call(client, "manage_household", { change: input }));

export async function household(client: Client, input: ToolArguments) {
  const outcome = await change(client, input);

  if (!outcome.household) {
    throw new Error("Expected a household");
  }

  return { ...outcome.household, code: outcome.invite?.code ?? "" };
}

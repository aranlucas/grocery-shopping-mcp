import type { Client } from "@modelcontextprotocol/client";
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  contentText,
  createEvalMcpClient,
  DEFAULT_STORE_ID,
  installKrogerFetchStub,
  type KrogerFetchStub,
} from "@test/evals/harness.js";
import type { ToolArguments } from "@test/v2-tool-handler.js";

type Attempt = [string, ToolArguments];

const householdSchema = z.object({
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

const listSchema = z.object({
  listId: z.string(),
  name: z.string(),
  version: z.number(),
  status: z.string(),
  householdId: z.string().nullable(),
  items: z.array(z.object({ id: z.string(), productName: z.string(), quantity: z.number() })),
});

const listsSchema = z.object({
  lists: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      status: z.string(),
      householdName: z.string().nullable(),
    }),
  ),
});

let kroger: KrogerFetchStub;

beforeEach(() => {
  kroger = installKrogerFetchStub();
});

afterEach(() => {
  kroger.restore();
});

/** A signed-in shopper with a new identity, calling the real Worker over MCP. */
async function person(name: string) {
  const subject = `${name}-${crypto.randomUUID()}`;

  return { subject, client: await createEvalMcpClient(subject) };
}

async function call(client: Client, name: string, args: ToolArguments) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);

  return result.structuredContent;
}

async function refusal(client: Client, name: string, args: ToolArguments) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).toBe(true);

  return z.object({ error: z.object({ code: z.string() }) }).parse(result.structuredContent, {
    error: () => `${name}: ${JSON.stringify([args, result.content])}`,
  }).error.code;
}

const change = async (client: Client, input: ToolArguments) =>
  outcomeSchema.parse(await call(client, "manage_household", { change: input }));

async function household(client: Client, input: ToolArguments) {
  const outcome = await change(client, input);

  if (!outcome.household) {
    throw new Error("Expected a household");
  }

  return { ...outcome.household, code: outcome.invite?.code ?? "" };
}

const list = async (client: Client, name: string, args: ToolArguments) =>
  listSchema.parse(await call(client, name, args));

const listNames = async (client: Client, args: ToolArguments = {}) =>
  listsSchema.parse(await call(client, "get_shopping_list", args)).lists.map(({ name }) => name);

const milk = { upc: "0001111041700", productName: "Milk", quantity: 1 };

/** An owner and a member of one household, with one list the owner shared. */
async function sharedList() {
  const ana = await person("ana");
  const ben = await person("ben");
  const { id } = await household(ana.client, { type: "create", name: "Home", yourName: "Ana" });
  const { code } = await household(ana.client, { type: "invite", householdId: id });
  const joined = await household(ben.client, { type: "join", code, yourName: "Ben" });

  const shared = await list(ana.client, "create_shopping_list", {
    name: "Weekly",
    items: [milk, { productName: "Bread", quantity: 1 }],
    householdId: id,
  });

  return { ana, ben, householdId: id, code, joined, shared };
}

describe("households over MCP", () => {
  it("shares a list with someone who joins, and never shows a sign-in ID", async () => {
    const { ana, ben, joined, shared } = await sharedList();

    expect(joined).toMatchObject({
      name: "Home",
      role: "member",
      members: [
        { name: "Ana", role: "owner", isYou: false },
        { name: "Ben", role: "member", isYou: true },
      ],
      invites: [],
    });
    expect(await list(ben.client, "get_shopping_list", { listId: shared.listId })).toEqual(shared);
    expect(await listNames(ben.client)).toEqual(["Weekly"]);

    const seen = JSON.stringify([
      await ben.client.callTool({ name: "get_households", arguments: {} }),
      await ben.client.callTool({
        name: "get_shopping_list",
        arguments: { listId: shared.listId },
      }),
    ]);

    expect(seen).not.toContain(ana.subject);
    expect(seen).not.toContain(ben.subject);
  });

  it("refuses every tool to a non-member, without saying the list exists", async () => {
    const { ana, householdId, code, joined, shared } = await sharedList();
    const eve = await person("eve");
    // With a store set, NOT_FOUND below can only be about the list.
    await call(eve.client, "set_preferred_store", { storeId: DEFAULT_STORE_ID });
    const { listId } = shared;
    const itemId = shared.items[0].id;

    const attempts: Array<Attempt> = [
      ["get_shopping_list", { listId }],
      ["check_shopping_list", { listId }],
      ["create_shopping_list", { name: "Copy", sourceListId: listId }],
      ["create_shopping_list", { name: "Planted", items: [milk], householdId }],
      ["update_shopping_list", { listId, add: [milk] }],
      ["update_shopping_list", { listId, change: [{ itemId, checked: true }] }],
      ["update_shopping_list", { listId, expectedVersion: 1, name: "Taken", householdId: null }],
      ["delete_shopping_list", { listId }],
      ...[
        { type: "invite", householdId },
        { type: "revoke_invite", householdId, code },
        { type: "update", householdId, name: "Taken" },
        { type: "update", householdId, yourName: "Eve" },
        { type: "remove_member", householdId, memberId: joined.members[0].id },
        { type: "leave", householdId },
      ].map((input): Attempt => ["manage_household", { change: input }]),
    ];

    expect(
      await Promise.all(attempts.map(([name, args]) => refusal(eve.client, name, args))),
    ).toEqual(attempts.map(() => "NOT_FOUND"));

    // The cart tool answers exactly as it does for a list that never existed.
    const addToCart = async (id: string) => {
      const result = await eve.client.callTool({
        name: "add_shopping_list_to_cart",
        arguments: { listId: id },
      });

      expect(result.isError).toBe(true);

      return contentText(result).replace(id, "");
    };

    expect(await addToCart(listId)).toBe(await addToCart(`list_${"0".repeat(32)}`));

    const own = await list(eve.client, "create_shopping_list", { name: "Mine", items: [milk] });
    expect(
      await refusal(eve.client, "update_shopping_list", { listId: own.listId, householdId }),
    ).toBe("NOT_FOUND");

    expect(await listNames(eve.client, { includeArchived: true })).toEqual(["Mine"]);
    expect(await call(eve.client, "get_households", {})).toEqual({ households: [] });
    expect(await list(ana.client, "get_shopping_list", { listId })).toEqual(shared);
    expect(await listNames(ana.client)).toEqual(["Weekly"]);
    expect(kroger.cartPuts).toEqual([]);
  });

  it("ends a removed member's access at once, for lists they made too", async () => {
    const { ana, ben, householdId, code, joined, shared } = await sharedList();

    const theirs = await list(ben.client, "create_shopping_list", {
      name: "Made by Ben",
      empty: true,
      householdId,
    });

    const memberId = joined.members.find(({ isYou }) => isYou)?.id;
    expect(
      await refusal(ben.client, "manage_household", {
        change: { type: "remove_member", householdId, memberId: joined.members[0].id },
      }),
    ).toBe("FORBIDDEN");

    const after = await household(ana.client, { type: "remove_member", householdId, memberId });
    expect(after.members.map(({ name }) => name)).toEqual(["Ana"]);
    expect(after.invites).toEqual([]);

    const refused = await Promise.all(
      [shared.listId, theirs.listId].flatMap((listId) => [
        refusal(ben.client, "get_shopping_list", { listId }),
        refusal(ben.client, "update_shopping_list", { listId, add: [milk] }),
        refusal(ben.client, "update_shopping_list", {
          listId,
          expectedVersion: 1,
          householdId: null,
        }),
        refusal(ben.client, "delete_shopping_list", { listId }),
      ]),
    );

    expect(new Set(refused)).toEqual(new Set(["NOT_FOUND"]));
    expect(await listNames(ben.client)).toEqual([]);

    // The code Ben used is cancelled too, so removal cannot be undone by rejoining.
    expect(await refusal(ben.client, "manage_household", { change: { type: "join", code } })).toBe(
      "NOT_FOUND",
    );
    expect((await listNames(ana.client)).toSorted()).toEqual(["Made by Ben", "Weekly"]);
  });

  it("stops one member overwriting what another just changed", async () => {
    const { ana, ben, shared } = await sharedList();
    const { listId } = shared;
    const [first, second] = shared.items;

    // Both read version 1. Ana changes the milk first.
    const saved = await list(ana.client, "update_shopping_list", {
      listId,
      expectedVersion: 1,
      change: [{ itemId: first.id, quantity: 3 }],
    });

    expect(
      await Promise.all([
        refusal(ben.client, "update_shopping_list", {
          listId,
          expectedVersion: 1,
          change: [{ itemId: first.id, quantity: 9 }],
        }),
        refusal(ben.client, "update_shopping_list", {
          listId,
          expectedVersion: 1,
          remove: [first.id],
        }),
        refusal(ben.client, "update_shopping_list", {
          listId,
          expectedVersion: 1,
          status: "archived",
        }),
        // Without a version the server cannot tell, so it asks for one.
        refusal(ben.client, "update_shopping_list", {
          listId,
          change: [{ itemId: first.id, quantity: 9 }],
        }),
      ]),
    ).toEqual(["VERSION_CONFLICT", "VERSION_CONFLICT", "VERSION_CONFLICT", "VALIDATION_ERROR"]);
    expect(await list(ben.client, "get_shopping_list", { listId })).toEqual(saved);

    // Edits that lose nobody's work all land, even at the same moment.
    await Promise.all([
      call(ana.client, "update_shopping_list", {
        listId,
        change: [{ itemId: first.id, checked: true }],
      }),
      call(ben.client, "update_shopping_list", { listId, add: [{ productName: "Eggs" }] }),
      call(ben.client, "update_shopping_list", {
        listId,
        expectedVersion: 1,
        change: [{ itemId: second.id, quantity: 2 }],
      }),
    ]);

    expect(await call(ana.client, "get_shopping_list", { listId })).toMatchObject({
      version: 5,
      items: [
        { productName: "Milk", quantity: 3, checked: true },
        { productName: "Bread", quantity: 2, checked: false },
        { productName: "Eggs", quantity: 1, checked: false },
      ],
    });
  });

  it("lets any member archive and restore, but only the creator or an owner take a list away", async () => {
    const { ana, ben, householdId, shared } = await sharedList();
    const { listId } = shared;

    const archived = await list(ben.client, "update_shopping_list", {
      listId,
      expectedVersion: 1,
      status: "archived",
    });

    expect(archived).toMatchObject({ status: "archived", version: 2 });
    expect(await listNames(ana.client)).toEqual([]);
    expect(await listNames(ana.client, { includeArchived: true })).toEqual(["Weekly"]);

    expect(
      await Promise.all([
        refusal(ben.client, "delete_shopping_list", { listId }),
        refusal(ben.client, "update_shopping_list", {
          listId,
          expectedVersion: 2,
          householdId: null,
        }),
      ]),
    ).toEqual(["FORBIDDEN", "FORBIDDEN"]);

    const theirs = await list(ben.client, "create_shopping_list", {
      name: "Party",
      items: [milk],
      householdId,
    });

    // The owner takes Ben's list: it is now the owner's alone.
    const taken = await list(ana.client, "update_shopping_list", {
      listId: theirs.listId,
      expectedVersion: 1,
      householdId: null,
    });

    expect(taken.householdId).toBeNull();
    expect(await refusal(ben.client, "get_shopping_list", { listId: theirs.listId })).toBe(
      "NOT_FOUND",
    );
    expect(await listNames(ana.client)).toEqual(["Party"]);
  });

  it("puts a shared list in the cart of whoever asks", async () => {
    const { ben, shared } = await sharedList();
    await call(ben.client, "add_shopping_list_to_cart", {
      listId: shared.listId,
      storeId: DEFAULT_STORE_ID,
    });
    expect(kroger.allCartItems()).toEqual([{ upc: milk.upc, quantity: 1, modality: "PICKUP" }]);
  });
});

describe("household invites over MCP", () => {
  it("lets in no more people than the limit when they join together", async () => {
    const ana = await person("ana");
    const guests = [await person("b"), await person("c"), await person("d")];
    const { id } = await household(ana.client, { type: "create", name: "Home" });

    const { code } = await household(ana.client, { type: "invite", householdId: id, maxUses: 2 });

    const results = await Promise.all(
      guests.map(({ client }) =>
        client.callTool({
          name: "manage_household",
          arguments: { change: { type: "join", code } },
        }),
      ),
    );

    expect(results.filter(({ isError }) => !isError)).toHaveLength(2);
    expect(results.find(({ isError }) => isError)?.structuredContent).toMatchObject({
      error: { code: "VALIDATION_ERROR" },
    });

    const [home] = z
      .object({ households: z.array(householdSchema) })
      .parse(await call(ana.client, "get_households", {})).households;

    expect(home.members).toHaveLength(3);
  });

  it("accepts a retyped code, and joining twice uses it once", async () => {
    const ana = await person("ana");
    const ben = await person("ben");
    const { id } = await household(ana.client, { type: "create", name: "Home" });
    const { code } = await household(ana.client, { type: "invite", householdId: id });
    expect(code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/u);

    const typed = ` ${code.slice(0, 4).toLowerCase()}-${code.slice(4)} `;
    await household(ben.client, { type: "join", code: typed });
    await household(ben.client, { type: "join", code });

    const home = await household(ana.client, { type: "update", householdId: id, name: "Our home" });
    expect(home).toMatchObject({ name: "Our home", invites: [{ code, usedCount: 1 }] });
    expect(home.members).toHaveLength(2);
  });

  it("refuses expired and revoked codes, and invites from a member", async () => {
    const { ana, ben, householdId, code } = await sharedList();
    const eve = await person("eve");

    expect(
      await refusal(ben.client, "manage_household", { change: { type: "invite", householdId } }),
    ).toBe("FORBIDDEN");

    const { code: expiring } = await household(ana.client, { type: "invite", householdId });
    await env.SHOPPING_DB.prepare("UPDATE household_invites SET expires_at = ? WHERE code = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), expiring)
      .run();
    await change(ana.client, { type: "revoke_invite", householdId, code });

    expect(
      await Promise.all(
        [expiring, code].map((tried) =>
          refusal(eve.client, "manage_household", { change: { type: "join", code: tried } }),
        ),
      ),
    ).toEqual(["VALIDATION_ERROR", "NOT_FOUND"]);
    expect(await call(eve.client, "get_households", {})).toEqual({ households: [] });
  });
});

describe("leaving a household over MCP", () => {
  it("hands ownership on, and keeps the last member while lists remain", async () => {
    const { ana, ben, householdId, shared } = await sharedList();

    expect((await change(ana.client, { type: "leave", householdId })).household).toBeNull();
    expect(await refusal(ana.client, "get_shopping_list", { listId: shared.listId })).toBe(
      "NOT_FOUND",
    );

    const leave = { change: { type: "leave", householdId } };
    expect(await refusal(ben.client, "manage_household", leave)).toBe("VALIDATION_ERROR");

    // Ben is the owner now, so deleting Ana's list is allowed.
    await call(ben.client, "delete_shopping_list", { listId: shared.listId });
    await call(ben.client, "manage_household", leave);
    expect(await call(ben.client, "get_households", {})).toEqual({ households: [] });
  });
});

describe("lists saved before households", () => {
  it("stay personal and active", async () => {
    const ana = await person("ana");

    const { listId } = await list(ana.client, "create_shopping_list", {
      name: "New",
      items: [milk],
    });

    // The columns the previous release writes, for the same shopper.
    await env.SHOPPING_DB.prepare(
      `INSERT INTO shopping_lists (id, user_id, name, items_json, created_at, updated_at, version)
       SELECT id || '-old', user_id, 'Old', items_json, created_at, updated_at, 4
       FROM shopping_lists WHERE id = ?`,
    )
      .bind(listId)
      .run();

    expect((await listNames(ana.client)).toSorted()).toEqual(["New", "Old"]);
    expect(
      await list(ana.client, "update_shopping_list", { listId: `${listId}-old`, name: "Kept" }),
    ).toMatchObject({ name: "Kept", version: 5, status: "active", householdId: null });
  });
});

import type { Client } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { installKrogerFetchStub, type KrogerFetchStub } from "@test/evals/harness.js";
import { call, change, household, person, refusal } from "@test/evals/people.js";
import type { ToolArguments } from "@test/v2-tool-handler.js";

const recipeSchema = z.object({
  recipe: z.looseObject({ id: z.string(), version: z.number(), title: z.string() }),
});

const summariesSchema = z.object({
  recipes: z.array(z.looseObject({ id: z.string(), title: z.string() })),
});

let kroger: KrogerFetchStub;

beforeEach(() => {
  kroger = installKrogerFetchStub();
});

afterEach(() => {
  kroger.restore();
});

const save = async (client: Client, args: ToolArguments) =>
  recipeSchema.parse(await call(client, "save_recipe", args)).recipe;

const read = async (client: Client, recipeId: string) =>
  recipeSchema.parse(await call(client, "get_recipes", { recipeId })).recipe;

const titles = async (client: Client, args: ToolArguments = {}) =>
  summariesSchema.parse(await call(client, "get_recipes", args)).recipes.map(({ title }) => title);

const soup = {
  title: "Soup",
  ingredients: [{ name: "Lentils", quantity: "1 1/2", unit: "cups" }, { name: "Salt" }],
  steps: ["Simmer.", "Season."],
};

/** An owner, a member, and one recipe the owner shared. */
async function sharedRecipe() {
  const ana = await person("ana");
  const ben = await person("ben");
  const { id } = await household(ana.client, { type: "create", name: "Home" });
  const { code } = await household(ana.client, { type: "invite", householdId: id });
  const joined = await household(ben.client, { type: "join", code });
  const recipe = await save(ana.client, { ...soup, householdId: id });

  return { ana, ben, householdId: id, joined, recipe };
}

describe("recipes over MCP", () => {
  it("keeps what was written, and changes only the fields passed", async () => {
    const { client } = await person("ana");
    const saved = await save(client, { ...soup, servings: 4, tags: ["Vegan", "vegan", "Fast"] });

    expect(saved).toMatchObject({
      title: "Soup",
      description: "",
      servings: "4",
      notes: "",
      ingredients: [
        { name: "Lentils", quantity: "1 1/2", unit: "cups", note: "" },
        { name: "Salt", quantity: "", unit: "", note: "" },
      ],
      steps: ["Simmer.", "Season."],
      tags: ["Vegan", "Fast"],
      version: 1,
      status: "active",
      householdId: null,
    });

    const renamed = await save(client, {
      recipeId: saved.id,
      expectedVersion: 1,
      title: "Lentil soup",
      tags: [],
    });

    const { updatedAt: _before, ...before } = saved;
    expect(renamed).toMatchObject({ ...before, title: "Lentil soup", tags: [], version: 2 });
    expect(await read(client, saved.id)).toEqual(renamed);
    expect(await call(client, "get_recipes", {})).toMatchObject({
      recipes: [
        { id: saved.id, title: "Lentil soup", servings: "4", tags: [], ingredientCount: 2 },
      ],
    });
  });

  it("hides an archived recipe until it is restored", async () => {
    const { client } = await person("ana");
    const { id } = await save(client, soup);
    await save(client, { recipeId: id, expectedVersion: 1, status: "archived" });

    expect(await titles(client)).toEqual([]);
    expect(await titles(client, { includeArchived: true })).toEqual(["Soup"]);

    await save(client, { recipeId: id, expectedVersion: 2, status: "active" });
    expect(await titles(client)).toEqual(["Soup"]);
  });

  it("refuses a non-member, and a removed member at once", async () => {
    const { ana, ben, householdId, joined, recipe } = await sharedRecipe();
    const eve = await person("eve");
    const theirs = await save(ben.client, { ...soup, title: "Made by Ben", householdId });

    const attempts = (recipeId: string) => [
      { recipeId, expectedVersion: 1, title: "Taken" },
      { recipeId, expectedVersion: 1, householdId: null },
      { recipeId, expectedVersion: 1, status: "archived" },
      { ...soup, householdId },
    ];

    const refusals = (client: Client, recipeId: string) =>
      Promise.all([
        refusal(client, "get_recipes", { recipeId }),
        ...attempts(recipeId).map((args) => refusal(client, "save_recipe", args)),
      ]);

    expect(new Set(await refusals(eve.client, recipe.id))).toEqual(new Set(["NOT_FOUND"]));
    expect(await titles(eve.client)).toEqual([]);

    const own = await save(eve.client, soup);
    expect(
      await refusal(eve.client, "save_recipe", {
        recipeId: own.id,
        expectedVersion: 1,
        householdId,
      }),
    ).toBe("NOT_FOUND");

    expect((await titles(ben.client)).toSorted()).toEqual(["Made by Ben", "Soup"]);
    await change(ana.client, {
      type: "remove_member",
      householdId,
      memberId: joined.members.find(({ isYou }) => isYou)?.id,
    });

    expect(new Set(await refusals(ben.client, recipe.id))).toEqual(new Set(["NOT_FOUND"]));
    expect(new Set(await refusals(ben.client, theirs.id))).toEqual(new Set(["NOT_FOUND"]));
    expect(await titles(ben.client)).toEqual([]);
    expect(await read(ana.client, recipe.id)).toEqual(recipe);
    expect(await read(ana.client, theirs.id)).toEqual(theirs);
  });

  it("saves one of two edits made from the same version", async () => {
    const { ana, ben, recipe } = await sharedRecipe();
    const edit = { recipeId: recipe.id, expectedVersion: 1 };

    const results = await Promise.all([
      ana.client.callTool({ name: "save_recipe", arguments: { ...edit, notes: "Ana" } }),
      ben.client.callTool({ name: "save_recipe", arguments: { ...edit, notes: "Ben" } }),
    ]);

    const lost = results.find(({ isError }) => isError);
    const won = results.find(({ isError }) => !isError);
    expect(lost?.structuredContent).toMatchObject({ error: { code: "VERSION_CONFLICT" } });
    expect(await read(ana.client, recipe.id)).toEqual(
      recipeSchema.parse(won?.structuredContent).recipe,
    );
  });

  it("lets only the person who saved it or an owner take a recipe away", async () => {
    const { ana, ben, householdId, recipe } = await sharedRecipe();
    const take = { recipeId: recipe.id, expectedVersion: 1, householdId: null };

    expect(await refusal(ben.client, "save_recipe", take)).toBe("FORBIDDEN");

    // A household that still holds a recipe keeps its last member.
    await change(ben.client, { type: "leave", householdId });
    const leave = { change: { type: "leave", householdId } };
    expect(await refusal(ana.client, "manage_household", leave)).toBe("VALIDATION_ERROR");
    await save(ana.client, take);
    await call(ana.client, "manage_household", leave);
    expect(await titles(ana.client)).toEqual(["Soup"]);
  });
});

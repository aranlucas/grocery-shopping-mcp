import { Result, Schema } from "effect";
import { capturingServer, type CapturedTool } from "@test/capturing-server.js";
import { makeContext } from "@test/tools/tool-test-harness.js";
import { z } from "zod";

import { describe, expect, it } from "vitest";

import { registerCartTools } from "@/tools/cart.js";
import { registerHouseholdTools } from "@/tools/households.js";
import { registerInventoryTools } from "@/tools/inventory.js";
import { registerListCheckTools } from "@/tools/list-check.js";
import { registerLocationTools } from "@/tools/location.js";
import { registerMealPlanTools } from "@/tools/meal-plan.js";
import { createD1HouseholdStore } from "@/utils/d1-household-storage.js";
import { createD1RecipeStore } from "@/utils/d1-recipe-storage.js";
import { createD1MealPlanStore } from "@/utils/d1-meal-plan-storage.js";
import { openTestShoppingDatabase } from "@test/d1-schema.js";
import { registerOrderTools } from "@/tools/orders.js";
import { registerProductTools } from "@/tools/product.js";
import { registerRecipeTools } from "@/tools/recipes.js";
import { registerShopTools } from "@/tools/shop.js";
import { registerShoppingListTools } from "@/tools/shopping-list.js";
import { registerWeeklyDealsTools } from "@/tools/weekly-deals.js";
import { APP_VIEW_URI } from "@/utils/view-resource.js";

type TestState = { capturedTools: CapturedTool[] };

const testState: TestState = { capturedTools: [] };

function makeDependencies() {
  const context = makeContext();
  context.server = capturingServer(testState.capturedTools, () => {});

  return context;
}

function resourceUri(tool: CapturedTool): string | undefined {
  const parsed = z
    .object({ ui: z.object({ resourceUri: z.string().optional() }).optional() })
    .safeParse(tool.config._meta);

  return parsed.success ? parsed.data.ui?.resourceUri : undefined;
}

async function registerAllTools() {
  testState.capturedTools.length = 0;
  const deps = makeDependencies();

  registerCartTools(deps.server, deps);
  registerListCheckTools(deps.server, deps);
  registerLocationTools(deps.server, deps);
  registerMealPlanTools(
    deps.server,
    createD1MealPlanStore(await openTestShoppingDatabase(), "contract-user"),
  );
  registerHouseholdTools(
    deps.server,
    createD1HouseholdStore(await openTestShoppingDatabase(), "contract-user"),
  );
  registerRecipeTools(
    deps.server,
    createD1RecipeStore(await openTestShoppingDatabase(), "contract-user"),
  );
  registerProductTools(deps.server, deps);
  registerInventoryTools(deps.server, deps);
  registerOrderTools(deps.server, deps);
  registerShoppingListTools(deps.server, deps);
  registerShopTools(deps.server, deps);
  registerWeeklyDealsTools(deps.server, deps);

  return testState.capturedTools;
}

function toolByName(tools: CapturedTool[], name: string): CapturedTool {
  const tool = tools.find((candidate) => candidate.name === name);

  if (!tool) {
    throw new Error(`Missing tool ${name}`);
  }

  return tool;
}

describe("MCP agent contract", () => {
  it("exposes the redesigned workflow-first tool surface", async () => {
    const toolNames = (await registerAllTools()).map((tool) => tool.name).toSorted();

    expect(toolNames).toEqual([
      "add_shopping_list_to_cart",
      "check_shopping_list",
      "create_meal_plan",
      "create_shopping_list",
      "delete_shopping_list",
      "get_households",
      "get_meal_plan",
      "get_recipes",
      "get_shopping_list",
      "get_shopping_profile",
      "get_weekly_deals",
      "manage_household",
      "prepare_meal_plan",
      "record_order",
      "save_recipe",
      "search_products",
      "search_stores",
      "set_preferred_store",
      "shop_for_items",
      "update_inventory",
      "update_meal_plan",
      "update_shopping_list",
    ]);

    // Folded into the tools above; one home per question.
    for (const removed of [
      "add_shopping_list_items",
      "add_to_inventory",
      "edit_shopping_list_item",
      "get_meal_planning_context",
      "get_product",
      "get_store",
      "remove_from_inventory",
      "view_cart",
    ]) {
      expect(toolNames).not.toContain(removed);
    }

    expect(toolNames).not.toContain("add_to_cart");
    expect(toolNames).not.toContain("add_kitchen_equipment");
    expect(toolNames).not.toContain("add_pantry_items");
    expect(toolNames).not.toContain("clear_kitchen_equipment");
    expect(toolNames).not.toContain("clear_pantry");
    expect(toolNames).not.toContain("get_location_details");
    expect(toolNames).not.toContain("get_product_details");
    expect(toolNames).not.toContain("manage_equipment");
    expect(toolNames).not.toContain("manage_pantry");
    expect(toolNames).not.toContain("mark_order_placed");
    expect(toolNames).not.toContain("plan_meals");
    expect(toolNames).not.toContain("remove_kitchen_equipment");
    expect(toolNames).not.toContain("remove_pantry_items");
    expect(toolNames).not.toContain("search_locations");
    expect(toolNames).not.toContain("set_preferred_location");
  });

  it("publishes compatible MCP App resource metadata", async () => {
    const appTools = (await registerAllTools()).filter((tool) => resourceUri(tool));

    expect(appTools.length).toBeGreaterThan(0);
    expect(appTools.map((tool) => tool.config._meta?.["ui/resourceUri"])).toEqual(
      appTools.map((tool) => resourceUri(tool)),
    );
  });

  it("gives every tool metadata and exact annotations", async () => {
    const tools = await registerAllTools();

    for (const tool of tools) {
      if (tool.name === "get_shopping_profile") {
        continue;
      } // plain registerTool, no app UI

      expect(tool.config.title, `${tool.name} title`).toEqual(expect.any(String));
      expect(tool.config.description, `${tool.name} description`).toEqual(expect.any(String));
      expect(tool.config.description?.length, `${tool.name} description length`).toBeGreaterThan(
        60,
      );
      expect(tool.config.inputSchema, `${tool.name} inputSchema`).toBeDefined();
      expect(tool.config.annotations, `${tool.name} annotations`).toMatchObject({
        // SAFETY: Vitest consumes this asymmetric matcher; unknown avoids leaking its any return into the expected payload.
        readOnlyHint: expect.any(Boolean) as unknown,
        // SAFETY: Vitest consumes this asymmetric matcher; unknown avoids leaking its any return into the expected payload.
        destructiveHint: expect.any(Boolean) as unknown,
        // SAFETY: Vitest consumes this asymmetric matcher; unknown avoids leaking its any return into the expected payload.
        idempotentHint: expect.any(Boolean) as unknown,
        // SAFETY: Vitest consumes this asymmetric matcher; unknown avoids leaking its any return into the expected payload.
        openWorldHint: expect.any(Boolean) as unknown,
      });
    }

    for (const name of [
      "check_shopping_list",
      "get_households",
      "get_recipes",
      "get_shopping_list",
      "get_shopping_profile",
      "get_weekly_deals",
      "search_products",
      "search_stores",
      "shop_for_items",
    ]) {
      expect(toolByName(tools, name).config.annotations?.readOnlyHint, name).toBe(true);
    }

    for (const name of [
      "delete_shopping_list",
      "manage_household",
      "save_recipe",
      "update_inventory",
      "update_shopping_list",
    ]) {
      expect(
        toolByName(tools, name).config.annotations?.destructiveHint,
        `${name} can remove items`,
      ).toBe(true);
    }

    for (const name of [
      "check_shopping_list",
      "get_households",
      "get_recipes",
      "get_shopping_list",
      "get_shopping_profile",
      "search_products",
      "search_stores",
      "shop_for_items",
    ]) {
      expect(
        toolByName(tools, name).config.annotations?.idempotentHint,
        `${name} is a pure read`,
      ).toBe(true);
    }
  });

  it("keeps UI resources paired with every app-backed tool", async () => {
    const tools = await registerAllTools();

    const appBackedTools = [
      "add_shopping_list_to_cart",
      "check_shopping_list",
      "create_shopping_list",
      "delete_shopping_list",
      "get_shopping_list",
      "get_weekly_deals",
      "record_order",
      "search_products",
      "search_stores",
      "set_preferred_store",
      "shop_for_items",
      "update_inventory",
      "update_shopping_list",
    ];

    for (const name of appBackedTools) {
      const tool = toolByName(tools, name);
      expect(resourceUri(tool), `${name} UI resource`).toBe(APP_VIEW_URI);
    }

    const shoppingProfile = toolByName(tools, "get_shopping_profile");
    expect(resourceUri(shoppingProfile)).toBeUndefined();
  });

  it("models product search and shopping list validation in schemas", async () => {
    const tools = await registerAllTools();
    const searchProducts = toolByName(tools, "search_products");
    const createShoppingList = toolByName(tools, "create_shopping_list");

    expect(
      Result.isSuccess(Schema.decodeUnknownResult(searchProducts.config.inputSchema)({})),
    ).toBe(false);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(searchProducts.config.inputSchema)({
          terms: ["0001111041700"],
        }),
      ),
    ).toBe(true);

    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(searchProducts.config.inputSchema)({
          terms: Array.from({ length: 10 }, (_, i) => `term-${i}`),
        }),
      ),
    ).toBe(true);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(searchProducts.config.inputSchema)({
          terms: Array.from({ length: 11 }, (_, i) => `term-${i}`),
        }),
      ),
    ).toBe(false);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(searchProducts.config.inputSchema)({
          terms: ["milk"],
          providers: ["kroger"],
        }),
      ),
    ).toBe(false);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(searchProducts.config.inputSchema)({
          terms: ["milk"],
          stores: { kroger: "70500847" },
        }),
      ),
    ).toBe(false);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(createShoppingList.config.inputSchema)({
          name: "Empty",
          items: [],
        }),
      ),
    ).toBe(false);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(createShoppingList.config.inputSchema)({
          name: "Dinner",
          items: [{ upc: "0001112223334", quantity: 1 }],
        }),
      ),
    ).toBe(true);
    // Plain ingredients can reach a list without a Kroger UPC.
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(createShoppingList.config.inputSchema)({
          name: "Dinner",
          items: [{ productName: "Milk", quantity: 1 }],
        }),
      ),
    ).toBe(true);
    // But an item with neither identifier is not.
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(createShoppingList.config.inputSchema)({
          name: "Dinner",
          items: [{ quantity: 1 }],
        }),
      ),
    ).toBe(false);
  });
});

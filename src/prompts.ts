import type { McpRegistration } from "./utils/effect-mcp.js";
import { Schema, Effect } from "effect";

const planShoppingRouteArgsSchema = Schema.Struct({
  grocery_list: Schema.optional(Schema.String).pipe(
    Schema.annotateEncoded({ description: "Optional grocery list items to organize" }),
  ),
});

const setPreferredStoreArgsSchema = Schema.Struct({
  zip_code: Schema.optional(Schema.String.check(Schema.isBetweenLength(5, 5))).pipe(
    Schema.annotateEncoded({ description: "Optional zip code to search for nearby stores" }),
  ),
});

const shopRecipeIngredientsArgsSchema = Schema.Struct({
  recipe_type: Schema.String.pipe(
    Schema.withDecodingDefaultType(Effect.sync(() => "classic apple pie")),
  ).pipe(Schema.annotateEncoded({ description: "The recipe or dish the user wants to shop for" })),
});

const planMealsFromPantryArgsSchema = Schema.Struct({
  meal_count: Schema.String.pipe(Schema.withDecodingDefaultType(Effect.sync(() => "3"))).pipe(
    Schema.annotateEncoded({ description: "Number of meals to plan" }),
  ),
});

export function registerPrompts(server: McpRegistration) {
  server.registerPrompt(
    "plan_shopping_route",
    {
      title: "Plan Shopping Route",
      description:
        "Plan an efficient in-store shopping route by matching grocery items to product departments and aisle information.",
      argsSchema: planShoppingRouteArgsSchema,
    },
    ({ grocery_list }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: grocery_list
              ? `I have the following grocery list and need help finding the most efficient path through the store:

${grocery_list}

Please help me by:
1. Calling search_products once with all items in its terms array and includeLocation=true to find aisle and shelf locations
2. Organizing the items by department/aisle in a logical order
3. Suggesting an efficient route through the store

IMPORTANT: DO NOT add items to my cart. Only help me organize the shopping path.`
              : `I need help planning a shopping trip. Please help me by:

1. Understanding what items I might need (you can check my pantry, order history, or ask me what I'm looking for)
2. Once we have a list, call search_products once with all items in its terms array and includeLocation=true to find aisle and shelf locations
3. Organize the items by department/aisle in a logical order
4. Suggest an efficient route through the store

IMPORTANT: DO NOT add items to my cart. Only help me organize the shopping path.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "set_preferred_store",
    {
      title: "Set Preferred Store",
      description:
        "Guide the user through finding nearby Kroger/QFC stores and saving one as their preferred store.",
      argsSchema: setPreferredStoreArgsSchema,
    },
    ({ zip_code }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Please help me set my preferred Kroger store location.

${zip_code ? `Search for stores near zip code: ${zip_code}` : "Search for stores near my area"}

Please:
1. Use search_stores to find nearby Kroger/QFC locations
2. Show me the options with their addresses and store IDs
3. Use set_preferred_store after I choose a store

This will make future shopping and product searches more convenient.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "shop_recipe_ingredients",
    {
      title: "Shop Recipe Ingredients",
      description:
        "Help the user turn a recipe or dish idea into shoppable Kroger/QFC ingredients, a shopping list, and optional cart handoff.",
      argsSchema: shopRecipeIngredientsArgsSchema,
    },
    ({ recipe_type }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `I want to make ${recipe_type}. Please help me by:

1. Asking whether I already have a specific recipe; if not, propose a practical ingredient list for ${recipe_type}
2. Calling get_shopping_profile and confirming servings, store and pickup/delivery
3. Saving the chosen recipe with create_meal_plan, keeping explicit recipe units and baseServings
4. Calling search_products for missing ingredients at the plan's store, then update_meal_plan to save my reviewed products and package counts. Confirm pantry quantities in recipe units; inventory quantities have no unit
5. Resolving unavailable ingredients or recording my deliberate exclusions; never silently omit them
6. After my review, calling prepare_meal_plan to save one shopping list, then offering a separate add_shopping_list_to_cart only when I approve. Do not create a second list with create_shopping_list

Please make sure to check product availability at my preferred location before adding to cart.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "plan_meals_from_pantry",
    {
      title: "Plan Meals From Pantry",
      description:
        "Use pantry, expiry, equipment, and recent-order context to draft meal ideas and optionally prepare a shopping list for missing ingredients.",
      argsSchema: planMealsFromPantryArgsSchema,
    },
    ({ meal_count }) => {
      const parsedCount = Number.parseInt(meal_count ?? "3", 10);

      const numberOfMeals = Number.isFinite(parsedCount)
        ? Math.min(Math.max(parsedCount, 1), 7)
        : 3;

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Please plan meals from my pantry.

1. Call get_shopping_profile
2. Use the returned pantry, expiry, equipment, and recent-order context to suggest ${numberOfMeals} meals
3. Prioritize expiring ingredients and exclude expired items
4. Confirm servings, store and pickup/delivery, then save the meals with create_meal_plan so I can resume with get_meal_plan
5. Use update_meal_plan for individual meal changes and ingredient reviews. Confirm pantry quantities in the recipe's unit; do not infer units from inventory. Use explicit product/package choices or my deliberate exclusion reason
6. When I approve the reviewed plan, prepare_meal_plan saves one shopping list. Do not create a second list with create_shopping_list. Adding to the cart requires a separate request

If I ask to plan around sales, call get_shopping_profile with includeWeeklyDeals: true; use my preferred Kroger store or an explicit storeId. Confirm exact products and current prices with search_products before creating the list.

Do not invent pantry contents; use the context returned by get_shopping_profile.`,
            },
          },
        ],
      };
    },
  );
}

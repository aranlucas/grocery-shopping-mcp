import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import { McpRegistration } from "./utils/effect-mcp.js";

import { makeShoppingDatabase } from "./db/effect-d1.js";
import type { AppEnv } from "./env.js";
import type { WaitUntil } from "./services/kroger/client.js";

import { registerPrompts } from "./prompts.js";
import { ProductService } from "./services/kroger/product-service.js";
import { createKrogerClients } from "./services/kroger/client.js";
import { createKrogerRequestLimiter } from "./services/kroger/request-limit.js";
import { createWeeklyDealsCache } from "./services/weekly-deals/cache.js";
import { createWeeklyDealsLoader } from "./services/weekly-deals/runtime.js";
import { registerCartTools } from "./tools/cart.js";
import { registerHouseholdTools } from "./tools/households.js";
import { registerInventoryTools } from "./tools/inventory.js";
import { registerListCheckTools } from "./tools/list-check.js";
import { registerLocationTools } from "./tools/location.js";
import { registerMealPlanTools } from "./tools/meal-plan.js";
import { createD1HouseholdStore } from "./utils/d1-household-storage.js";
import { createD1RecipeStore } from "./utils/d1-recipe-storage.js";
import { createD1MealPlanStore } from "./utils/d1-meal-plan-storage.js";
import { registerOrderTools } from "./tools/orders.js";
import { registerProductTools } from "./tools/product.js";
import { registerRecipeTools } from "./tools/recipes.js";
import { registerShopTools } from "./tools/shop.js";
import { registerShoppingListTools } from "./tools/shopping-list.js";
import { registerWeeklyDealsTools } from "./tools/weekly-deals.js";
import { createD1ShoppingStore } from "./utils/d1-shopping-storage.js";
import { getUserDataKv } from "./utils/kv.js";
import { parseAuthenticatedProps, type Props } from "./utils/request-identity.js";
import { createCartStore } from "./utils/cart-store.js";
import { APP_VIEW_URI, registerViewResource } from "./utils/view-resource.js";

export const SERVER_INFO = {
  name: "grocery-shopping-assistant",
  version: "1.1.0",
} as const;

export const SERVER_OPTIONS = {
  instructions:
    "Use the preferred store. If unset, ask for a ZIP code, then use search_stores and set_preferred_store. Find options with shop_for_items and refine with search_products. Save selected UPCs and package counts. Report unmatched items. Before a cart add, run check_shopping_list; apply only swaps the shopper picks. Delete lists only on request. Households share lists and recipes; pass expectedVersion when editing one. Before meal planning, read get_shopping_profile. Confirm pantry units and purchase quantities. Get approval to prepare_meal_plan and separate approval for add_shopping_list_to_cart. Keep the reviewed store and modality.",
} as const;

export type ShoppingRequest = { props: Props; clientId: string; signal: AbortSignal };

export function buildServer(
  env: AppEnv,
  { props, clientId, signal }: ShoppingRequest,
  waitUntil?: WaitUntil,
) {
  return Effect.gen(function* () {
    const { id: userId } = parseAuthenticatedProps({ props });
    const server = new McpRegistration(props);
    const userDataKv = getUserDataKv(env);
    const shopper = exports.CartOperations.getByName(userId);

    const clients = createKrogerClients(() => props, userDataKv, signal, waitUntil, {
      limiter: createKrogerRequestLimiter(shopper),
    });

    const db = yield* makeShoppingDatabase(env.SHOPPING_DB);

    const shoppingStore = createD1ShoppingStore(db, userId);

    const { preferredLocation, pantry, equipment, orderHistory, shoppingList } = shoppingStore;

    const carts = createCartStore(shopper, clientId);

    const productService = new ProductService(clients.productClient);
    const weeklyDealsCache = createWeeklyDealsCache(userDataKv);

    const loadWeeklyDeals = createWeeklyDealsLoader({
      preferredLocation,
      productClient: clients.productClient,
      weeklyDealsCache,
      waitUntil,
    });

    registerCartTools(server, {
      carts,
      cartClient: clients.cartClient,
      preferredLocation,
      shoppingList,
    });
    registerHouseholdTools(server, createD1HouseholdStore(db, userId));
    registerRecipeTools(server, createD1RecipeStore(db, userId));
    registerInventoryTools(server, {
      updateInventory: shoppingStore.updateInventory,
      loadWeeklyDeals,
      equipment,
      orderHistory,
      pantry,
      preferredLocation,
    });
    registerListCheckTools(server, { productService, preferredLocation, shoppingList });
    registerLocationTools(server, {
      locationClient: clients.locationClient,
      preferredLocation,
    });
    registerMealPlanTools(server, createD1MealPlanStore(db, userId));
    registerOrderTools(server, { orderHistory, preferredLocation });
    registerProductTools(server, {
      productService,
      preferredLocation,
    });
    registerShopTools(server, {
      productClient: clients.productClient,
      weeklyDealsCache,
      pantry,
      preferredLocation,
    });
    registerShoppingListTools(server, {
      weeklyDealsCache,
      pantry,
      preferredLocation,
      productService,
      shoppingList,
    });
    registerWeeklyDealsTools(server, { loadWeeklyDeals });

    registerPrompts(server);
    registerViewResource(server, () => env, APP_VIEW_URI, "mcp-app.html");

    return server;
  });
}

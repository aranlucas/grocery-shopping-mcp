import type { App } from "@modelcontextprotocol/ext-apps/react";
import type { CallToolResult } from "@modelcontextprotocol/client";

import type { WeeklyDealsContent } from "../../src/app-results.js";

export type {
  AddShoppingListToCartContent,
  AppData,
  AppViewName,
  DealData,
  KitchenEquipmentContent,
  KitchenEquipmentItemData,
  ListCheckContent,
  LocationData,
  MealPlanContent,
  MealPlansContent,
  OrderHistoryContent,
  PantryItemData,
  PantryListContent,
  PreferredStoreContent,
  ProductData,
  ProductDetailContent,
  ProductSearchResultsContent,
  ShoppingListContent,
  ShoppingListItemData,
  ShoppingListsContent,
  ShoppingListSummaryData,
  StoreDetailContent,
  StoreResultsContent,
  WeeklyDealsContent,
} from "../../src/app-results.js";

export { parseAppResult as parseToolResult } from "../../src/app-results.js";

import type {
  AddShoppingListToCartArgs,
  CheckShoppingListArgs,
  CreateShoppingListArgs,
  DeleteShoppingListArgs,
  GetShoppingListArgs,
  RecordOrderArgs,
  UpdateInventoryArgs,
  UpdateShoppingListArgs,
} from "../../src/tools/tool-types.js";
import type {
  getMealPlanInputSchema,
  updateMealPlanInputSchema,
  prepareMealPlanInputSchema,
} from "../../src/tools/meal-plan.js";

export type { AddShoppingListToCartArgs };

export type ToolCall =
  | { name: "get_meal_plan"; arguments: (typeof getMealPlanInputSchema)["Encoded"] }
  | { name: "update_meal_plan"; arguments: (typeof updateMealPlanInputSchema)["Encoded"] }
  | { name: "prepare_meal_plan"; arguments: (typeof prepareMealPlanInputSchema)["Encoded"] }
  | { name: "add_shopping_list_to_cart"; arguments: AddShoppingListToCartArgs }
  | { name: "check_shopping_list"; arguments: CheckShoppingListArgs }
  | { name: "create_shopping_list"; arguments: CreateShoppingListArgs }
  | { name: "get_shopping_list"; arguments: GetShoppingListArgs }
  | { name: "update_shopping_list"; arguments: UpdateShoppingListArgs }
  | { name: "delete_shopping_list"; arguments: DeleteShoppingListArgs }
  | { name: "record_order"; arguments: RecordOrderArgs }
  | { name: "update_inventory"; arguments: UpdateInventoryArgs }
  | { name: "set_preferred_store"; arguments: { storeId: string } }
  | { name: "search_stores"; arguments: { storeId: string } }
  | {
      name: "get_weekly_deals";
      arguments: Pick<WeeklyDealsContent, "storeId" | "category"> & { offset?: number };
    }
  | {
      name: "search_products";
      arguments: {
        terms: string[];
        storeId?: string;
        includeLocation?: boolean;
      };
    };

export interface ShoppingAppClient extends Pick<
  App,
  "sendMessage" | "openLink" | "getHostCapabilities" | "requestDisplayMode" | "updateModelContext"
> {
  callServerTool(call: ToolCall): Promise<CallToolResult>;
}

export function callTool(
  app: ShoppingAppClient | null | undefined,
  call: ToolCall,
): Promise<CallToolResult> {
  if (!app) {
    return Promise.reject(new Error("The shopping app is disconnected. Reopen it and try again."));
  }

  return app.callServerTool(call);
}

export async function openExternalLink(
  app: ShoppingAppClient | null | undefined,
  url: string,
): Promise<void> {
  if (!app?.getHostCapabilities()?.openLinks) {
    return;
  }

  await app.openLink({ url });
}

/** Send a user-requested message; callers own visible pending and failure states. */
export async function sendUserMessage(
  app: ShoppingAppClient | null | undefined,
  text: string,
): Promise<void> {
  if (!app) {
    throw new Error("The shopping app is disconnected. Reopen it and try again.");
  }

  const result = await app.sendMessage({
    role: "user",
    content: [{ type: "text", text }],
  });

  if (result.isError) {
    throw new Error("The assistant could not receive your request. Try again.");
  }
}

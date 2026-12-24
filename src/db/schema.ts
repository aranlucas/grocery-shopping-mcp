import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

import type { RecipeContent, RecipeStatus } from "../domain/recipe.js";
import type { MealPlanDraft } from "../domain/meal-plan.js";
import type { OrderRecord, ShoppingList, StoredShoppingListItem } from "../domain/shopping.js";

export const preferredStores = sqliteTable("preferred_stores", {
  userId: text("user_id").primaryKey(),
  locationId: text("location_id").notNull(),
  locationName: text("location_name").notNull(),
  address: text("address").notNull(),
  chain: text("chain").notNull(),
  setAt: text("set_at").notNull(),
});

export const pantryItems = sqliteTable(
  "pantry_items",
  {
    userId: text("user_id").notNull(),
    nameKey: text("name_key").notNull(),
    productName: text("product_name").notNull(),
    quantity: real("quantity").notNull(),
    addedAt: text("added_at").notNull(),
    expiresAt: text("expires_at"),
  },
  (table) => [primaryKey({ columns: [table.userId, table.nameKey] })],
);

export const equipmentItems = sqliteTable(
  "equipment_items",
  {
    userId: text("user_id").notNull(),
    nameKey: text("name_key").notNull(),
    equipmentName: text("equipment_name").notNull(),
    category: text("category"),
    addedAt: text("added_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.nameKey] })],
);

export const households = sqliteTable("households", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
});

export const householdMembers = sqliteTable(
  "household_members",
  {
    householdId: text("household_id")
      .notNull()
      .references(() => households.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    /** Shown to other members in place of the sign-in identity. */
    memberId: text("member_id").notNull().unique(),
    name: text("name"),
    role: text("role").$type<"owner" | "member">().notNull(),
    joinedAt: text("joined_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.householdId, table.userId] }),
    index("household_members_user").on(table.userId),
  ],
);

export const householdInvites = sqliteTable(
  "household_invites",
  {
    code: text("code").primaryKey(),
    householdId: text("household_id")
      .notNull()
      .references(() => households.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    maxUses: integer("max_uses").notNull(),
    usedCount: integer("used_count").notNull().default(0),
  },
  (table) => [index("household_invites_household").on(table.householdId)],
);

export const shoppingLists = sqliteTable(
  "shopping_lists",
  {
    id: text("id").primaryKey(),
    /** Who made the list. A household list belongs to its members, not to this user. */
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    items: text("items_json", { mode: "json" }).$type<StoredShoppingListItem[]>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    version: integer("version").notNull().default(1),
    fulfillment: text("fulfillment_json", { mode: "json" }).$type<ShoppingList["fulfillment"]>(),
    /** Null for a personal list. */
    householdId: text("household_id").references(() => households.id),
    status: text("status").$type<ShoppingList["status"]>().notNull().default("active"),
  },
  (table) => [
    index("shopping_lists_user_updated").on(table.userId, table.updatedAt),
    index("shopping_lists_household_updated").on(table.householdId, table.updatedAt),
  ],
);

export const mealPlans = sqliteTable(
  "meal_plans",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    draft: text("draft_json", { mode: "json" }).$type<MealPlanDraft>().notNull(),
    status: text("status").$type<"draft" | "prepared">().notNull().default("draft"),
    version: integer("version").notNull().default(1),
    shoppingListId: text("shopping_list_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("meal_plans_user_updated").on(table.userId, table.updatedAt)],
);

export const recipes = sqliteTable(
  "recipes",
  {
    id: text("id").primaryKey(),
    /** Who saved the recipe. A household recipe belongs to its members, not to this user. */
    userId: text("user_id").notNull(),
    /** Null for a personal recipe. */
    householdId: text("household_id").references(() => households.id),
    title: text("title").notNull(),
    content: text("content_json", { mode: "json" }).$type<RecipeContent>().notNull(),
    status: text("status").$type<RecipeStatus>().notNull().default("active"),
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("recipes_user_updated").on(table.userId, table.updatedAt),
    index("recipes_household_updated").on(table.householdId, table.updatedAt),
  ],
);

export const orderHistory = sqliteTable(
  "order_history",
  {
    id: text("id").notNull(),
    userId: text("user_id").notNull(),
    record: text("record_json", { mode: "json" }).$type<OrderRecord>().notNull(),
    placedAt: text("placed_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("order_history_user_placed").on(table.userId, table.placedAt),
  ],
);

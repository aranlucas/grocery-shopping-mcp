import { CoercedNumber } from "../utils/schema.js";
import { registerEffectAppTool } from "../utils/effect-mcp.js";
import type { McpRegistration } from "../utils/effect-mcp.js";
import { Schema, Effect } from "effect";

import type { EquipmentItem, PantryItem } from "../domain/shopping.js";
import type {
  ShoppingStore,
  EquipmentStore,
  OrderHistoryStore,
  PantryStore,
  PreferredLocationStore,
} from "../utils/shopping-store.js";

import { appResult } from "../app-results.js";
import {
  formatEquipmentListCompact,
  formatPantryListCompact,
  formatPreferredLocationCompact,
} from "../utils/format-response.js";
import { getProps } from "../utils/request-identity.js";
import { storage } from "../utils/result.js";
import { APP_VIEW_URI } from "../utils/view-resource.js";
import { classifyExpiry } from "../services/expiry.js";
import type { WeeklyDealsLoader } from "../services/weekly-deals/service.js";
import { getMealPlanningDeals } from "./meal-planning-deals.js";
import { coercedBooleanSchema } from "./schemas.js";
import { MAX_INVENTORY_BATCH, storeIdSchema } from "../domain/shopping-schemas.js";
import {
  computeFrequentlyPurchasedItems,
  computeRestockSuggestions,
} from "../services/order-insights.js";

const pantryAddSchema = Schema.Struct({
  name: Schema.Trim.check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(200))
    .pipe(Schema.annotateEncoded({ description: "Item name, e.g. 'Eggs'" })),
  quantity: CoercedNumber.check(Schema.isGreaterThanOrEqualTo(1))
    .check(Schema.isLessThanOrEqualTo(999))
    .pipe(Schema.withDecodingDefaultType(Effect.sync(() => 1))),
  expiresAt: Schema.optional(Schema.String).pipe(
    Schema.annotateEncoded({ description: "ISO expiry date, if known" }),
  ),
});

const pantryRemoveSchema = Schema.Struct({
  name: Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(200)),
  quantity: Schema.optional(
    CoercedNumber.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(999)),
  ).pipe(
    Schema.annotateEncoded({ description: "Amount used up; omit to remove the item entirely" }),
  ),
});

const pantrySetSchema = Schema.Struct({
  name: pantryAddSchema.fields.name,
  quantity: CoercedNumber.check(Schema.isGreaterThanOrEqualTo(0)).check(
    Schema.isLessThanOrEqualTo(999),
  ),
  expiresAt: pantryAddSchema.fields.expiresAt,
});

const equipmentAddSchema = Schema.Struct({
  name: Schema.Trim.check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(200))
    .pipe(Schema.annotateEncoded({ description: "Equipment name, e.g. 'Dutch oven'" })),
  category: Schema.optional(Schema.String.check(Schema.isMaxLength(100))).pipe(
    Schema.annotateEncoded({ description: "e.g. 'Baking'" }),
  ),
});

export const updateInventoryInputSchema = Schema.Struct({
  pantry: Schema.optional(
    Schema.Struct({
      add: Schema.optional(
        Schema.mutable(Schema.Array(pantryAddSchema))
          .check(Schema.isMinLength(1))
          .check(Schema.isMaxLength(MAX_INVENTORY_BATCH)),
      ).pipe(Schema.annotateEncoded({ description: "Food bought or found; increases quantity" })),
      set: Schema.optional(
        Schema.mutable(Schema.Array(pantrySetSchema))
          .check(Schema.isMinLength(1))
          .check(Schema.isMaxLength(MAX_INVENTORY_BATCH)),
      ).pipe(
        Schema.annotateEncoded({
          description: 'Exact amount on hand now ("I have 3 eggs left"); 0 removes the item',
        }),
      ),
      remove: Schema.optional(
        Schema.mutable(Schema.Array(pantryRemoveSchema))
          .check(Schema.isMinLength(1))
          .check(Schema.isMaxLength(MAX_INVENTORY_BATCH)),
      ).pipe(
        Schema.annotateEncoded({
          description:
            'Food used up or thrown out; decreases quantity ("used 6 eggs" is remove Eggs quantity 6)',
        }),
      ),
    }),
  ).pipe(Schema.annotateEncoded({ description: "Food on hand. Names match case-insensitively." })),
  equipment: Schema.optional(
    Schema.Struct({
      add: Schema.optional(
        Schema.mutable(Schema.Array(equipmentAddSchema))
          .check(Schema.isMinLength(1))
          .check(Schema.isMaxLength(MAX_INVENTORY_BATCH)),
      ),
      remove: Schema.optional(
        Schema.mutable(
          Schema.Array(Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(200))),
        )
          .check(Schema.isMinLength(1))
          .check(Schema.isMaxLength(MAX_INVENTORY_BATCH)),
      ).pipe(Schema.annotateEncoded({ description: "Equipment names to remove" })),
    }),
  ).pipe(Schema.annotateEncoded({ description: "Kitchen tools and appliances" })),
}).check(
  Schema.makeFilter(
    (input) =>
      Boolean(
        input.pantry?.add ??
        input.pantry?.set ??
        input.pantry?.remove ??
        input.equipment?.add ??
        input.equipment?.remove,
      ) || "Pass pantry and/or equipment with items to add, set (pantry only) or remove.",
  ),
);

type PantryEntry = (typeof pantrySetSchema)["Type"];

function pantryResponse(text: string, items: PantryItem[], actionDetail: string) {
  return {
    content: [{ type: "text" as const, text }],
    ...appResult("pantry", {
      items,
      actionDetail,
    }),
  };
}

function equipmentResponse(text: string, items: EquipmentItem[], actionDetail: string) {
  return {
    content: [{ type: "text" as const, text }],
    ...appResult("kitchen_equipment", {
      items,
      actionDetail,
    }),
  };
}

export type InventoryToolDependencies = {
  updateInventory: ShoppingStore["updateInventory"];
  loadWeeklyDeals: WeeklyDealsLoader;
  equipment: EquipmentStore;
  orderHistory: OrderHistoryStore;
  pantry: PantryStore;
  preferredLocation: PreferredLocationStore;
};

export function registerInventoryTools(
  server: McpRegistration,
  {
    updateInventory,
    loadWeeklyDeals,
    equipment,
    orderHistory,
    pantry,
    preferredLocation,
  }: InventoryToolDependencies,
): void {
  registerEffectAppTool(
    server,
    "update_inventory",
    {
      title: "Update Inventory",
      description:
        "Update pantry and equipment together. Add food to increase stock. Set food to record the exact amount on hand. Remove food with a quantity to subtract that amount, or omit the quantity to remove it entirely.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: updateInventoryInputSchema,
    },
    ({ pantry: pantryChanges, equipment: equipmentChanges }) =>
      Effect.gen(function* () {
        yield* getProps;
        const now = new Date().toISOString();

        const toPantryItem = ({ name, quantity, expiresAt }: PantryEntry) => ({
          productName: name,
          quantity,
          expiresAt,
          addedAt: now,
        });

        const addPantry = (pantryChanges?.add ?? []).map(toPantryItem);
        const setPantry = (pantryChanges?.set ?? []).map(toPantryItem);

        const consumePantry = pantryChanges?.remove ?? [];

        const addEquipment = (equipmentChanges?.add ?? []).map(({ name, category }) => ({
          equipmentName: name,
          category,
          addedAt: now,
        }));

        const removeEquipment = equipmentChanges?.remove ?? [];

        const updated = yield* updateInventory({
          addPantry,
          setPantry,
          consumePantry,
          addEquipment,
          removeEquipment,
        }).pipe(storage("update inventory"));

        const { unmatchedPantry, unmatchedEquipment } = updated;

        const summary = [
          addPantry.length && `Added ${addPantry.length} pantry item(s).`,
          setPantry.length && `Set ${setPantry.length} pantry quantity(s).`,
          consumePantry.length &&
            `Used or removed ${consumePantry.length - unmatchedPantry.length} pantry item(s).`,
          unmatchedPantry.length && `Not found in pantry: ${unmatchedPantry.join(", ")}.`,
          addEquipment.length && `Added ${addEquipment.length} equipment item(s).`,
          removeEquipment.length &&
            `Removed ${removeEquipment.length - unmatchedEquipment.length} equipment item(s).`,
          unmatchedEquipment.length && `Equipment not found: ${unmatchedEquipment.join(", ")}.`,
        ].filter(Boolean);

        const pantryItems =
          addPantry.length || setPantry.length || consumePantry.length ? updated.pantry : undefined;

        const equipmentItems =
          addEquipment.length || removeEquipment.length ? updated.equipment : undefined;

        const sections = [summary.join(" ")];

        if (pantryItems) {
          sections.push(`Pantry now:\n${formatPantryListCompact(pantryItems)}`);
        }

        if (equipmentItems) {
          sections.push(`Equipment now:\n${formatEquipmentListCompact(equipmentItems)}`);
        }

        const text = sections.join("\n\n");
        const actionDetail = summary.join(" ");

        return pantryItems
          ? pantryResponse(text, pantryItems, actionDetail)
          : equipmentResponse(text, equipmentItems ?? [], actionDetail);
      }),
  );

  registerEffectAppTool(
    server,
    "get_shopping_profile",
    {
      title: "Get Shopping Profile",
      description:
        "Read the preferred store, pantry by expiry, equipment, frequent purchases, and restock suggestions. Use before personalized shopping or meal planning. Set includeWeeklyDeals to plan around sales.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: Schema.Struct({
        includeWeeklyDeals: coercedBooleanSchema
          .pipe(Schema.withDecodingDefaultType(Effect.succeed(false)))
          .pipe(
            Schema.annotateEncoded({ description: "Also include up to 10 of this week's deals" }),
          ),
        storeId: Schema.optional(storeIdSchema).pipe(
          Schema.annotateEncoded({
            description: "Store for weekly deals; defaults to the preferred store",
          }),
        ),
      }),
    },
    ({ includeWeeklyDeals, storeId }) =>
      Effect.gen(function* () {
        yield* getProps;

        const [[preferredStore, pantryItems, equipmentItems, recentOrders], weeklyDeals] =
          yield* Effect.all(
            [
              Effect.all(
                [
                  preferredLocation.get().pipe(storage("fetch preferred store")),
                  pantry.getAll().pipe(storage("fetch pantry")),
                  equipment.getAll().pipe(storage("fetch equipment")),
                  orderHistory.getRecent(50).pipe(storage("fetch order history")),
                ],
                { concurrency: "unbounded" },
              ),
              includeWeeklyDeals
                ? getMealPlanningDeals(loadWeeklyDeals, storeId)
                : Effect.succeed(undefined),
            ],
            { concurrency: "unbounded" },
          );

        const now = Date.now();

        const pantryView = pantryItems
          .map((item) => {
            const expiry = classifyExpiry(item.expiresAt, now);

            return {
              name: item.productName,
              quantity: item.quantity,
              expiresAt: item.expiresAt,
              expiry: expiry.status,
              daysUntil: "daysUntil" in expiry ? expiry.daysUntil : undefined,
            };
          })
          .toSorted(
            (a, b) =>
              (a.daysUntil ?? Number.POSITIVE_INFINITY) - (b.daysUntil ?? Number.POSITIVE_INFINITY),
          );

        const frequentItems = computeFrequentlyPurchasedItems(recentOrders, 10);
        const restockSuggestions = computeRestockSuggestions(recentOrders);

        const parts: string[] = [
          `Preferred store: ${
            preferredStore
              ? formatPreferredLocationCompact(preferredStore)
              : "none set; use search_stores + set_preferred_store"
          }`,
          "",
          "Pantry:",
        ];

        if (pantryView.length === 0) {
          parts.push("- empty");
        }

        for (const item of pantryView) {
          const note =
            item.expiry === "expired"
              ? ` (expired ${String(item.expiresAt)})`
              : item.expiry === "today"
                ? " (expires today)"
                : item.expiresAt
                  ? ` (expires ${item.expiresAt}${item.expiry === "soon" ? ", use soon" : ""})`
                  : "";

          parts.push(`- ${item.name} x${item.quantity}${note}`);
        }

        parts.push("", "Kitchen equipment:");

        if (equipmentItems.length === 0) {
          parts.push("- none");
        }

        for (const item of equipmentItems) {
          parts.push(`- ${item.equipmentName}${item.category ? ` (${item.category})` : ""}`);
        }

        parts.push("", "Frequently purchased:");

        if (frequentItems.length === 0) {
          parts.push("- no order history yet");
        }

        for (const { name, count } of frequentItems) {
          parts.push(`- ${name} (ordered ${count}x)`);
        }

        parts.push("", "Due to restock:");

        if (restockSuggestions.length === 0) {
          parts.push("- nothing due");
        }

        for (const { name, daysSinceLast, medianIntervalDays } of restockSuggestions) {
          parts.push(
            `- ${name} (last bought ${daysSinceLast}d ago, usually every ~${medianIntervalDays}d)`,
          );
        }

        if (weeklyDeals) {
          parts.push(weeklyDeals);
        }

        return {
          content: [{ type: "text" as const, text: parts.join("\n") }],
          structuredContent: {
            preferredStore: preferredStore ?? null,
            pantry: pantryView.map((item) => ({
              name: item.name,
              quantity: item.quantity,
              expiresAt: item.expiresAt,
              expiry: item.expiry,
            })),
            equipment: equipmentItems.map((item) => ({
              name: item.equipmentName,
              category: item.category,
            })),
            frequentlyPurchased: frequentItems,
            restock: restockSuggestions,
          },
        };
      }),
  );
}

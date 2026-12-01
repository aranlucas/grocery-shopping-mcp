import { CoercedNumber, strictStruct } from "../utils/schema.js";
import { registerEffectAppTool } from "../utils/effect-mcp.js";
import type { McpRegistration } from "../utils/effect-mcp.js";
import { Schema, Effect, Result } from "effect";

import type { AppError } from "../errors.js";
import type { ShoppingList, ShoppingListItem, ShoppingListSummary } from "../domain/shopping.js";

import { hasValidPackageCount, PACKAGE_COUNT_MESSAGE } from "../domain/shopping.js";
import { appResult } from "../app-results.js";
import { notFoundError } from "../errors.js";
import { MAX_CATALOG_REQUESTS } from "../services/kroger/catalog-workload.js";
import type { ProductService } from "../services/kroger/product-service.js";
import type { WeeklyDealsCache } from "../services/weekly-deals/cache.js";
import { formatListSize, formatShoppingListItemCompact } from "../utils/format-response.js";
import type {
  PantryStore,
  PreferredLocationStore,
  ShoppingListStore,
} from "../utils/shopping-store.js";
import { getProps } from "../utils/request-identity.js";
import { safeResolveLocationId } from "../utils/resolve-location.js";
import { safeStorage } from "../utils/result.js";
import { APP_VIEW_URI } from "../utils/view-resource.js";
import { getDealsForFlags, getPantryForFlags, itemFlagLabels } from "./item-flags.js";
import { MAX_ITEM_BATCH, upcSchema } from "../domain/shopping-schemas.js";
import { textResult } from "./types.js";

/**
 * One item to write to a list. Exact matches use a normalized UPC.
 * Free-form ingredients can use productName alone.
 */
export const shoppingListItemInputSchema = strictStruct({
  upc: Schema.optional(upcSchema).pipe(
    Schema.annotateEncoded({ description: "13-digit UPC from search_products" }),
  ),
  productName: Schema.optional(
    Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(200)),
  ),
  quantity: Schema.Union([Schema.Finite, Schema.Trim.check(Schema.isMinLength(1))])
    .pipe(
      Schema.decodeTo(
        CoercedNumber.check(Schema.isGreaterThan(0)).check(Schema.isLessThanOrEqualTo(999)),
      ),
    )
    .pipe(Schema.withDecodingDefaultType(Effect.sync(() => 1)))
    .pipe(Schema.annotateEncoded({ description: "Whole packages for matched products" })),
  notes: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  price: Schema.optional(
    CoercedNumber.check(Schema.isGreaterThanOrEqualTo(0)).check(Schema.isLessThanOrEqualTo(10_000)),
  ).pipe(Schema.annotateEncoded({ description: "Unit price, if known" })),
})
  .check(Schema.makeFilter((value) => hasValidPackageCount(value) || PACKAGE_COUNT_MESSAGE))
  .check(
    Schema.makeFilter(
      (item) => Boolean(item.upc ?? item.productName) || "Each item needs a UPC or a productName.",
    ),
  );

const listIdSchema = Schema.Trim.check(Schema.isMinLength(1));

const itemIdSchema = Schema.Trim.check(Schema.isMinLength(1));

export const createShoppingListInputSchema = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(200))
    .pipe(Schema.annotateEncoded({ description: "List label, e.g. 'Tuesday dinner'." })),
  items: Schema.mutable(Schema.Array(shoppingListItemInputSchema))
    .check(Schema.isMinLength(1, { message: "Shopping list must include at least one item" }))
    .check(Schema.isMaxLength(MAX_CATALOG_REQUESTS)),
});

const shoppingListItemChangeSchema = strictStruct({
  upc: Schema.optional(upcSchema).pipe(
    Schema.annotateEncoded({ description: "Selected UPC from shop_for_items or search_products" }),
  ),
  itemId: itemIdSchema,
  productName: Schema.optional(
    Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(200)),
  ),
  quantity: Schema.optional(
    Schema.Union([Schema.Finite, Schema.Trim.check(Schema.isMinLength(1))]).pipe(
      Schema.decodeTo(
        CoercedNumber.check(Schema.isGreaterThanOrEqualTo(0)).check(
          Schema.isLessThanOrEqualTo(999),
        ),
      ),
    ),
  ).pipe(Schema.annotateEncoded({ description: "0 removes the item" })),
  notes: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  checked: Schema.optional(Schema.Boolean),
});

export const updateShoppingListInputSchema = Schema.Struct({
  listId: listIdSchema,
  add: Schema.optional(
    Schema.mutable(Schema.Array(shoppingListItemInputSchema))
      .check(Schema.isMinLength(1))
      .check(Schema.isMaxLength(MAX_CATALOG_REQUESTS)),
  ),
  change: Schema.optional(
    Schema.mutable(Schema.Array(shoppingListItemChangeSchema))
      .check(Schema.isMinLength(1))
      .check(Schema.isMaxLength(MAX_ITEM_BATCH)),
  ).pipe(Schema.annotateEncoded({ description: "Only the fields you pass change" })),
  remove: Schema.optional(
    Schema.mutable(Schema.Array(itemIdSchema))
      .check(Schema.isMinLength(1))
      .check(Schema.isMaxLength(MAX_ITEM_BATCH)),
  ).pipe(Schema.annotateEncoded({ description: "itemIds (or exact item names) to delete" })),
}).check(
  Schema.makeFilter(
    (input) =>
      Boolean(input.add ?? input.change ?? input.remove) ||
      "Pass at least one of add, change, or remove.",
  ),
);

export const deleteShoppingListInputSchema = Schema.Struct({
  listId: listIdSchema.pipe(
    Schema.annotateEncoded({ description: "listId from get_shopping_list" }),
  ),
});

export const getShoppingListInputSchema = Schema.Struct({
  listId: Schema.optional(listIdSchema),
  name: Schema.optional(
    Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(200)),
  ).pipe(Schema.annotateEncoded({ description: "List name, instead of listId" })),
});

type ShoppingListItemInput = (typeof shoppingListItemInputSchema)["Type"];

export type ShoppingListProductService = Pick<ProductService, "enrichProductNames">;

export type ShoppingListToolDependencies = {
  weeklyDealsCache: WeeklyDealsCache;
  pantry: PantryStore;
  preferredLocation: PreferredLocationStore;
  productService: ShoppingListProductService;
  shoppingList: ShoppingListStore;
};

async function toStoredItems(
  productService: ShoppingListProductService,
  items: ShoppingListItemInput[],
): Promise<Result.Result<ShoppingListItem[], AppError>> {
  const missingUpcs = items.flatMap((item) => (!item.productName && item.upc ? [item.upc] : []));

  const enriched = await productService.enrichProductNames(missingUpcs);

  return Result.map(enriched, (names) => {
    const nameByUpc = new Map(missingUpcs.map((upc, index) => [upc, names[index]]));

    return items.map((item) => {
      const stored: ShoppingListItem = {
        productName: item.productName ?? (item.upc ? (nameByUpc.get(item.upc) ?? item.upc) : ""),
        quantity: item.quantity,
      };

      if (item.upc !== undefined) {
        stored.upc = item.upc;
      }

      if (item.notes !== undefined) {
        stored.notes = item.notes;
      }

      if (item.price !== undefined) {
        stored.price = item.price;
      }

      return stored;
    });
  });
}

export type CreateShoppingListResult = { listId: string; list: ShoppingList };

/**
 * Persists a list and returns the storage-owned id shown to the model. The
 * storage creates the durable id, so the returned record is authoritative.
 */
export function createShoppingListRecord(
  shoppingList: ShoppingListStore,
  name: string,
  items: ShoppingListItem[],
): Promise<Result.Result<CreateShoppingListResult, AppError>> {
  return safeStorage(() => shoppingList.create({ name, items }), "create shopping list").then(
    Result.map((list) => ({ listId: list.id, list })),
  );
}

export function shoppingListViewResult(list: ShoppingList, text: string) {
  return {
    content: [{ type: "text" as const, text }],
    ...appResult("create_shopping_list", {
      listId: list.id,
      name: list.name,
      items: list.items,
      fulfillment: list.fulfillment,
    }),
  };
}

function listItemLines(list: ShoppingList): string {
  return list.items
    .map(
      (item, index) =>
        `${index + 1}. itemId=${item.id} ${formatShoppingListItemCompact(item)}${item.checked ? " | checked off" : ""}`,
    )
    .join("\n");
}

function describeList(list: ShoppingList): string {
  if (list.items.length === 0) {
    return `Shopping list "${list.name}" (listId=${list.id}) is empty. Add items with update_shopping_list.`;
  }

  return `Shopping list "${list.name}" (listId=${list.id}) has ${formatListSize(list.items)}.\n\n${listItemLines(list)}`;
}

function listSummaryLines(lists: ShoppingListSummary[]): string {
  return lists
    .map(
      (list, index) => `${index + 1}. listId=${list.id} "${list.name}" (${list.itemCount} items)`,
    )
    .join("\n");
}

function shoppingListsViewResult(lists: ShoppingListSummary[], text: string) {
  return {
    content: [{ type: "text" as const, text }],
    ...appResult("shopping_lists", { lists }),
  };
}

export function matchListsByName(
  lists: ShoppingListSummary[],
  name: string,
): ShoppingListSummary[] {
  const query = name.trim().toLowerCase();
  const exact = lists.filter((list) => list.name.toLowerCase() === query);

  if (exact.length > 0) {
    return exact;
  }

  return lists.filter((list) => list.name.toLowerCase().includes(query));
}

export function registerShoppingListTools(
  server: McpRegistration,
  {
    weeklyDealsCache,
    pantry: pantryStore,
    preferredLocation,
    productService,
    shoppingList,
  }: ShoppingListToolDependencies,
): void {
  registerEffectAppTool(
    server,
    "create_shopping_list",
    {
      title: "Create Shopping List",
      description:
        'Creates a NEW named shopping list; use get_shopping_list then update_shopping_list to append to an existing list. Returns `listId` for add_shopping_list_to_cart. Give exact Kroger items their `upc` from search_products, and use `productName` for free text. Example: {"name":"Tuesday dinner","items":[{"upc":"0001111041700","productName":"Milk","quantity":1}]}',
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: createShoppingListInputSchema,
    },
    ({ name: listName, items }) =>
      Effect.gen(function* () {
        yield* getProps;

        const enriched = yield* Effect.promise(() => toStoredItems(productService, items));

        if (Result.isFailure(enriched)) {
          return yield* Effect.fail(enriched.failure);
        }

        const enrichedItems = enriched.success;

        // Best-effort pantry/deal flags (see item-flags.ts): a storage/cache
        // miss or error yields no flag, never a failed tool call. Location is
        // resolved best-effort too — no preferred store just means no deal
        // flags, not an error for this tool.
        const [pantryItems, resolvedLocation] = yield* Effect.promise(() =>
          Promise.all([
            getPantryForFlags(pantryStore),
            safeResolveLocationId(preferredLocation, undefined),
          ]),
        );

        const locationId = Result.isSuccess(resolvedLocation)
          ? resolvedLocation.success.locationId
          : undefined;

        const deals = yield* Effect.promise(() => getDealsForFlags(weeklyDealsCache, locationId));

        const lines = enrichedItems
          .map((item, index) => {
            const flags = itemFlagLabels(item.productName, pantryItems, deals);
            const base = formatShoppingListItemCompact(item);

            const suffixed = flags.length > 0 ? `${base} | ${flags.join(" | ")}` : base;

            return `${index + 1}. ${suffixed}`;
          })
          .join("\n");

        const result = yield* Effect.promise(() =>
          createShoppingListRecord(shoppingList, listName, enrichedItems),
        );

        if (Result.isFailure(result)) {
          return yield* Effect.fail(result.failure);
        }

        const { listId, list } = result.success;

        return {
          content: [
            {
              type: "text" as const,
              text: `Created shopping list "${listName}" with ${formatListSize(enrichedItems)}. listId=${listId}\n\n${lines}`,
            },
          ],
          ...appResult("create_shopping_list", {
            listId,
            name: list.name,
            items: list.items,
          }),
        };
      }),
  );

  registerEffectAppTool(
    server,
    "get_shopping_list",
    {
      title: "Get Shopping List",
      description:
        "With listId or name, reads that list's items and `itemId`s. With neither, lists every saved list and its `listId`.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: getShoppingListInputSchema,
    },
    ({ listId, name }) =>
      Effect.gen(function* () {
        let resolvedId = listId;

        if (!resolvedId) {
          const result = yield* Effect.promise(() =>
            safeStorage(() => shoppingList.list(), "read shopping lists"),
          );

          if (Result.isFailure(result)) {
            return yield* Effect.fail(result.failure);
          }

          const lists = result.success;

          if (!name) {
            if (lists.length === 0) {
              return shoppingListsViewResult(
                [],
                "No saved lists yet. Create one with create_shopping_list.",
              );
            }

            return shoppingListsViewResult(
              lists,
              `${lists.length} shopping list(s).\n\n${listSummaryLines(lists)}`,
            );
          }

          const matches = matchListsByName(lists, name);

          if (matches.length === 0) {
            return yield* Effect.fail(
              notFoundError(
                `No list named "${name}". Call get_shopping_list with no arguments to see every list.`,
              ),
            );
          }

          if (matches.length > 1) {
            return shoppingListsViewResult(
              matches,
              `${matches.length} lists match "${name}". Pass the listId you want.\n\n${listSummaryLines(matches)}`,
            );
          }

          resolvedId = matches[0].id;
        }

        const listIdToRead = resolvedId;

        const result = yield* Effect.promise(() =>
          safeStorage(() => shoppingList.get(listIdToRead), "read shopping list"),
        );

        if (Result.isFailure(result)) {
          return yield* Effect.fail(result.failure);
        }

        const list = result.success;

        if (!list) {
          return yield* Effect.fail(
            notFoundError(
              `No list with listId=${listIdToRead}. Call get_shopping_list with no listId.`,
            ),
          );
        }

        return shoppingListViewResult(list, describeList(list));
      }),
  );

  registerEffectAppTool(
    server,
    "update_shopping_list",
    {
      title: "Update Shopping List",
      description:
        "Edits a saved list in one call: add items, change existing items (upc to match a product, quantity, productName, notes, checked:true to check off), and remove items. itemIds come from get_shopping_list.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: false,

        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: updateShoppingListInputSchema,
    },
    ({ listId, add, change: requestedChanges, remove: requested }) =>
      Effect.gen(function* () {
        const additions = add
          ? yield* Effect.promise(() => toStoredItems(productService, add))
          : Result.succeed([]);

        if (Result.isFailure(additions)) {
          return yield* Effect.fail(additions.failure);
        }

        const changes = requestedChanges ?? [];

        const result = yield* Effect.promise(() =>
          safeStorage(
            () =>
              shoppingList.edit(listId, {
                add: additions.success,
                change: changes.filter((entry) => entry.quantity !== 0),
                remove: [
                  ...(requested ?? []),
                  ...changes.filter((entry) => entry.quantity === 0).map((entry) => entry.itemId),
                ],
              }),
            "edit shopping list",
          ),
        );

        if (Result.isFailure(result)) {
          return yield* Effect.fail(result.failure);
        }

        const { list, added, changed, removed } = result.success;

        const summary = [
          ...removed.map((id) => `Removed itemId=${id}.`),
          ...changed.map(
            (item) =>
              `Updated itemId=${item.id}: ${formatShoppingListItemCompact(item)}${item.checked ? " | checked off" : ""}`,
          ),
          ...added.map((item) => `Added itemId=${item.id}: ${formatShoppingListItemCompact(item)}`),
        ];

        return shoppingListViewResult(
          list,
          `Updated listId=${listId}:\n${summary.join("\n")}\n\nList now has ${formatListSize(list.items)}.`,
        );
      }),
  );

  registerEffectAppTool(
    server,
    "delete_shopping_list",
    {
      title: "Delete Shopping List",
      description:
        "Permanently deletes one saved list. Only call when the shopper asks to delete that list. Does not change the Kroger cart; a prepared meal plan keeps its status and will not recreate the list. Returns the remaining lists.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: deleteShoppingListInputSchema,
    },
    ({ listId }) =>
      Effect.gen(function* () {
        const deleted = yield* Effect.promise(() =>
          safeStorage(() => shoppingList.delete(listId), "delete shopping list"),
        );

        if (Result.isFailure(deleted)) {
          return yield* Effect.fail(deleted.failure);
        }

        if (!deleted.success) {
          return yield* Effect.fail(
            notFoundError(
              `No list with listId=${listId}; nothing was deleted. Call get_shopping_list with no arguments to see your lists.`,
            ),
          );
        }

        const text = `Deleted shopping list "${deleted.success.name}" (listId=${deleted.success.id}).`;

        // The delete already committed, so a failed re-read only drops the view.
        const remaining = yield* Effect.promise(() =>
          safeStorage(() => shoppingList.list(), "read shopping lists"),
        );

        if (Result.isFailure(remaining)) {
          return textResult(text);
        }

        return shoppingListsViewResult(
          remaining.success,
          `${text} ${remaining.success.length} list(s) remain.`,
        );
      }),
  );
}

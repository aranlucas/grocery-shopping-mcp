import { CoercedNumber, strictStruct } from "../utils/schema.js";
import { registerEffectAppTool } from "../utils/effect-mcp.js";
import type { McpRegistration } from "../utils/effect-mcp.js";
import { Schema, Effect, Option } from "effect";

import type { AppError } from "../errors.js";
import type { ShoppingList, ShoppingListItem, ShoppingListSummary } from "../domain/shopping.js";

import { hasValidPackageCount, PACKAGE_COUNT_MESSAGE } from "../domain/shopping.js";
import { appResult, type AppResultPayloads } from "../app-results.js";
import { notFoundError } from "../errors.js";
import { MAX_CATALOG_REQUESTS } from "../services/kroger/catalog-workload.js";
import type { ProductService } from "../services/kroger/product-service.js";
import type { WeeklyDealsCache } from "../services/weekly-deals/cache.js";
import {
  formatListSize,
  formatShoppingListItemCompact,
  RETAILER_TEXT_NOTICE,
} from "../utils/format-response.js";
import type {
  PantryStore,
  PreferredLocationStore,
  ShoppingListStore,
} from "../utils/shopping-store.js";
import { offsetSchema, pageNote, pageOf, pagePosition, type Page } from "../utils/paging.js";
import { getProps } from "../utils/request-identity.js";
import { resolveLocation } from "../utils/resolve-location.js";
import { storage } from "../utils/result.js";
import { APP_VIEW_URI } from "../utils/view-resource.js";
import { getDealsForFlags, getPantryForFlags, itemFlagLabels, RELATED_AD } from "./item-flags.js";
import { expectedVersionSchema, MAX_ITEM_BATCH, upcSchema } from "../domain/shopping-schemas.js";
import { coercedBooleanSchema } from "./schemas.js";
import { textResult } from "./types.js";

const priceSchema = CoercedNumber.check(Schema.isGreaterThanOrEqualTo(0)).check(
  Schema.isLessThanOrEqualTo(10_000),
);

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
  price: Schema.optional(priceSchema).pipe(
    Schema.annotateEncoded({ description: "Unit price, if known" }),
  ),
})
  .check(Schema.makeFilter((value) => hasValidPackageCount(value) || PACKAGE_COUNT_MESSAGE))
  .check(
    Schema.makeFilter(
      (item) => Boolean(item.upc ?? item.productName) || "Each item needs a UPC or a productName.",
    ),
  );

const listIdSchema = Schema.Trim.check(Schema.isMinLength(1));

const itemIdSchema = Schema.Trim.check(Schema.isMinLength(1));

const householdIdSchema = Schema.Trim.check(Schema.isMinLength(1));

const listNameSchema = Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(200));

export const createShoppingListInputSchema = Schema.Struct({
  name: listNameSchema.pipe(
    Schema.annotateEncoded({ description: "List label, e.g. 'Tuesday dinner'." }),
  ),
  householdId: Schema.optional(householdIdSchema).pipe(
    Schema.annotateEncoded({ description: "Share the new list with this household" }),
  ),
  empty: Schema.optional(Schema.Literal(true)).pipe(
    Schema.annotateEncoded({ description: "Start with no items, instead of items" }),
  ),
  sourceListId: Schema.optional(listIdSchema).pipe(
    Schema.annotateEncoded({ description: "Saved list to copy instead of supplying items" }),
  ),
  items: Schema.optional(
    Schema.mutable(Schema.Array(shoppingListItemInputSchema))
      .check(Schema.isMinLength(1, { message: "Shopping list must include at least one item" }))
      .check(Schema.isMaxLength(MAX_CATALOG_REQUESTS)),
  ),
}).check(
  Schema.makeFilter(
    ({ items, sourceListId, empty }) =>
      [items, sourceListId, empty].filter((source) => source !== undefined).length === 1 ||
      "Pass either items or sourceListId, but not both. For a list with no items yet, pass empty: true instead.",
  ),
);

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
  price: Schema.optional(priceSchema).pipe(
    Schema.annotateEncoded({ description: "Unit price of a new upc; the old price is dropped" }),
  ),
  replacesUpc: Schema.optional(upcSchema).pipe(
    Schema.annotateEncoded({ description: "For a swap: change only if the item has this UPC" }),
  ),
});

export const updateShoppingListInputSchema = Schema.Struct({
  listId: listIdSchema,
  expectedVersion: Schema.optional(expectedVersionSchema).pipe(
    Schema.annotateEncoded({
      description:
        "`version` you last read. Fails with VERSION_CONFLICT if what you edit changed since. Shared lists need it, except to add or check off items.",
    }),
  ),
  name: Schema.optional(Schema.Trim.pipe(Schema.decodeTo(listNameSchema))).pipe(
    Schema.annotateEncoded({ description: "New list name" }),
  ),
  status: Schema.optional(Schema.Literals(["active", "archived"])).pipe(
    Schema.annotateEncoded({ description: "archived hides the list; active restores it" }),
  ),
  householdId: Schema.optional(Schema.NullOr(householdIdSchema)).pipe(
    Schema.annotateEncoded({ description: "Share with this household; null makes it personal" }),
  ),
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
    ({ listId: _listId, expectedVersion: _expectedVersion, ...edit }) =>
      Object.values(edit).some((value) => value !== undefined) ||
      "Pass at least one of name, status, householdId, add, change, or remove.",
  ),
);

export const deleteShoppingListInputSchema = Schema.Struct({
  listId: listIdSchema.pipe(
    Schema.annotateEncoded({ description: "listId from get_shopping_list" }),
  ),
});

const LISTS_PER_PAGE = 50;

export const getShoppingListInputSchema = Schema.Struct({
  listId: Schema.optional(listIdSchema),
  name: Schema.optional(
    Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(200)),
  ).pipe(Schema.annotateEncoded({ description: "List name, instead of listId" })),
  includeArchived: Schema.optional(coercedBooleanSchema),
  offset: offsetSchema("Lists to skip; pass the nextOffset from the previous page"),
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

function toStoredItems(
  productService: ShoppingListProductService,
  items: ShoppingListItemInput[],
): Effect.Effect<ShoppingListItem[], AppError> {
  const missingUpcs = items.flatMap((item) => (!item.productName && item.upc ? [item.upc] : []));

  return Effect.map(productService.enrichProductNames(missingUpcs), (names) => {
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
  householdId?: string,
): Effect.Effect<CreateShoppingListResult, AppError> {
  return shoppingList.create({ name, items, householdId }).pipe(
    storage("create shopping list"),
    Effect.map((list) => ({ listId: list.id, list })),
  );
}

export function shoppingListViewResult(list: ShoppingList, text: string) {
  return {
    content: [{ type: "text" as const, text }],
    ...appResult("create_shopping_list", {
      listId: list.id,
      name: list.name,
      version: list.version,
      createdAt: list.createdAt,
      updatedAt: list.updatedAt,
      status: list.status,
      householdId: list.householdId,
      items: list.items.map(({ changedInVersion: _internal, ...item }) => item),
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

/** Items with a UPC may be named by the catalog. */
function withRetailerNotice(text: string, items: ShoppingListItem[], quotesAd = false): string {
  return quotesAd || items.some((item) => item.upc) ? `${RETAILER_TEXT_NOTICE}\n${text}` : text;
}

function describeList(list: ShoppingList): string {
  const shared = list.householdId ? `, shared with householdId=${list.householdId}` : "";
  const label = `(listId=${list.id}, version=${list.version}${shared}${list.status === "archived" ? ", archived" : ""})`;

  if (list.items.length === 0) {
    return `Shopping list "${list.name}" ${label} is empty. Add items with update_shopping_list.`;
  }

  return `Shopping list "${list.name}" ${label} has ${formatListSize(list.items)}.\n\n${withRetailerNotice(listItemLines(list), list.items)}`;
}

function listSummaryLines(page: Page<ShoppingListSummary>): string {
  const lines = page.rows.map(
    (list, index) =>
      `${page.offset + index + 1}. listId=${list.id} "${list.name}" (${list.itemCount} items${list.householdName === null ? "" : `, shared with "${list.householdName}"`}${list.status === "archived" ? ", archived" : ""})`,
  );

  return [...lines, ...pageNote(page, "lists", "nextOffset")].join("\n");
}

function shoppingListsViewResult(
  page: Page<ShoppingListSummary>,
  text: string,
  filters: Pick<AppResultPayloads["shopping_lists"], "name" | "includeArchived"> = {},
) {
  return {
    content: [{ type: "text" as const, text }],
    ...appResult("shopping_lists", {
      lists: page.rows,
      ...pagePosition(page),
      ...filters,
    }),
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
  const readList = Effect.fnUntraced(function* (listId: string) {
    const list = yield* shoppingList.get(listId).pipe(storage("read shopping list"));

    if (!list) {
      return yield* Effect.fail(
        notFoundError(`No list with listId=${listId}. Call get_shopping_list with no listId.`),
      );
    }

    return list;
  });

  registerEffectAppTool(
    server,
    "create_shopping_list",
    {
      title: "Create Shopping List",
      description:
        'Creates a NEW named shopping list from items or sourceListId, personal unless you pass householdId. Copying resets checks and prices and flags pantry matches. Use update_shopping_list to append to an existing list. Returns `listId` for add_shopping_list_to_cart. Give exact Kroger items their `upc` from search_products, and use `productName` for free text. Example: {"name":"Tuesday dinner","items":[{"upc":"0001111041700","productName":"Milk","quantity":1}]}',
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: createShoppingListInputSchema,
    },
    ({ name: listName, items, sourceListId, householdId }) =>
      Effect.gen(function* () {
        yield* getProps;

        const enrichedItems = sourceListId
          ? (yield* readList(sourceListId)).items.map(({ productName, quantity, upc, notes }) => ({
              productName,
              quantity,
              upc,
              notes,
            }))
          : yield* toStoredItems(productService, items ?? []);

        // Best-effort pantry/deal flags (see item-flags.ts): a storage/cache
        // miss or error yields no flag, never a failed tool call. Location is
        // resolved best-effort too — no preferred store just means no deal
        // flags, not an error for this tool.
        const [pantryItems, locationId] = yield* Effect.all(
          [
            getPantryForFlags(pantryStore),
            resolveLocation(preferredLocation).pipe(
              Effect.map((store) => store.locationId),
              Effect.option,
              Effect.map(Option.getOrUndefined),
            ),
          ],
          { concurrency: "unbounded" },
        );

        const deals = yield* getDealsForFlags(weeklyDealsCache, locationId);

        const lines = enrichedItems
          .map((item, index) => {
            const flags = itemFlagLabels(item.productName, pantryItems, deals);
            const base = formatShoppingListItemCompact(item);

            const suffixed = flags.length > 0 ? `${base} | ${flags.join(" | ")}` : base;

            return `${index + 1}. ${suffixed}`;
          })
          .join("\n");

        const { listId, list } = yield* createShoppingListRecord(
          shoppingList,
          listName,
          enrichedItems,
          householdId,
        );

        return shoppingListViewResult(
          list,
          `Created shopping list "${listName}" with ${formatListSize(enrichedItems)}. listId=${listId}\n\n${withRetailerNotice(lines, enrichedItems, lines.includes(RELATED_AD))}`,
        );
      }),
  );

  registerEffectAppTool(
    server,
    "get_shopping_list",
    {
      title: "Get Shopping List",
      description:
        "With listId or name, reads that list's items and `itemId`s. With neither, lists personal and household lists and their `listId`s, newest first, 50 at a time. Archived lists show only with includeArchived.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: getShoppingListInputSchema,
    },
    ({ listId, name, includeArchived, offset }) =>
      Effect.gen(function* () {
        let resolvedId = listId;

        if (!resolvedId) {
          const lists = yield* shoppingList
            .list({ includeArchived })
            .pipe(storage("read shopping lists"));

          if (!name) {
            const page = pageOf(lists, offset, LISTS_PER_PAGE);

            return shoppingListsViewResult(
              page,
              page.total === 0
                ? "No saved lists yet. Create one with create_shopping_list."
                : `${page.total} shopping list(s).\n\n${listSummaryLines(page)}`,
              { includeArchived },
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
            const page = pageOf(matches, offset, LISTS_PER_PAGE);

            return shoppingListsViewResult(
              page,
              `${page.total} lists match "${name}". Pass the listId you want.\n\n${listSummaryLines(page)}`,
              { name, includeArchived },
            );
          }

          resolvedId = matches[0].id;
        }

        const list = yield* readList(resolvedId);

        return shoppingListViewResult(list, describeList(list));
      }),
  );

  registerEffectAppTool(
    server,
    "update_shopping_list",
    {
      title: "Update Shopping List",
      description:
        "Edits a saved list in one call: rename, archive or share it, add items, change existing items (upc to match or swap a product, quantity, productName, notes, checked:true to check off), and remove items. itemIds come from get_shopping_list.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: false,

        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: updateShoppingListInputSchema,
    },
    ({
      listId,
      expectedVersion,
      name,
      status,
      householdId,
      add,
      change: requestedChanges,
      remove: requested,
    }) =>
      Effect.gen(function* () {
        const additions = add ? yield* toStoredItems(productService, add) : [];

        const changes = requestedChanges ?? [];

        const { list, added, changed, removed } = yield* shoppingList
          .edit(listId, {
            expectedVersion,
            name,
            status,
            householdId,
            add: additions,
            change: changes.filter((entry) => entry.quantity !== 0),
            remove: [
              ...(requested ?? []),
              ...changes.filter((entry) => entry.quantity === 0).map((entry) => entry.itemId),
            ],
          })
          .pipe(storage("edit shopping list"));

        const summary = [
          ...(name === undefined ? [] : [`Name is now "${list.name}".`]),
          ...(status === undefined ? [] : [`The list is ${list.status}.`]),
          ...(householdId === undefined
            ? []
            : [
                list.householdId === null
                  ? "Only you can open this list now."
                  : `Every member of householdId=${list.householdId} can now open and edit this list.`,
              ]),
          ...removed.map((id) => `Removed itemId=${id}.`),
          ...changed.map(
            (item) =>
              `Updated itemId=${item.id}: ${formatShoppingListItemCompact(item)}${item.checked ? " | checked off" : ""}`,
          ),
          ...added.map((item) => `Added itemId=${item.id}: ${formatShoppingListItemCompact(item)}`),
        ];

        return shoppingListViewResult(
          list,
          `Updated listId=${listId} (version=${list.version}):\n${withRetailerNotice(summary.join("\n"), [...changed, ...added])}\n\nList now has ${formatListSize(list.items)}.`,
        );
      }),
  );

  registerEffectAppTool(
    server,
    "delete_shopping_list",
    {
      title: "Delete Shopping List",
      description:
        "Permanently deletes one saved list, for everyone it is shared with; to keep it, archive it with update_shopping_list. Only call when the shopper asks to delete that list. Does not change the Kroger cart; a prepared meal plan keeps its status and will not recreate the list. Returns the remaining lists, up to 50.",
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
        const deleted = yield* shoppingList.delete(listId).pipe(storage("delete shopping list"));

        if (!deleted) {
          return yield* Effect.fail(
            notFoundError(
              `No list with listId=${listId}; nothing was deleted. Call get_shopping_list with no arguments to see your lists.`,
            ),
          );
        }

        const text = `Deleted shopping list "${deleted.name}" (listId=${deleted.id}).`;

        // The delete already committed, so a failed re-read only drops the view.
        return yield* shoppingList.list().pipe(
          storage("read shopping lists"),
          Effect.match({
            onSuccess: (remaining) =>
              shoppingListsViewResult(
                pageOf(remaining, 0, LISTS_PER_PAGE),
                `${text} ${remaining.length} list(s) remain.`,
              ),
            onFailure: () => textResult(text),
          }),
        );
      }),
  );
}

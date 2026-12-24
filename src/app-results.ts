import { DEAL_CATEGORIES } from "./utils/deal-category.js";
import type { McpSchema } from "effect/ai";
import { Predicate, Result, Schema } from "effect";
import { CHECK_STATUSES, SWAP_NOTES } from "./domain/list-check.js";
import { mealPlanSchema } from "./domain/meal-plan.js";

const APP_VIEW_META_KEY = "dev.aranlucas/view";

/** Links only the app renders. Hosts pass `_meta` to the app, not to the model. */
const PRODUCT_LINKS_META_KEY = "dev.aranlucas/product-links";

const productLinkSchema = Schema.Struct({
  imageUrl: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
});

const productLinksSchema = Schema.Record(Schema.String, productLinkSchema);

type ProductLinks = (typeof productLinkSchema)["Type"];

const dealSchema = Schema.Struct({
  title: Schema.String,
  details: Schema.optional(Schema.String),
  price: Schema.optional(Schema.String),
  savings: Schema.optional(Schema.NullOr(Schema.String)),
  validFrom: Schema.optional(Schema.String),
  validTill: Schema.optional(Schema.String),
  category: Schema.String,
});

const locationSchema = Schema.Struct({
  locationId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  chain: Schema.optional(Schema.String),
  address: Schema.optional(
    Schema.Struct({
      addressLine1: Schema.optional(Schema.String),
      city: Schema.optional(Schema.String),
      state: Schema.optional(Schema.String),
      zipCode: Schema.optional(Schema.String),
    }),
  ),
  phone: Schema.optional(Schema.String),
  departments: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          phone: Schema.optional(Schema.String),
        }),
      ),
    ),
  ),
});

const productSchema = Schema.Struct({
  upc: Schema.Trim.check(Schema.isMinLength(1)),
  name: Schema.String,
  brand: Schema.optional(Schema.String),
  declarations: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  allergens: Schema.optional(Schema.String),
  ingredients: Schema.optional(Schema.String),
  category: Schema.optional(Schema.String),
  size: Schema.optional(Schema.String),
  price: Schema.optional(Schema.Finite),
  regularPrice: Schema.optional(Schema.Finite),
  imageUrl: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  available: Schema.Boolean,
  pickup: Schema.optional(Schema.Boolean),
  aisle: Schema.mutableKey(
    Schema.optional(
      Schema.Struct({
        bayNumber: Schema.optional(Schema.String),
        description: Schema.optional(Schema.String),
        number: Schema.optional(Schema.String),
        sequenceNumber: Schema.optional(Schema.String),
        side: Schema.optional(Schema.String),
        shelfNumber: Schema.optional(Schema.String),
        shelfPositionInBay: Schema.optional(Schema.String),
      }),
    ),
  ),
});

const pantryItemSchema = Schema.Struct({
  productName: Schema.String,
  quantity: Schema.Finite,
  addedAt: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.String),
});

const equipmentItemSchema = Schema.Struct({
  equipmentName: Schema.String,
  category: Schema.optional(Schema.String),
  addedAt: Schema.optional(Schema.String),
});

const shoppingListItemSchema = Schema.Struct({
  productName: Schema.String,
  upc: Schema.optional(Schema.String),
  quantity: Schema.Finite,
  notes: Schema.optional(Schema.String),
  price: Schema.optional(Schema.Finite),
  id: Schema.optional(Schema.String),
  checked: Schema.optional(Schema.Boolean),
});

const shoppingListSummarySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  itemCount: Schema.Finite,
  version: Schema.optional(Schema.Finite),
  updatedAt: Schema.String,
  status: Schema.optional(Schema.Literals(["active", "archived"])),
  householdId: Schema.optional(Schema.NullOr(Schema.String)),
  householdName: Schema.optional(Schema.NullOr(Schema.String)),
});

const stockSchema = Schema.Literals(["high", "low"]);

const checkedItemSchema = Schema.Struct({
  id: Schema.String,
  productName: Schema.String,
  upc: Schema.optional(Schema.String),
  quantity: Schema.Finite,
  notes: Schema.optional(Schema.String),
  status: Schema.Literals(CHECK_STATUSES),
  stock: Schema.optional(stockSchema),
  savedPrice: Schema.optional(Schema.Finite),
  currentPrice: Schema.optional(Schema.Finite),
  size: Schema.optional(Schema.String),
  unitPrice: Schema.optional(Schema.String),
  swaps: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        upc: Schema.String,
        name: Schema.String,
        size: Schema.String,
        price: Schema.Finite,
        unitPrice: Schema.optional(Schema.String),
        stock: Schema.optional(stockSchema),
        saving: Schema.optional(Schema.Finite),
      }),
    ),
  ),
  swapNote: Schema.optional(Schema.Literals(SWAP_NOTES)),
});

const orderItemSchema = Schema.Struct({
  upc: Schema.optional(Schema.String),
  productName: Schema.String,
  quantity: Schema.Finite,
  price: Schema.optional(Schema.Finite),
});

const cartResultSchema = Schema.Struct({
  outcome: Schema.Literals(["added", "already_added", "needs_match"]),
  addedCount: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
  requestedCount: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
  listId: Schema.optional(Schema.String),
  name: Schema.String,
  items: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        upc: Schema.String,
        quantity: Schema.Finite,
        modality: Schema.Literals(["PICKUP", "DELIVERY"]),
        productName: Schema.optional(Schema.String),
      }),
    ),
  ),
  needsUpc: Schema.mutable(
    Schema.Array(Schema.Struct({ productName: Schema.String, quantity: Schema.Finite })),
  ),
  actionDetail: Schema.optional(Schema.String),
}).check(
  Schema.makeFilter((value) => {
    if (value.addedCount !== value.items.length) {
      return {
        path: ["addedCount"],
        issue: "addedCount must equal the number of returned cart items",
      };
    }

    if (value.addedCount > value.requestedCount) {
      return { path: ["requestedCount"], issue: "requestedCount cannot be less than addedCount" };
    }

    if (value.outcome === "needs_match" && value.addedCount !== 0) {
      return { path: ["outcome"], issue: "needs_match cannot report added cart items" };
    }

    if (
      (value.outcome === "added" || value.outcome === "already_added") &&
      value.addedCount === 0
    ) {
      return { path: ["outcome"], issue: `${value.outcome} must report at least one cart item` };
    }
  }),
);

/** Shared wire contracts; view types are inferred so validation cannot drift. */
export const appPayloadSchemas = {
  meal_plan: Schema.Struct({ plan: mealPlanSchema }),
  meal_plans: Schema.Struct({
    plans: Schema.mutable(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          mealCount: Schema.Finite.check(Schema.isInt()),
          status: Schema.Literals(["draft", "prepared"]),
          updatedAt: Schema.String,
        }),
      ),
    ),
  }),
  get_weekly_deals: Schema.Struct({
    deals: Schema.mutable(Schema.Array(dealSchema)),
    total: Schema.optional(Schema.Finite),
    nextOffset: Schema.optional(Schema.Finite),
    validFrom: Schema.optional(Schema.String),
    validTill: Schema.optional(Schema.String),
    cache: Schema.optional(Schema.Struct({ state: Schema.Literals(["miss", "fresh", "stale"]) })),
    warnings: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
    storeId: Schema.optional(Schema.String),
    /** The weekly ad these deals are from. Missing when they came from product search. */
    adId: Schema.optional(Schema.String),
    /** Set when the deals are limited to one department. */
    category: Schema.optional(Schema.Literals(DEAL_CATEGORIES)),
  }),
  search_stores: Schema.Struct({ stores: Schema.mutable(Schema.Array(locationSchema)) }),
  get_store: Schema.Struct({ store: locationSchema }),
  set_preferred_store: Schema.Struct({
    store: Schema.Struct({
      locationId: Schema.String,
      locationName: Schema.String,
      address: Schema.String,
      chain: Schema.String,
      setAt: Schema.String,
    }),
    actionDetail: Schema.String,
  }),
  search_products: Schema.Struct({
    results: Schema.mutable(
      Schema.Array(
        Schema.Struct({
          term: Schema.String,
          requestId: Schema.optional(Schema.String),
          quantity: Schema.optional(
            Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThan(0)),
          ),
          flags: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
          products: Schema.mutable(Schema.Array(productSchema)),
          failed: Schema.Boolean,
          error: Schema.optional(Schema.String),
        }),
      ),
    ),
    totalProducts: Schema.Finite,
  }),
  get_product: Schema.Struct({ product: productSchema }),
  pantry: Schema.Struct({
    items: Schema.mutable(Schema.Array(pantryItemSchema)),
    /** Set when `items` holds only the first page: the number of saved items. */
    total: Schema.optional(Schema.Finite),
    actionDetail: Schema.optional(Schema.String),
  }),
  kitchen_equipment: Schema.Struct({
    items: Schema.mutable(Schema.Array(equipmentItemSchema)),
    total: Schema.optional(Schema.Finite),
    actionDetail: Schema.optional(Schema.String),
  }),
  create_shopping_list: Schema.Struct({
    listId: Schema.String,
    name: Schema.String,
    /** Optional in the view only: results saved in a chat before these fields existed lack them. */
    version: Schema.optional(Schema.Finite),
    createdAt: Schema.optional(Schema.String),
    updatedAt: Schema.optional(Schema.String),
    status: Schema.optional(Schema.Literals(["active", "archived"])),
    householdId: Schema.optional(Schema.NullOr(Schema.String)),
    items: Schema.mutable(Schema.Array(shoppingListItemSchema)),
    actionDetail: Schema.optional(Schema.String),
    fulfillment: Schema.optional(
      Schema.Struct({ storeId: Schema.String, modality: Schema.Literals(["PICKUP", "DELIVERY"]) }),
    ),
  }),
  check_shopping_list: Schema.Struct({
    listId: Schema.String,
    name: Schema.String,
    version: Schema.optional(Schema.Finite),
    storeId: Schema.String,
    storeName: Schema.optional(Schema.String),
    modality: Schema.Literals(["PICKUP", "DELIVERY"]),
    items: Schema.mutable(Schema.Array(checkedItemSchema)),
    totals: Schema.Struct({
      saved: Schema.Finite,
      savedCount: Schema.Finite,
      current: Schema.Finite,
      currentCount: Schema.Finite,
      change: Schema.Finite,
      changeCount: Schema.Finite,
    }),
  }),
  shopping_lists: Schema.Struct({
    lists: Schema.mutable(Schema.Array(shoppingListSummarySchema)),
    /** Set when some lists are not on this page. */
    total: Schema.optional(Schema.Finite),
    nextOffset: Schema.optional(Schema.Finite),
    /** The filters of the read, which its next page must repeat. */
    name: Schema.optional(Schema.String),
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  add_shopping_list_to_cart: cartResultSchema,
  record_order: Schema.Struct({
    orderId: Schema.String,
    items: Schema.mutable(Schema.Array(orderItemSchema)),
    totalItems: Schema.Finite,
    estimatedTotal: Schema.optional(Schema.Finite),
    placedAt: Schema.String,
    locationId: Schema.optional(Schema.String),
    notes: Schema.optional(Schema.String),
  }),
};

export type DealData = (typeof dealSchema)["Type"];

export type LocationData = (typeof locationSchema)["Type"];

export type ProductData = (typeof productSchema)["Type"];

export type PantryItemData = (typeof pantryItemSchema)["Type"];

export type KitchenEquipmentItemData = (typeof equipmentItemSchema)["Type"];

export type ShoppingListItemData = (typeof shoppingListItemSchema)["Type"];

export type ShoppingListSummaryData = (typeof shoppingListSummarySchema)["Type"];

export type AppResultPayloads = {
  [View in keyof typeof appPayloadSchemas]: (typeof appPayloadSchemas)[View]["Type"];
};

export type AppViewName = keyof AppResultPayloads;

export type AppData = {
  [View in AppViewName]: { view: View } & AppResultPayloads[View];
}[AppViewName];

export type MealPlanContent = Extract<AppData, { view: "meal_plan" }>;

export type MealPlansContent = Extract<AppData, { view: "meal_plans" }>;

export type WeeklyDealsContent = Extract<AppData, { view: "get_weekly_deals" }>;

export type StoreResultsContent = Extract<AppData, { view: "search_stores" }>;

export type StoreDetailContent = Extract<AppData, { view: "get_store" }>;

export type PreferredStoreContent = Extract<AppData, { view: "set_preferred_store" }>;

export type ProductSearchResultsContent = Extract<AppData, { view: "search_products" }>;

export type ProductDetailContent = Extract<AppData, { view: "get_product" }>;

export type PantryListContent = Extract<AppData, { view: "pantry" }>;

export type KitchenEquipmentContent = Extract<AppData, { view: "kitchen_equipment" }>;

export type ShoppingListContent = Extract<AppData, { view: "create_shopping_list" }>;

export type ListCheckContent = Extract<AppData, { view: "check_shopping_list" }>;

export type AddShoppingListToCartContent = Extract<AppData, { view: "add_shopping_list_to_cart" }>;

export type OrderHistoryContent = Extract<AppData, { view: "record_order" }>;

export type ShoppingListsContent = Extract<AppData, { view: "shopping_lists" }>;

function isAppViewName(value: unknown): value is AppViewName {
  return Predicate.isString(value) && Object.hasOwn(appPayloadSchemas, value);
}

export function appResult<View extends AppViewName>(
  view: View,
  structuredContent: AppResultPayloads[View],
) {
  return {
    _meta: { [APP_VIEW_META_KEY]: view },
    structuredContent,
  };
}

/** A product search whose image and page links travel in `_meta`, keyed by UPC. */
export function productOptionsResult(payload: AppResultPayloads["search_products"]) {
  const links: Record<string, ProductLinks> = {};

  const results = payload.results.map((group) => ({
    ...group,
    products: group.products.map(({ imageUrl, url, ...product }) => {
      // `_meta` must be JSON, so a missing link is left out rather than undefined.
      links[product.upc] = { ...(imageUrl && { imageUrl }), ...(url && { url }) };

      return product;
    }),
  }));

  const result = appResult("search_products", { ...payload, results });

  return { ...result, _meta: { ...result._meta, [PRODUCT_LINKS_META_KEY]: links } };
}

function withProductLinks(
  payload: AppResultPayloads["search_products"],
  meta: ViewResult["_meta"],
): AppResultPayloads["search_products"] {
  const links = Schema.decodeUnknownResult(productLinksSchema)(meta?.[PRODUCT_LINKS_META_KEY]);

  if (Result.isFailure(links)) {
    return payload;
  }

  return {
    ...payload,
    results: payload.results.map((group) => ({
      ...group,
      products: group.products.map((product) => ({ ...product, ...links.success[product.upc] })),
    })),
  };
}

type ViewResult = Pick<McpSchema.CallToolResult, "_meta" | "structuredContent"> & {
  readonly content?: ReadonlyArray<unknown>;
  readonly isError?: boolean;
};

export function parseAppResult(result: ViewResult | null | undefined): AppData | null {
  const structuredContent = result?.structuredContent;

  const view = result?._meta?.[APP_VIEW_META_KEY];

  if (!structuredContent || !isAppViewName(view)) {
    return null;
  }

  if (view === "search_products") {
    const products = Schema.decodeUnknownResult(appPayloadSchemas.search_products)(
      structuredContent,
    );

    return Result.isSuccess(products)
      ? { ...withProductLinks(products.success, result?._meta), view }
      : null;
  }

  const parsed = Schema.decodeUnknownResult(appPayloadSchemas[view])(structuredContent);

  if (!Result.isSuccess(parsed)) {
    return null;
  }

  // SAFETY: the finite validated view key selects precisely its associated payload schema, preserving the AppData discriminator/payload correlation.
  return { ...parsed.success, view } as AppData;
}

import { CoercedNumber } from "../utils/schema.js";
import type { AppResultPayloads } from "../app-results.js";
import { registerEffectAppTool } from "../utils/effect-mcp.js";
import type { McpRegistration } from "../utils/effect-mcp.js";
import { Schema, Effect, Result } from "effect";

import type { AppError } from "../errors.js";
import type { components } from "../services/kroger/cart.js";

import { appResult } from "../app-results.js";
import { CART_HISTORY_WINDOW, cartItemsFingerprint } from "../cart-operations.js";
import type { KrogerClients } from "../services/kroger/client.js";
import type { PreferredLocationStore, ShoppingListStore } from "../utils/shopping-store.js";
import type { CartHistoryItem } from "../cart-operations.js";
import type { CartStore } from "../utils/cart-store.js";

import { mutationOutcomeUnknown, validationError } from "../errors.js";
import { fromApiResponse, safeStorage } from "../utils/result.js";
import { getProps } from "../utils/request-identity.js";
import { safeResolveLocationId, type ResolvedLocation } from "../utils/resolve-location.js";
import { toMcpError } from "../utils/mcp-result.js";
import { APP_VIEW_URI } from "../utils/view-resource.js";
import { modalityEnum } from "./schemas.js";
import { storeIdSchema, upcSchema } from "../domain/shopping-schemas.js";
import { textResult } from "./types.js";

type CartQuantity = { quantity: number };

type CartResultPayload = {
  listId?: string;
  name: string;
  items: CartHistoryItem[];
  needsUpc: Array<{ productName: string; quantity: number }>;
  outcome: CartOutcome;
  requestedCount: number;
  actionDetail: string;
};

type SubmitCartOptions = {
  receiptListId?: string;
  operationId?: string;
};

type CartLineItem = { upc: string; quantity: number };

type CartItem = components["schemas"]["cart.cartItemModel"];

type CartItemRequest = components["schemas"]["cart.cartItemRequestModel"];

type LiveCart = components["schemas"]["carts.cartModel"];

type CartAddStatus = "added" | "already_added" | "needs_match";

type CartOutcome = "added" | "already_added" | "needs_match";

export type CartToolDependencies = {
  carts: CartStore;
  cartClient: KrogerClients["cartClient"];
  preferredLocation: PreferredLocationStore;
  shoppingList: ShoppingListStore;
};

export type LineItem = { upc: string; quantity: number; productName?: string };

function cartQuantitySummary(items: ReadonlyArray<CartQuantity>): string {
  const packages = items.reduce((sum, item) => sum + item.quantity, 0);

  return `${items.length} line item(s), ${packages} package(s)`;
}

const inlineCartItemSchema = Schema.Struct({
  upc: upcSchema.pipe(Schema.annotateEncoded({ description: "UPC from search_products" })),
  quantity: CoercedNumber.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(1))
    .check(Schema.isLessThanOrEqualTo(999))
    .pipe(Schema.withDecodingDefaultType(Effect.sync(() => 1)))
    .pipe(
      Schema.annotateEncoded({
        description: "Packages to buy, not units: a dozen eggs is 1 carton of 12",
      }),
    ),
});

export const addShoppingListToCartInputSchema = Schema.Struct({
  operationId: Schema.optional(
    Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(100)),
  ).pipe(
    Schema.annotateEncoded({
      description: "Inline retry key. Reuse for retries; change only for an intentional new add.",
    }),
  ),
  listId: Schema.optional(Schema.String.check(Schema.isMinLength(1))).pipe(
    Schema.annotateEncoded({
      description: "listId from get_shopping_list or create_shopping_list",
    }),
  ),
  items: Schema.optional(
    Schema.mutable(Schema.Array(inlineCartItemSchema))
      .check(Schema.isMinLength(1))
      .check(Schema.isMaxLength(10)),
  ).pipe(
    Schema.annotateEncoded({
      description: "Inline UPC/quantity pairs, when there is no saved list",
    }),
  ),
  storeId: Schema.optional(storeIdSchema).pipe(
    Schema.annotateEncoded({
      description: "8-character storeId from search_stores. Uses your preferred store if omitted.",
    }),
  ),
  modality: Schema.optional(modalityEnum).pipe(
    Schema.annotateEncoded({
      description:
        "PICKUP (default) or DELIVERY; meal-plan lists retain their reviewed choice when omitted.",
    }),
  ),
}).check(
  Schema.makeFilter(
    (value) =>
      Boolean(value.listId ?? value.items) ||
      "Provide listId (from create_shopping_list) or items (inline upc/quantity pairs).",
  ),
);

function toCartHistoryItems(
  lineItems: LineItem[],
  modality: "PICKUP" | "DELIVERY",
): CartHistoryItem[] {
  return lineItems.map((item) => ({
    upc: item.upc,
    quantity: item.quantity,
    modality,
    productName: item.productName,
  }));
}

function cartResultPayload(payload: CartResultPayload) {
  return appResult("add_shopping_list_to_cart", {
    ...payload,
    addedCount: payload.items.length,
  });
}

/**
 * PUTs the given line items to the Kroger cart. Shared by every cart-write
 * path (listId and inline items) so the
 * PUT → mirror-append logic lives in one place. On success, also appends to
 * the per-user cart mirror
 * (`carts.cartMirror`) that `view_cart` reads — best-effort, a mirror
 * write failure does not fail the tool call. Every caller claims the same
 * journal operation, so duplicate protection does not depend on the path.
 */
export async function addLineItemsToCart(
  carts: CartStore,
  cartClient: KrogerClients["cartClient"],
  lineItems: LineItem[],
  modality: "PICKUP" | "DELIVERY",
  options: SubmitCartOptions = {},
): Promise<Result.Result<CartAddStatus, AppError>> {
  if (
    lineItems.some(
      (item) => !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 999,
    )
  ) {
    return Result.fail(
      validationError(
        "Cart quantities must be whole package counts from 1 to 999. Update the shopping list before adding it.",
      ),
    );
  }

  const cartItems: CartItem[] = lineItems.map((item) => ({
    upc: item.upc,
    quantity: item.quantity,
    modality,
  }));

  const requestBody: CartItemRequest = { items: cartItems };

  const operationKey = options.receiptListId
    ? `list:${options.receiptListId}`
    : `inline:${options.operationId ?? crypto.randomUUID()}`;

  const claim = await safeStorage(
    () => carts.operations.begin(operationKey, cartItemsFingerprint(cartItems)),
    "claim cart operation",
  );

  if (Result.isFailure(claim)) {
    return Result.fail(claim.failure);
  }

  if (claim.success.status === "conflict") {
    return Result.fail(
      validationError(
        "This cart operation was already used with different items. Check the Kroger cart before starting a new operation.",
      ),
    );
  }

  if (claim.success.status === "completed") {
    return Result.succeed("already_added");
  }

  if (claim.success.status === "pending") {
    return Result.fail(
      mutationOutcomeUnknown(
        "This cart add is pending or its outcome is unknown; do not retry or create a replacement list. Check the Kroger cart first.",
      ),
    );
  }

  const { attempt } = claim.success;

  // A list with no cartable items still claims the operation so a completed or
  // pending add for this list is reported first. There is no upstream mutation
  // to make, so release the claim and let the tool report needs_match.
  if (lineItems.length === 0) {
    const released = await safeStorage(
      () => carts.operations.reject(operationKey, attempt),
      "release empty cart operation",
    );

    if (Result.isFailure(released)) {
      return Result.fail(released.failure);
    }

    return Result.succeed("needs_match");
  }

  const addResult = await fromApiResponse(
    () =>
      cartClient.PUT("/v1/cart/add", {
        body: requestBody,
        headers: { "Content-Type": "application/json" },
      }),
    "add items to cart",
  );

  if (Result.isFailure(addResult)) {
    const error = addResult.failure;

    const rejected =
      error.type === "AUTH_ERROR" ||
      (error.type === "API_ERROR" &&
        error.status !== undefined &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408);

    if (rejected) {
      await safeStorage(
        () => carts.operations.reject(operationKey, attempt),
        "release rejected cart operation",
      ).then(
        Result.mapError((failure) => {
          console.warn("Cart claim release failed:", failure.message);

          return failure;
        }),
      );

      return Result.fail(error);
    }

    return Result.fail(
      mutationOutcomeUnknown(
        "Kroger may have accepted the cart add, but confirmation was lost. The outcome is ambiguous; do not retry or create a replacement list. Check the Kroger cart first.",
        error,
      ),
    );
  }

  const committed = await safeStorage(
    () => carts.operations.complete(operationKey, attempt),
    "complete cart operation",
  );

  if (Result.isFailure(committed) || !committed.success) {
    return Result.fail(
      mutationOutcomeUnknown(
        "Kroger accepted the cart add, but its retry receipt could not be confirmed; do not retry. Check the Kroger cart first.",
        Result.isFailure(committed) ? committed.failure : undefined,
      ),
    );
  }

  const mirrorItems = toCartHistoryItems(lineItems, modality);
  await safeStorage(
    () => carts.cartMirror.append(mirrorItems, new Date().toISOString()),
    "append cart mirror",
  ).then(
    Result.mapError((e) => {
      console.warn("Cart mirror append failed (non-fatal):", e.message);

      return e;
    }),
  );

  return Result.succeed("added");
}

function shoppingStoreLabel(store: ResolvedLocation) {
  return `Shopping store: ${store.locationName ? `${store.locationName} ` : ""}(storeId=${store.locationId})`;
}

async function handleInlineItemsCart(
  preferredLocation: PreferredLocationStore,
  carts: CartStore,
  cartClient: KrogerClients["cartClient"],
  items: Array<CartLineItem>,
  storeId: string | undefined,
  modality: "PICKUP" | "DELIVERY",
  operationId?: string,
) {
  const locationResult = await safeResolveLocationId(preferredLocation, storeId);

  if (Result.isFailure(locationResult)) {
    return toMcpError(locationResult.failure);
  }

  const addResult = await addLineItemsToCart(carts, cartClient, items, modality, {
    operationId,
  });

  if (Result.isFailure(addResult)) {
    return toMcpError(addResult.failure);
  }

  if (addResult.success === "already_added") {
    return {
      content: [
        {
          type: "text" as const,
          text: `These ${cartQuantitySummary(items)} were already added to your Kroger cart for this operation (${modality}). Check the cart before adding more.`,
        },
      ],
      ...cartResultPayload({
        listId: undefined,
        name: "Inline items",
        items: toCartHistoryItems(items, modality),
        needsUpc: [],
        outcome: "already_added",
        requestedCount: items.length,
        actionDetail: "Already added to cart for this operation",
      }),
    };
  }

  const resolved = locationResult.success;

  return {
    content: [
      {
        type: "text" as const,
        text: `Added ${cartQuantitySummary(items)} to cart for ${modality}. ${shoppingStoreLabel(resolved)}.\n${items.map((i) => `  - upc=${i.upc} x${i.quantity}`).join("\n")}`,
      },
    ],
    ...cartResultPayload({
      listId: undefined,
      name: "Inline items",
      items: items.map((i) => ({ upc: i.upc, quantity: i.quantity, modality })),
      needsUpc: [],
      outcome: "added",
      requestedCount: items.length,
      actionDetail: `Added ${cartQuantitySummary(items)} to cart for ${modality}`,
    }),
  };
}

async function handleListIdCart(
  preferredLocation: PreferredLocationStore,
  shoppingList: ShoppingListStore,
  carts: CartStore,
  cartClient: KrogerClients["cartClient"],
  listId: string,
  storeId: string | undefined,
  requestedModality: "PICKUP" | "DELIVERY" | undefined,
) {
  const listResult = await safeStorage(() => shoppingList.get(listId), "fetch shopping list");

  if (Result.isFailure(listResult)) {
    return toMcpError(listResult.failure);
  }

  const list = listResult.success;

  if (!list) {
    return toMcpError(
      validationError(
        `No shopping list found for listId "${listId}". Create one with create_shopping_list first.`,
      ),
    );
  }

  const fulfillment = list.fulfillment;

  if (
    fulfillment &&
    ((storeId && storeId !== fulfillment.storeId) ||
      (requestedModality && requestedModality !== fulfillment.modality))
  ) {
    return toMcpError(
      validationError(
        `This meal-plan list was reviewed for store ${fulfillment.storeId} and ${fulfillment.modality}. Use those choices or create and review a new plan.`,
      ),
    );
  }

  const modality = fulfillment?.modality ?? requestedModality ?? "PICKUP";
  const reviewedStoreId = fulfillment?.storeId ?? storeId;

  const cartable = list.items.flatMap((item) => {
    return item.upc ? [{ item, upc: item.upc }] : [];
  });

  const cartableItems = new Set(cartable.map(({ item }) => item));
  const withoutUpc = list.items.filter((item) => !cartableItems.has(item));

  if (cartable.length === 0) {
    const emptyAddResult = await addLineItemsToCart(carts, cartClient, [], modality, {
      receiptListId: listId,
    });

    if (Result.isFailure(emptyAddResult)) {
      return toMcpError(emptyAddResult.failure);
    }

    return {
      content: [
        {
          type: "text" as const,
          text:
            `Shopping list "${list.name}" has no matched Kroger UPCs ready to add to the cart.\n` +
            (withoutUpc.length > 0
              ? `Use search_products for: ${withoutUpc.map((i) => i.productName).join(", ")}.`
              : ""),
        },
      ],
      ...cartResultPayload({
        listId,
        name: list.name,
        items: [],
        needsUpc: withoutUpc.map((i) => ({
          productName: i.productName,
          quantity: i.quantity,
        })),
        outcome: "needs_match",
        requestedCount: list.items.length,
        actionDetail: "No Kroger items to add; match items to Kroger before retrying",
      }),
    };
  }

  const locationResult = await safeResolveLocationId(preferredLocation, reviewedStoreId);

  if (Result.isFailure(locationResult)) {
    return toMcpError(locationResult.failure);
  }

  const resolved = locationResult.success;

  const lineItems: LineItem[] = cartable.map(({ item, upc }) => ({
    upc,
    quantity: item.quantity,
    productName: item.productName,
  }));

  const addResult = await addLineItemsToCart(carts, cartClient, lineItems, modality, {
    receiptListId: listId,
  });

  if (Result.isFailure(addResult)) {
    return toMcpError(addResult.failure);
  }

  const snapshot = toCartHistoryItems(lineItems, modality);
  const alreadyAdded = addResult.success === "already_added";

  const resultParts: string[] = [
    alreadyAdded
      ? `These ${cartQuantitySummary(lineItems)} were already added to your Kroger cart from list "${list.name}" for ${modality}.`
      : `Added ${cartQuantitySummary(lineItems)} from list "${list.name}" to cart for ${modality}. ${shoppingStoreLabel(resolved)}.\n${cartable.map(({ item, upc }) => `  - ${item.productName} x${item.quantity} | upc=${upc}`).join("\n")}`,
  ];

  if (withoutUpc.length > 0) {
    resultParts.push(
      `${withoutUpc.length} item(s) are not available through the Kroger cart (search Kroger for equivalents, then create a new list):\n${withoutUpc.map((i) => `  - ${i.productName} x${i.quantity}`).join("\n")}`,
    );
  }

  return {
    content: [{ type: "text" as const, text: resultParts.join("\n\n") }],
    ...cartResultPayload({
      listId,
      name: list.name,
      items: snapshot,
      needsUpc: withoutUpc.map((i) => ({
        productName: i.productName,
        quantity: i.quantity,
      })),
      outcome: alreadyAdded ? "already_added" : "added",
      requestedCount: list.items.length,
      actionDetail: alreadyAdded
        ? `Already added ${cartQuantitySummary(lineItems)} from list "${list.name}" for ${modality}`
        : `Added ${cartQuantitySummary(lineItems)} from list "${list.name}" to cart for ${modality}`,
    }),
  };
}

const viewCartInputSchema = Schema.Struct({
  cartId: Schema.optional(Schema.Trim.check(Schema.isMinLength(1))).pipe(
    Schema.annotateEncoded({
      description:
        "Optional live Kroger cart ID supplied by the user; remembered for later reads. Cart-add tools do not return one.",
    }),
  ),
});

function formatLiveCart(cart: LiveCart, cartId: string): string {
  const items = cart.items ?? [];

  const lines = items.map(
    (item) =>
      `- ${String(item.description ?? item.upc)} x${item.quantity ?? 1} | upc=${String(item.upc)} | ${item.modality}`,
  );

  return [
    `Live Kroger cart (cartId=${cartId}): ${items.length} item(s)`,
    lines.join("\n"),
    "Add more items with shop_for_items or add_shopping_list_to_cart.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Mirror fallback for view_cart: shows what this assistant added to the cart.
 * `note` (when set) explains why the live cart is not being shown.
 */
async function mirrorFallbackResult(carts: CartStore, note?: string) {
  const mirrorResult = await safeStorage(() => carts.cartMirror.getAll(), "fetch cart mirror");

  if (Result.isFailure(mirrorResult)) {
    return toMcpError(mirrorResult.failure);
  }

  const parts = [
    note,
    `Assistant history covers up to ${CART_HISTORY_WINDOW.maxItems} entries from the past ${CART_HISTORY_WINDOW.days} days.`,
  ].filter(Boolean);

  if (mirrorResult.success.length === 0) {
    parts.push(
      "No recent assistant additions. Use shop_for_items to find product options, then pass chosen UPCs to add_shopping_list_to_cart.",
    );
  } else {
    const lines = mirrorResult.success.map(
      (item) =>
        `- ${item.productName ?? item.upc} x${item.quantity} | upc=${item.upc} | ${item.modality}`,
    );

    parts.push(
      `Items added to your Kroger cart through this assistant (in-store/app changes are not shown):\n\n${lines.join("\n")}`,
    );
  }

  const payload: AppResultPayloads["view_cart"] = {
    source: "assistant",
    historyWindow: CART_HISTORY_WINDOW,
    items: mirrorResult.success.map((item) => ({
      upc: item.upc,
      productName: item.productName,
      quantity: item.quantity,
      modality: item.modality,
    })),
  };

  if (note) {
    payload.note = note;
  }

  return {
    ...textResult(parts.join("\n\n")),
    ...appResult("view_cart", payload),
  };
}

function liveCartResult(cart: LiveCart, cartId: string) {
  return {
    ...textResult(formatLiveCart(cart, cartId)),
    ...appResult("view_cart", {
      source: "live",
      cartId,
      items: (cart.items ?? []).flatMap((item) =>
        item.upc
          ? [
              {
                upc: item.upc,
                productName: item.description,
                quantity: item.quantity ?? 1,
                modality: item.modality,
              },
            ]
          : [],
      ),
    }),
  };
}

export function registerCartTools(
  server: McpRegistration,
  { carts, cartClient, preferredLocation, shoppingList }: CartToolDependencies,
): void {
  registerEffectAppTool(
    server,
    "add_shopping_list_to_cart",
    {
      title: "Add Shopping List to Cart",
      description:
        "Add a saved list or up to 10 UPCs to the Kroger cart. Store ID is shopping context only. Defaults to PICKUP or the reviewed list modality. Reuse operationId for inline retries.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: addShoppingListToCartInputSchema,
    },
    ({ listId, items, storeId, modality, operationId }) =>
      Effect.gen(function* () {
        yield* getProps;

        if (listId) {
          return yield* Effect.promise(() =>
            handleListIdCart(
              preferredLocation,
              shoppingList,
              carts,
              cartClient,
              listId,
              storeId,
              modality,
            ),
          );
        }

        if (items) {
          return yield* Effect.promise(() =>
            handleInlineItemsCart(
              preferredLocation,
              carts,
              cartClient,
              items,
              storeId,
              modality ?? "PICKUP",
              operationId,
            ),
          );
        }

        return yield* Effect.fail(
          validationError(
            "Provide either listId (from create_shopping_list) or items (inline upc/quantity pairs).",
          ),
        );
      }),
  );

  registerEffectAppTool(
    server,
    "view_cart",
    {
      title: "View Cart",
      description:
        "Show cart quantities and fulfillment. A successful live lookup saves the supplied cartId for future reads. Without a saved or supplied ID, show assistant add history. Prices and totals are unavailable.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: viewCartInputSchema,
    },
    ({ cartId }) =>
      Effect.gen(function* () {
        yield* getProps;
        let resolvedId = cartId;

        if (!resolvedId) {
          const storedIdResult = yield* Effect.promise(() =>
            safeStorage(() => carts.cartId.get(), "read stored cart id"),
          );

          if (Result.isFailure(storedIdResult)) {
            return yield* Effect.fail(storedIdResult.failure);
          }

          resolvedId = storedIdResult.success ?? undefined;
        }

        if (!resolvedId) {
          return yield* Effect.promise(() =>
            mirrorFallbackResult(
              carts,
              "Showing assistant add history, without prices or totals. Kroger app changes are not shown. A live read requires a user-supplied cartId; cart-add tools do not return one.",
            ),
          );
        }

        const liveCartId = resolvedId;

        const liveResult = yield* Effect.promise(() =>
          fromApiResponse(
            () =>
              cartClient.GET("/v1/carts/{id}", {
                params: { path: { id: liveCartId } },
              }),
            "read live cart",
          ),
        );

        if (Result.isFailure(liveResult)) {
          if (liveResult.failure.type === "AUTH_ERROR") {
            return yield* Effect.fail(liveResult.failure);
          }

          return yield* Effect.promise(() =>
            mirrorFallbackResult(
              carts,
              `Live cart read failed${cartId ? ` for cartId=${cartId}` : ""} (${liveResult.failure.message}). Showing items added through this assistant instead.`,
            ),
          );
        }

        if (cartId) {
          yield* Effect.promise(() =>
            safeStorage(() => carts.cartId.set(cartId), "store cart id").then(
              Result.mapError((error) => {
                console.warn("Cart id store failed (non-fatal):", error.message);

                return error;
              }),
            ),
          );
        }

        return liveCartResult(liveResult.success.data ?? {}, resolvedId);
      }),
  );
}

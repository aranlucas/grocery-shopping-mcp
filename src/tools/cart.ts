import { CoercedNumber } from "../utils/schema.js";
import { registerEffectAppTool } from "../utils/effect-mcp.js";
import type { McpRegistration } from "../utils/effect-mcp.js";
import { Fiber, Schema, Effect, Result } from "effect";

import type { AppError } from "../errors.js";
import type { components } from "../services/kroger/cart.js";

import { appResult } from "../app-results.js";
import { cartItemsFingerprint, cartListItems } from "../cart-operations.js";
import type { KrogerClients } from "../services/kroger/client.js";
import type { PreferredLocationStore, ShoppingListStore } from "../utils/shopping-store.js";
import type { CartReceiptItem } from "../cart-operations.js";
import type { CartStore } from "../utils/cart-store.js";

import { conflictError, mutationOutcomeUnknown, validationError } from "../errors.js";
import { storage, tryStorage } from "../utils/result.js";
import { RETAILER_TEXT_NOTICE } from "../utils/format-response.js";
import { getProps } from "../utils/request-identity.js";
import { resolveLocation, type ResolvedLocation } from "../utils/resolve-location.js";
import { APP_VIEW_URI } from "../utils/view-resource.js";
import { coercedBooleanSchema, modalityEnum } from "./schemas.js";
import { storeIdSchema, upcSchema } from "../domain/shopping-schemas.js";

type CartQuantity = { quantity: number };

type CartItemSummary = CartReceiptItem & { productName?: string };

type CartResultPayload = {
  listId?: string;
  name: string;
  items: CartItemSummary[];
  needsUpc: Array<{ productName: string; quantity: number }>;
  outcome: CartOutcome;
  requestedCount: number;
  actionDetail: string;
};

type SubmitCartOptions = {
  receiptListId?: string;
  /** Version of the saved list; an edited list gets a new receipt. */
  listVersion?: number;
  operationId?: string;
  /** The shopper checked the Kroger cart and an earlier unconfirmed add is not there. */
  confirmedNotAdded?: boolean;
};

type CartLineItem = { upc: string; quantity: number };

type CartItem = components["schemas"]["cart.cartItemModel"];

type CartItemRequest = components["schemas"]["cart.cartItemRequestModel"];

type CartAddStatus = "added" | "added_after_edit" | "already_added" | "needs_match";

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
  confirmedNotAdded: Schema.optional(coercedBooleanSchema).pipe(
    Schema.annotateEncoded({
      description:
        "Only after the shopper checked the Kroger cart and confirmed an unconfirmed earlier add of this list or operationId is not there.",
    }),
  ),
}).check(
  Schema.makeFilter(
    (value) =>
      Boolean(value.listId ?? value.items) ||
      "Provide listId (from create_shopping_list) or items (inline upc/quantity pairs).",
  ),
);

function toCartItemSummarys(
  lineItems: LineItem[],
  modality: "PICKUP" | "DELIVERY",
): CartItemSummary[] {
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
 * path (listId and inline items). Every caller claims the same journal
 * operation, so duplicate protection does not depend on the path.
 */
export function addLineItemsToCart(
  carts: CartStore,
  cartClient: KrogerClients["cartClient"],
  lineItems: LineItem[],
  modality: "PICKUP" | "DELIVERY",
  options: SubmitCartOptions = {},
): Effect.Effect<CartAddStatus, AppError> {
  const program = Effect.gen(function* () {
    if (
      lineItems.some(
        (item) => !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 999,
      )
    ) {
      return yield* Effect.fail(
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

    const operationKey = options.receiptListId
      ? `list:${options.receiptListId}`
      : `inline:${options.operationId ?? crypto.randomUUID()}`;

    const claim = yield* tryStorage("claim cart operation", () =>
      carts.operations.begin(operationKey, cartItemsFingerprint(cartItems), {
        list:
          options.listVersion === undefined
            ? undefined
            : { version: options.listVersion, items: cartListItems(cartItems) },
        confirmedNotAdded: options.confirmedNotAdded,
      }),
    );

    if (claim.status === "conflict") {
      return yield* Effect.fail(
        conflictError(
          options.receiptListId
            ? "This version of the list was already added to the Kroger cart with different items or fulfillment; do not retry. Check the Kroger cart, then edit the list or create a new one to add more."
            : "This operationId was already used with different items; do not retry. Check the Kroger cart, then use a new operationId only for an intentional new add.",
        ),
      );
    }

    if (claim.status === "completed") {
      return "already_added" as const;
    }

    const requested = `Requested ${cartQuantitySummary(cartItems)} for ${modality}.`;

    if (claim.status === "pending") {
      return yield* Effect.fail(
        mutationOutcomeUnknown(
          options.confirmedNotAdded
            ? `The earlier add started less than a minute ago and may still be running; do not retry yet. Wait a minute, check the Kroger cart again, and confirm only if the items are not there. ${requested}`
            : `This cart add is pending or its outcome is unknown; do not retry or create a replacement list. Check the Kroger cart first. If the shopper confirms the items are not there, retry with confirmedNotAdded=true. ${requested}`,
        ),
      );
    }

    const { attempt } = claim;

    // A list with no cartable items still claims the operation so a completed or
    // pending add for this list is reported first. There is no upstream mutation
    // to make, so release the claim and let the tool report needs_match.
    if (lineItems.length === 0) {
      yield* tryStorage("release empty cart operation", () =>
        carts.operations.reject(operationKey, attempt),
      );

      return "needs_match" as const;
    }

    const added = yield* submitCartAdd(
      carts,
      cartClient,
      operationKey,
      attempt,
      { items: cartItems },
      requested,
    );

    return claim.earlierVersionAdded === true ? ("added_after_edit" as const) : added;
  });

  // The claim, the add and its receipt run to completion even if this tool call
  // is cancelled, so the journal never misses a committed write. The Kroger
  // request keeps its own deadline and the request-scoped abort signal.
  return Effect.forkDetach(program).pipe(Effect.flatMap(Fiber.join));
}

function submitCartAdd(
  carts: CartStore,
  cartClient: KrogerClients["cartClient"],
  operationKey: string,
  attempt: string,
  requestBody: CartItemRequest,
  requested: string,
): Effect.Effect<CartAddStatus, AppError> {
  return Effect.gen(function* () {
    const added = yield* Effect.result(
      cartClient.PUT(
        "/v1/cart/add",
        { body: requestBody, headers: { "Content-Type": "application/json" } },
        "add items to cart",
      ),
    );

    if (Result.isFailure(added)) {
      const error = added.failure;

      const rejected =
        error._tag === "AuthError" ||
        (error._tag === "ApiError" &&
          error.status !== undefined &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408);

      if (rejected) {
        yield* tryStorage("release rejected cart operation", () =>
          carts.operations.reject(operationKey, attempt),
        ).pipe(
          Effect.catch((failure) =>
            Effect.sync(() => console.warn("Cart claim release failed:", failure.message)),
          ),
        );

        return yield* Effect.fail(error);
      }

      return yield* Effect.fail(
        mutationOutcomeUnknown(
          `Kroger may have accepted the cart add, but confirmation was lost. The outcome is ambiguous; do not retry or create a replacement list. Check the Kroger cart first. If the shopper confirms the items are not there, retry with confirmedNotAdded=true after a minute. ${requested}`,
          error,
        ),
      );
    }

    const committed = yield* Effect.result(
      tryStorage("complete cart operation", () => carts.operations.complete(operationKey, attempt)),
    );

    if (Result.isFailure(committed) || !committed.success) {
      return yield* Effect.fail(
        mutationOutcomeUnknown(
          `Kroger accepted the cart add, but its retry receipt could not be confirmed; do not retry. Check the Kroger cart first. ${requested}`,
          Result.isFailure(committed) ? committed.failure : undefined,
        ),
      );
    }

    return "added" as const;
  });
}

function shoppingStoreLabel(store: ResolvedLocation) {
  return `Shopping store: ${store.locationName ? `${store.locationName} ` : ""}(storeId=${store.locationId})`;
}

const handleInlineItemsCart = Effect.fnUntraced(function* (
  preferredLocation: PreferredLocationStore,
  carts: CartStore,
  cartClient: KrogerClients["cartClient"],
  items: Array<CartLineItem>,
  storeId: string | undefined,
  modality: "PICKUP" | "DELIVERY",
  operationId: string | undefined,
  confirmedNotAdded: boolean | undefined,
) {
  const resolved = yield* resolveLocation(preferredLocation, storeId);

  const status = yield* addLineItemsToCart(carts, cartClient, items, modality, {
    operationId,
    confirmedNotAdded,
  });

  if (status === "already_added") {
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
        items: toCartItemSummarys(items, modality),
        needsUpc: [],
        outcome: "already_added",
        requestedCount: items.length,
        actionDetail: "Already added to cart for this operation",
      }),
    };
  }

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
});

const handleListIdCart = Effect.fnUntraced(function* (
  preferredLocation: PreferredLocationStore,
  shoppingList: ShoppingListStore,
  carts: CartStore,
  cartClient: KrogerClients["cartClient"],
  listId: string,
  storeId: string | undefined,
  requestedModality: "PICKUP" | "DELIVERY" | undefined,
  confirmedNotAdded: boolean | undefined,
) {
  const list = yield* shoppingList.get(listId).pipe(storage("fetch shopping list"));

  if (!list) {
    return yield* Effect.fail(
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
    return yield* Effect.fail(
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

  const receipt = { receiptListId: listId, listVersion: list.version, confirmedNotAdded };

  if (cartable.length === 0) {
    yield* addLineItemsToCart(carts, cartClient, [], modality, receipt);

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

  const resolved = yield* resolveLocation(preferredLocation, reviewedStoreId);

  const lineItems: LineItem[] = cartable.map(({ item, upc }) => ({
    upc,
    quantity: item.quantity,
    productName: item.productName,
  }));

  const status = yield* addLineItemsToCart(carts, cartClient, lineItems, modality, receipt);

  const snapshot = toCartItemSummarys(lineItems, modality);
  const alreadyAdded = status === "already_added";

  const resultParts: string[] = [
    alreadyAdded
      ? `These ${cartQuantitySummary(lineItems)} were already added to your Kroger cart from list "${list.name}" for ${modality}.`
      : `Added ${cartQuantitySummary(lineItems)} from list "${list.name}" to cart for ${modality}. ${shoppingStoreLabel(resolved)}.\n${RETAILER_TEXT_NOTICE}\n${cartable.map(({ item, upc }) => `  - ${item.productName} x${item.quantity} | upc=${upc}`).join("\n")}`,
  ];

  if (status === "added_after_edit") {
    resultParts.push(
      "An earlier version of this list was already added. Kroger adds to cart quantities rather than replacing them, so check the cart for items now added twice.",
    );
  }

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
});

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
    ({ listId, items, storeId, modality, operationId, confirmedNotAdded }) =>
      Effect.gen(function* () {
        yield* getProps;

        if (listId) {
          return yield* handleListIdCart(
            preferredLocation,
            shoppingList,
            carts,
            cartClient,
            listId,
            storeId,
            modality,
            confirmedNotAdded,
          );
        }

        if (items) {
          return yield* handleInlineItemsCart(
            preferredLocation,
            carts,
            cartClient,
            items,
            storeId,
            modality ?? "PICKUP",
            operationId,
            confirmedNotAdded,
          );
        }

        return yield* Effect.fail(
          validationError(
            "Provide either listId (from create_shopping_list) or items (inline upc/quantity pairs).",
          ),
        );
      }),
  );
}

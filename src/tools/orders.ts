import { CoercedNumber, strictStruct } from "../utils/schema.js";
import { registerEffectAppTool } from "../utils/effect-mcp.js";
import type { McpRegistration } from "../utils/effect-mcp.js";
import { Schema, Effect, Result } from "effect";

import type { OrderRecord } from "../domain/shopping.js";
import type { OrderHistoryStore, PreferredLocationStore } from "../utils/shopping-store.js";

import { appResult } from "../app-results.js";
import { formatShoppingListItemCompact } from "../utils/format-response.js";
import { getProps } from "../utils/request-identity.js";
import { safeStorage } from "../utils/result.js";
import { validationError } from "../errors.js";
import { APP_VIEW_URI } from "../utils/view-resource.js";
import { MAX_ITEM_BATCH, storeIdSchema, upcSchema } from "../domain/shopping-schemas.js";

const orderItemSchema = strictStruct({
  upc: Schema.optional(upcSchema).pipe(
    Schema.annotateEncoded({ description: "13-digit UPC from search_products, if known" }),
  ),
  productName: Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(200)),
  quantity: CoercedNumber.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(1))
    .check(Schema.isLessThanOrEqualTo(999))
    .pipe(Schema.withDecodingDefaultType(Effect.sync(() => 1))),
  price: Schema.optional(CoercedNumber.check(Schema.isGreaterThanOrEqualTo(0))),
});

export const recordOrderInputSchema = Schema.Struct({
  items: Schema.mutable(Schema.Array(orderItemSchema))
    .check(Schema.isMinLength(1, { message: "At least one ordered item is required" }))
    .check(Schema.isMaxLength(MAX_ITEM_BATCH))
    .pipe(
      Schema.annotateEncoded({
        description: "Items that were actually purchased in the completed order",
      }),
    ),
  storeId: Schema.optional(storeIdSchema).pipe(
    Schema.annotateEncoded({
      description:
        "8-character storeId from search_stores; defaults to the preferred store. Put a store name in notes if its ID is unknown.",
    }),
  ),
  notes: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  orderId: Schema.optional(
    Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(100)),
  ).pipe(
    Schema.annotateEncoded({
      description:
        "Stable ID for this purchase, such as the Kroger order number. Retrying with the same orderId records the order once.",
    }),
  ),
});

export type OrderToolDependencies = {
  orderHistory: OrderHistoryStore;
  preferredLocation: PreferredLocationStore;
};

export function registerOrderTools(
  server: McpRegistration,
  { orderHistory, preferredLocation }: OrderToolDependencies,
): void {
  registerEffectAppTool(
    server,
    "record_order",
    {
      title: "Record Completed Order",
      description:
        'Records a completed purchase in order history; does not place an order or update the pantry. Pass orderId (e.g. the Kroger order number) so a retry after a lost response does not record it twice. Product names are enough: no search needed for unknown UPCs. storeId defaults to the preferred store; put a different store name in notes if its ID is unknown. Example: {"items":[{"productName":"Milk","quantity":2}]}',
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: recordOrderInputSchema,
    },
    ({ items, storeId, notes, orderId: requestedOrderId }) =>
      Effect.gen(function* () {
        yield* getProps;

        const locationId =
          storeId ??
          (yield* Effect.promise(() =>
            safeStorage(() => preferredLocation.get(), "fetch preferred store").then(
              Result.match({
                onSuccess: (store) => store?.locationId,
                onFailure: () => null,
              }),
            ),
          ));

        const orderId = requestedOrderId ?? `ORD-${crypto.randomUUID()}`;
        const totalItems = items.reduce((sum, item) => sum + item.quantity, 0);

        const estimatedTotal = items.reduce(
          (sum, item) => sum + (item.price ?? 0) * item.quantity,
          0,
        );

        const order: OrderRecord = {
          orderId,
          items,
          totalItems,
          estimatedTotal: estimatedTotal > 0 ? estimatedTotal : undefined,
          placedAt: new Date().toISOString(),
          locationId: locationId ?? undefined,
          notes,
        };

        const result = yield* Effect.promise(() =>
          safeStorage(() => orderHistory.add(order), "record order"),
        );

        if (Result.isFailure(result)) {
          return yield* Effect.fail(result.failure);
        }

        const { record, created } = result.success;

        if (!created && JSON.stringify(record.items) !== JSON.stringify(items)) {
          return yield* Effect.fail(
            validationError(
              `orderId=${orderId} is already recorded with different items. Use a new orderId for a different purchase.`,
            ),
          );
        }

        const pricedLines = record.items.filter((item) => item.price !== undefined).length;

        const summary = `orderId=${record.orderId} | ${record.items.length} line item(s), ${record.totalItems} package(s)`;

        return Object.assign(
          {
            content: [
              {
                type: "text" as const,
                text: [
                  created
                    ? `Order recorded successfully: ${summary}`
                    : `Order already recorded: ${summary}. Nothing was added.`,
                  ...(record.locationId ? [`storeId=${record.locationId}`] : []),
                  ...(record.estimatedTotal === undefined
                    ? []
                    : [
                        `Estimated total: $${record.estimatedTotal.toFixed(2)} (${pricedLines}/${record.items.length} lines priced)`,
                      ]),
                  ...record.items.map((item) => `- ${formatShoppingListItemCompact(item)}`),
                  ...(record.notes ? [`Notes: ${record.notes}`] : []),
                ].join("\n"),
              },
            ],
          },
          appResult("record_order", {
            orderId: record.orderId,
            items: record.items,
            totalItems: record.totalItems,
            estimatedTotal: record.estimatedTotal,
            placedAt: record.placedAt,
            locationId: record.locationId,
            notes: record.notes,
          }),
        );
      }),
  );
}

import type { McpRegistration } from "../utils/effect-mcp.js";
import { Effect, Result } from "effect";
import type { ProductService } from "../services/kroger/product-service.js";
import type {
  EquipmentStore,
  OrderHistoryStore,
  PantryStore,
  PreferredLocationStore,
} from "../utils/shopping-store.js";
import { getProps } from "../utils/request-identity.js";
import { safeStorage } from "../utils/result.js";
import { toonResource } from "../utils/toon.js";

export type ResourceDependencies = {
  productService: Pick<ProductService, "getProduct">;
  equipment: EquipmentStore;
  orderHistory: OrderHistoryStore;
  pantry: PantryStore;
  preferredLocation: PreferredLocationStore;
};

export function registerResources(
  server: McpRegistration,
  { productService, equipment, orderHistory, pantry, preferredLocation }: ResourceDependencies,
): void {
  server.registerResource(
    "Pantry Inventory",
    "shopping://user/pantry",
    {
      description: "Pantry items and quantities for meal planning and shopping.",
      mimeType: "text/toon",
    },
    () =>
      Effect.gen(function* () {
        yield* getProps;

        const result = yield* Effect.promise(() =>
          safeStorage(() => pantry.getAll(), "fetch pantry"),
        );

        if (Result.isFailure(result)) {
          return toonResource("shopping://user/pantry", {
            error: "Failed to fetch pantry data",
          });
        }

        return toonResource("shopping://user/pantry", {
          itemCount: result.success.length,
          items: result.success,
          lastUpdated: new Date().toISOString(),
        });
      }),
  );

  server.registerResource(
    "Kitchen Equipment",
    "shopping://user/kitchen-equipment",
    {
      description: "Kitchen equipment available for cooking.",
      mimeType: "text/toon",
    },
    () =>
      Effect.gen(function* () {
        yield* getProps;

        const result = yield* Effect.promise(() =>
          safeStorage(() => equipment.getAll(), "fetch equipment"),
        );

        if (Result.isFailure(result)) {
          return toonResource("shopping://user/kitchen-equipment", {
            error: "Failed to fetch equipment data",
          });
        }

        return toonResource("shopping://user/kitchen-equipment", {
          itemCount: result.success.length,
          items: result.success,
          lastUpdated: new Date().toISOString(),
        });
      }),
  );

  server.registerResource(
    "Preferred Store",
    "shopping://user/preferred-store",
    {
      description:
        "Default store for product searches and weekly deals. If unset, ask for a ZIP code, then use search_stores and set_preferred_store.",
      mimeType: "text/toon",
    },
    () =>
      Effect.gen(function* () {
        yield* getProps;

        const result = yield* Effect.promise(() =>
          safeStorage(() => preferredLocation.get(), "fetch preferred location"),
        );

        if (Result.isFailure(result)) {
          return toonResource("shopping://user/preferred-store", {
            error: "Failed to fetch preferred store data",
          });
        }

        if (!result.success) {
          return toonResource("shopping://user/preferred-store", {
            message: "No preferred store set",
            instruction:
              "Ask the user for their zip code, then use search_stores to find nearby stores and set_preferred_store to save their choice.",
          });
        }

        return toonResource("shopping://user/preferred-store", result.success);
      }),
  );

  server.registerResource(
    "Order History",
    "shopping://user/order-history",
    {
      description: "Recorded purchases for finding frequent items and planning restocks.",
      mimeType: "text/toon",
    },
    () =>
      Effect.gen(function* () {
        yield* getProps;

        const result = yield* Effect.promise(() =>
          safeStorage(() => orderHistory.getRecent(10), "fetch order history"),
        );

        if (Result.isFailure(result)) {
          return toonResource("shopping://user/order-history", {
            error: "Failed to fetch order data",
          });
        }

        return toonResource("shopping://user/order-history", {
          orderCount: result.success.length,
          orders: result.success,
          lastUpdated: new Date().toISOString(),
        });
      }),
  );

  server.registerProductResource(
    "Product Details",
    {
      description:
        "Detailed information about a specific product by 13-digit UPC. Includes pricing, availability, and location information.",
      mimeType: "text/toon",
    },
    (uri) =>
      Effect.gen(function* () {
        const match = uri.href.match(/shopping:\/\/product\/([0-9]{13})/);

        if (!match) {
          return toonResource(uri.href, {
            error: "Invalid product URI format. Expected: shopping://product/{13-digit-upc}",
          });
        }

        const upc = match[1];

        yield* getProps;

        const locationResult = yield* Effect.promise(() =>
          safeStorage(() => preferredLocation.get(), "fetch preferred location"),
        );

        const locationId = Result.isSuccess(locationResult)
          ? locationResult.success?.locationId
          : undefined;

        const result = yield* Effect.promise(() => productService.getProduct(upc, locationId));

        if (Result.isSuccess(result)) {
          return toonResource(uri.href, result.success);
        }

        if (result.failure.type === "NOT_FOUND") {
          return toonResource(uri.href, {
            error: `No product found with UPC: ${upc}`,
          });
        }

        return toonResource(uri.href, {
          error: `Failed to fetch product: ${result.failure.message}`,
        });
      }),
    (value) =>
      Effect.gen(function* () {
        yield* getProps;
        const prefix = value.trim();

        const ordersResult = yield* Effect.promise(() =>
          safeStorage(() => orderHistory.getRecent(20), "fetch orders for completion"),
        );

        const upcs = new Set<string>();

        if (Result.isSuccess(ordersResult)) {
          for (const order of ordersResult.success) {
            for (const item of order.items) {
              const upc = item.upc;

              if (upc && /^\d{13}$/.test(upc)) {
                upcs.add(upc);
              }
            }
          }
        }

        const matches = [...upcs].filter((upc) => !prefix || upc.startsWith(prefix));

        return matches.slice(0, 50);
      }),
  );
}

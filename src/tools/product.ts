import { CoercedNumber, strictStruct } from "../utils/schema.js";
import { registerEffectAppTool } from "../utils/effect-mcp.js";
import type { McpRegistration } from "../utils/effect-mcp.js";
import { Schema, Effect } from "effect";

import { appResult } from "../app-results.js";
import { toProductData } from "../services/kroger/product-data.js";
import type { ProductService } from "../services/kroger/product-service.js";
import {
  MAX_CATALOG_REQUESTS,
  MAX_TEXT_TERMS,
  isUpcTerm,
} from "../services/kroger/catalog-workload.js";
import { formatProductSearchMarkdown } from "../utils/format-response.js";
import { fromResult, safeStorage } from "../utils/result.js";
import type { PreferredLocationStore } from "../utils/shopping-store.js";
import { APP_VIEW_URI } from "../utils/view-resource.js";
import { storeIdSchema } from "../domain/shopping-schemas.js";

const NO_STORE_NOTICE =
  "No preferred store is set, so prices and availability are not for a specific store, and cart adds will fail. Use search_stores and set_preferred_store first when the user wants to buy.";

export type ProductToolDependencies = {
  productService: Pick<ProductService, "resolveProducts">;
  preferredLocation: PreferredLocationStore;
};

export function registerProductTools(
  server: McpRegistration,
  { productService, preferredLocation }: ProductToolDependencies,
): void {
  registerEffectAppTool(
    server,
    "search_products",
    {
      title: "Search Products",
      description:
        'Compare products, prices, stock, and pickup availability. Pass names or exact UPCs in terms, e.g. {"terms":["milk","bread"]}. Exact UPCs include aisles and variants. Verify matches before copying UPCs into lists or carts.',
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: strictStruct({
        terms: Schema.mutable(
          Schema.Array(
            Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(100)),
          ).annotate({
            message: 'Pass terms as a JSON array of strings. Example: {"terms":["milk"]}',
          }),
        )
          .check(Schema.isMinLength(1, { message: "At least one search term is required" }))
          .check(
            Schema.isMaxLength(MAX_CATALOG_REQUESTS, {
              message: `Maximum ${MAX_CATALOG_REQUESTS} product requests per call.`,
            }),
          )
          .check(
            Schema.makeFilter(
              (terms) =>
                terms.filter((term) => !isUpcTerm(term)).length <= MAX_TEXT_TERMS ||
                `Maximum ${MAX_TEXT_TERMS} text search terms per call (UPC terms don't count).`,
            ),
          )
          .pipe(
            Schema.annotateEncoded({
              description:
                'Required JSON array of product names and/or exact UPCs. Single item: ["milk"]. Multiple items: ["milk","bread"]. Exact UPC: ["0001111041700"].',
            }),
          ),
        storeId: Schema.optional(storeIdSchema).pipe(
          Schema.annotateEncoded({
            description: "8-character storeId from search_stores; defaults to the preferred store",
          }),
        ),
        limitPerTerm: CoercedNumber.check(Schema.isInt())
          .check(Schema.isGreaterThanOrEqualTo(1))
          .check(Schema.isLessThanOrEqualTo(10))
          .pipe(Schema.withDecodingDefaultType(Effect.sync(() => 5)))
          .pipe(Schema.annotateEncoded({ description: "Max products per text term (1-10)" })),
        includeLocation: Schema.Boolean.pipe(
          Schema.withDecodingDefaultType(Effect.sync(() => false)),
        ).pipe(
          Schema.annotateEncoded({
            description: "Include aisle and shelf for each product, for shopping in the store",
          }),
        ),
      }),
    },
    ({ terms, storeId, limitPerTerm, includeLocation }, requestContext) =>
      Effect.gen(function* () {
        let locationId = storeId;

        if (!locationId) {
          const preferred = yield* fromResult(() =>
            safeStorage(() => preferredLocation.get(), "fetch preferred location"),
          );

          locationId = preferred?.locationId;
        }

        const progressToken = requestContext.progressToken;

        const { results, exactUpcs } = yield* fromResult(() =>
          productService.resolveProducts(
            terms,
            { locationId, limitPerTerm },
            async (completed, total) => {
              if (progressToken === undefined) {
                return;
              }

              await Effect.runPromise(
                requestContext.progress({ progressToken, progress: completed, total }),
              );
            },
          ),
        );

        const totalProducts = results.reduce(
          (sum, result) => sum + (result.status === "success" ? result.products.length : 0),
          0,
        );

        const failures = results.filter((result) => result.status === "failed");

        const failure =
          failures.find((result) => result.error.type === "AUTH_ERROR") ?? failures[0];

        if (totalProducts === 0 && failure) {
          return yield* Effect.fail(failure.error);
        }

        const text = `${locationId ? "" : `${NO_STORE_NOTICE}\n\n`}${formatProductSearchMarkdown(results, { includeLocation, exactUpcs })}`;

        // A single exact lookup opens the product detail view in the app.
        const [only] = results;

        if (results.length === 1 && exactUpcs.has(only.term) && only.status === "success") {
          return {
            content: [{ type: "text" as const, text }],
            ...appResult("get_product", {
              product: toProductData(only.products[0], true, only.term),
            }),
          };
        }

        return {
          content: [{ type: "text" as const, text }],
          ...appResult("search_products", {
            results: results.map((result) =>
              result.status === "failed"
                ? {
                    term: result.term,
                    products: [],
                    failed: true,
                    error: result.error.message,
                  }
                : {
                    term: result.term,
                    products: result.products.map((product) =>
                      toProductData(
                        product,
                        includeLocation || exactUpcs.has(result.term),
                        exactUpcs.has(result.term) ? result.term : undefined,
                      ),
                    ),
                    failed: false,
                  },
            ),
            totalProducts,
          }),
        };
      }),
  );
}

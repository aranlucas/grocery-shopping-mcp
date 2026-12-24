import { Effect } from "effect";

import type { AppError } from "../../errors.js";
import type { KrogerClients } from "./client.js";
import type { components as ProductComponents } from "./product.js";

import { notFoundError, validationError } from "../../errors.js";

import {
  MAX_CATALOG_REQUESTS,
  MAX_TEXT_TERMS,
  isUpcTerm,
  normalizeProductTerm,
  mapCatalogRequests,
} from "./catalog-workload.js";
import {
  notifyProgress,
  searchProductsForTerms,
  type ProductSearchResult,
  type ProductSearchOptions,
  type SearchProgress,
} from "./search.js";

type ResolvedProducts = { results: ProductSearchResult[]; exactUpcs: Set<string> };

type Product = ProductComponents["schemas"]["products.productModel"];

/** `not_found` is Kroger's answer that it has no such product; `failed` is no answer. */
export type StoreLookup =
  | { status: "found"; product: Product }
  | { status: "not_found" }
  | { status: "failed"; error: AppError };

/**
 * Kroger documents up to 50 product IDs per request, but its default page is 10
 * and the cache key, which holds the URL, must fit KV's 512 bytes.
 */
const UPCS_PER_REQUEST = 20;

/** Kroger rejected the batch itself, so asking for one product at a time may still work. */
function isBatchRejected(error: AppError): boolean {
  return error._tag === "ApiError" && (error.status === 400 || error.status === 404);
}

/** Kroger leaves out price, stock and fulfillment when a reply is not for a store. */
function hasStoreData(product: Product): boolean {
  return product.items?.[0]?.fulfillment !== undefined;
}

/**
 * Owns normalized, ordered product resolution and bounded enrichment. Provider
 * records and partial failures stay intact so comparison and purchase callers
 * can keep their different availability policies. The client owns KV caching.
 */
export class ProductService {
  constructor(private productClient: KrogerClients["productClient"]) {}

  getProduct(upc: string, locationId?: string): Effect.Effect<Product, AppError> {
    const queryParams: Record<string, string> = {};

    if (locationId) {
      queryParams["filter.locationId"] = locationId;
    }

    return this.productClient
      .GET(
        "/v1/products/{id}",
        { params: { path: { id: upc }, query: queryParams } },
        "get product details",
      )
      .pipe(
        Effect.flatMap((data) =>
          data?.data
            ? Effect.succeed(data.data)
            : Effect.fail(notFoundError(`No information found for UPC: ${upc}`)),
        ),
      );
  }

  /**
   * Read exact products at one store in batches. A product the batch leaves out,
   * or returns without store data, is read alone before it counts as not found.
   * Makes at most `maxRequests`; products past that are reported as failed.
   */
  readAtStore(
    upcs: string[],
    locationId: string,
    maxRequests: number,
  ): Effect.Effect<Map<string, StoreLookup>> {
    const unique = [...new Set(upcs)];

    const batches = Array.from({ length: Math.ceil(unique.length / UPCS_PER_REQUEST) }, (_, i) =>
      unique.slice(i * UPCS_PER_REQUEST, (i + 1) * UPCS_PER_REQUEST),
    );

    const lookups = new Map<string, StoreLookup>();

    const readBatch = (batch: string[]) =>
      this.productClient
        .GET(
          "/v1/products",
          {
            params: {
              query: {
                "filter.productId": batch.join(","),
                "filter.locationId": locationId,
                "filter.limit": batch.length,
              },
            },
          },
          "read list products",
        )
        .pipe(
          Effect.match({
            onSuccess: (data) => {
              for (const product of data?.data ?? []) {
                const upc = (product.upc ?? product.productId ?? "").trim().padStart(13, "0");

                if (batch.includes(upc) && hasStoreData(product)) {
                  lookups.set(upc, { status: "found", product });
                }
              }
            },
            onFailure: (error) => {
              if (!isBatchRejected(error)) {
                for (const upc of batch) {
                  lookups.set(upc, { status: "failed", error });
                }
              }
            },
          }),
        );

    const readOne = (upc: string) =>
      this.getProduct(upc, locationId).pipe(
        Effect.match({
          onSuccess: (product): StoreLookup => ({ status: "found", product }),
          onFailure: (error): StoreLookup =>
            error._tag === "NotFoundError" || (error._tag === "ApiError" && error.status === 404)
              ? { status: "not_found" }
              : { status: "failed", error },
        }),
        Effect.tap((lookup) => Effect.sync(() => lookups.set(upc, lookup))),
      );

    return Effect.gen(function* () {
      yield* mapCatalogRequests(batches, readBatch);

      const unresolved = unique.filter((upc) => !lookups.has(upc));
      const allowed = Math.max(0, maxRequests - batches.length);

      yield* mapCatalogRequests(unresolved.slice(0, allowed), readOne);

      for (const upc of unresolved.slice(allowed)) {
        lookups.set(upc, {
          status: "failed",
          error: validationError(
            "Too many products needed their own lookup. Check a shorter list.",
          ),
        });
      }

      return lookups;
    });
  }

  resolveProducts(
    terms: string[],
    params: ProductSearchOptions,
    onComplete?: SearchProgress,
  ): Effect.Effect<ResolvedProducts, AppError> {
    if (terms.length > MAX_CATALOG_REQUESTS) {
      return Effect.fail(
        validationError(
          `Maximum ${MAX_CATALOG_REQUESTS} product requests per call. Split the request into smaller batches.`,
        ),
      );
    }

    const normalized = terms.map(normalizeProductTerm);

    if (normalized.filter((term) => !isUpcTerm(term)).length > MAX_TEXT_TERMS) {
      return Effect.fail(validationError(`Maximum ${MAX_TEXT_TERMS} text search terms per call.`));
    }

    const uniqueTerms = [...new Set(normalized)];
    const exactUpcs = new Set(uniqueTerms.filter(isUpcTerm));
    let completed = 0;

    const resolve = (term: string, index: number): Effect.Effect<ProductSearchResult> => {
      const request = { requestId: `product_${index}`, term };

      if (exactUpcs.has(term)) {
        return this.getProduct(term, params.locationId).pipe(
          Effect.match({
            onSuccess: (product): ProductSearchResult => ({
              ...request,
              status: "success",
              products: [product],
            }),
            onFailure: (error): ProductSearchResult => ({ ...request, status: "failed", error }),
          }),
        );
      }

      return searchProductsForTerms(this.productClient, [request], params).pipe(
        Effect.map(([result]) => result),
      );
    };

    return mapCatalogRequests(uniqueTerms, (term, index) =>
      resolve(term, index).pipe(
        Effect.tap(() => {
          completed++;

          return notifyProgress(onComplete, completed, uniqueTerms.length);
        }),
      ),
    ).pipe(Effect.map((results) => ({ results, exactUpcs })));
  }

  enrichProductNames(
    upcs: string[],
    locationId?: string,
  ): Effect.Effect<Array<string | null>, AppError> {
    const normalized = upcs.map((upc) => upc.trim().padStart(13, "0"));

    return this.resolveProducts(normalized, { locationId, limitPerTerm: 1 }).pipe(
      Effect.map(({ results }) => {
        const names = new Map(
          results.map((result) => [
            result.term,
            result.status === "success" ? (result.products[0]?.description ?? null) : null,
          ]),
        );

        return normalized.map((upc) => names.get(upc) ?? null);
      }),
    );
  }
}

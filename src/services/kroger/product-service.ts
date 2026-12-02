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

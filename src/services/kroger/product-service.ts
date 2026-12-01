import { Result } from "effect";

import type { AppError } from "../../errors.js";
import type { KrogerClients } from "./client.js";
import type { components as ProductComponents } from "./product.js";

import { notFoundError, validationError } from "../../errors.js";
import { fromApiResponse } from "../../utils/result.js";

import {
  MAX_CATALOG_REQUESTS,
  MAX_TEXT_TERMS,
  isUpcTerm,
  normalizeProductTerm,
  mapCatalogRequests,
} from "./catalog-workload.js";
import {
  searchProductsForTerms,
  type ProductSearchResult,
  type ProductSearchOptions,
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

  getProduct(upc: string, locationId?: string): Promise<Result.Result<Product, AppError>> {
    const queryParams: Record<string, string> = {};

    if (locationId) {
      queryParams["filter.locationId"] = locationId;
    }

    return fromApiResponse(
      () =>
        this.productClient.GET("/v1/products/{id}", {
          params: { path: { id: upc }, query: queryParams },
        }),
      "get product details",
    ).then(
      Result.flatMap((data) => {
        const product = data?.data;

        if (!product) {
          return Result.fail(notFoundError(`No information found for UPC: ${upc}`));
        }

        return Result.succeed(product);
      }),
    );
  }

  async resolveProducts(
    terms: string[],
    params: ProductSearchOptions,
    onComplete?: (completed: number, total: number) => Promise<void> | void,
  ): Promise<Result.Result<ResolvedProducts, AppError>> {
    if (terms.length > MAX_CATALOG_REQUESTS) {
      return Result.fail(
        validationError(
          `Maximum ${MAX_CATALOG_REQUESTS} product requests per call. Split the request into smaller batches.`,
        ),
      );
    }

    const normalized = terms.map(normalizeProductTerm);

    if (normalized.filter((term) => !isUpcTerm(term)).length > MAX_TEXT_TERMS) {
      return Result.fail(validationError(`Maximum ${MAX_TEXT_TERMS} text search terms per call.`));
    }

    const uniqueTerms = [...new Set(normalized)];
    const exactUpcs = new Set(uniqueTerms.filter(isUpcTerm));
    let completed = 0;

    const results = await mapCatalogRequests(uniqueTerms, async (term, index) => {
      const request = { requestId: `product_${index}`, term };
      let result: ProductSearchResult;

      if (exactUpcs.has(term)) {
        result = Result.match(await this.getProduct(term, params.locationId), {
          onSuccess: (product) => ({
            ...request,
            status: "success" as const,
            products: [product],
          }),
          onFailure: (error) => ({ ...request, status: "failed" as const, error }),
        });
      } else {
        [result] = await searchProductsForTerms(this.productClient, [request], params);
      }

      completed++;

      try {
        await onComplete?.(completed, uniqueTerms.length);
      } catch (cause) {
        console.warn("Search progress notification failed:", cause);
      }

      return result;
    });

    return Result.succeed({ results, exactUpcs });
  }

  async enrichProductNames(
    upcs: string[],
    locationId?: string,
  ): Promise<Result.Result<Array<string | null>, AppError>> {
    const normalized = upcs.map((upc) => upc.trim().padStart(13, "0"));

    const resolved = await this.resolveProducts(normalized, {
      locationId,
      limitPerTerm: 1,
    });

    return Result.map(resolved, ({ results }) => {
      const names = new Map(
        results.map((result) => [
          result.term,
          result.status === "success" ? (result.products[0]?.description ?? null) : null,
        ]),
      );

      return normalized.map((upc) => names.get(upc) ?? null);
    });
  }

  async enrichProductName(upc: string, locationId?: string): Promise<string | null> {
    return this.getProduct(upc, locationId).then(
      Result.match({
        onSuccess: (product) => product.description ?? null,
        onFailure: () => null,
      }),
    );
  }
}

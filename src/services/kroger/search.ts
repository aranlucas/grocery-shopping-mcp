import { Cache, Cause, Effect } from "effect";
/**
 * Kroger product search, shared by the product search tool, the
 * `search_products` MCP App payload, and `shop_for_items`. Those three need the
 * full Kroger records for product selection and presentation.
 */
import type { AppError } from "../../errors.js";
import type { KrogerClients } from "./client.js";
import type { components as ProductComponents, operations } from "./product.js";

import { validationError } from "../../errors.js";

import { MAX_TEXT_TERMS, mapCatalogRequests } from "./catalog-workload.js";

export type ProductSearchOptions = { locationId?: string; limitPerTerm: number };

type Product = ProductComponents["schemas"]["products.productModel"];

export type ProductSearchRequest = {
  requestId: string;
  term: string;
};

export type ProductSearchSuccess = ProductSearchRequest & {
  status: "success";
  products: Product[];
};

export type ProductSearchFailure = ProductSearchRequest & {
  status: "failed";
  error: AppError;
};

export type ProductSearchResult = ProductSearchSuccess | ProductSearchFailure;

/** Kroger's `filter.term` limits (kroger/product.json). */
const MIN_TERM_CHARS = 3;

const MAX_TERM_WORDS = 8;

/** Trims a term to Kroger's word limit; longer terms are rejected upstream. */
function toKrogerTerm(term: string): string {
  return term.trim().split(/\s+/).slice(0, MAX_TERM_WORDS).join(" ");
}

/** Progress after each finished term; a failed notification never fails the search. */
export type SearchProgress = (completed: number, total: number) => Effect.Effect<void, unknown>;

export function notifyProgress(
  onComplete: SearchProgress | undefined,
  completed: number,
  total: number,
) {
  return onComplete
    ? onComplete(completed, total).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() =>
            console.warn("Search progress notification failed:", Cause.squash(cause)),
          ),
        ),
      )
    : Effect.void;
}

function sortPickupFirst(products: Product[]) {
  return products.toSorted((a, b) => {
    const aPickup = a.items?.[0]?.fulfillment?.curbside === true;
    const bPickup = b.items?.[0]?.fulfillment?.curbside === true;

    if (aPickup === bPickup) {
      return 0;
    }

    return aPickup ? -1 : 1;
  });
}

/** Search Kroger for each term. Per-term failures are results, so this never fails. */
export function searchProductsForTerms(
  productClient: KrogerClients["productClient"],
  requests: ProductSearchRequest[],
  params: ProductSearchOptions,
  onSearchComplete?: SearchProgress,
): Effect.Effect<ProductSearchResult[]> {
  if (requests.length > MAX_TEXT_TERMS) {
    return Effect.succeed(
      requests.map((request) => ({
        ...request,
        status: "failed" as const,
        error: validationError(`Maximum ${MAX_TEXT_TERMS} text search terms per call.`),
      })),
    );
  }

  const lookup = (term: string) => {
    const queryParams: operations["productGet"]["parameters"]["query"] = {
      "filter.term": term,
      "filter.fulfillment": "ais",
      "filter.limit": params.limitPerTerm,
    };

    if (params.locationId) {
      queryParams["filter.locationId"] = params.locationId;
    }

    return productClient.GET(
      "/v1/products",
      { params: { query: queryParams } },
      `search products for "${term}"`,
    );
  };

  return Effect.gen(function* () {
    // Share only the provider lookup. Each input keeps its identity and progress event.
    const queries = yield* Cache.make({ capacity: MAX_TEXT_TERMS, lookup });
    let completedSearches = 0;
    const totalSearches = requests.length;

    const search = (request: ProductSearchRequest): Effect.Effect<ProductSearchResult> => {
      const term = toKrogerTerm(request.term);

      if (term.length < MIN_TERM_CHARS) {
        return Effect.sync(() => {
          completedSearches++;

          return {
            ...request,
            status: "failed" as const,
            error: validationError(
              `"${request.term}" is too short; Kroger needs at least ${MIN_TERM_CHARS} characters. Search by the full product name.`,
            ),
          };
        });
      }

      return Cache.get(queries, term).pipe(
        Effect.match({
          onSuccess: (data): ProductSearchResult => ({
            ...request,
            status: "success",
            products: sortPickupFirst(
              (data?.data ?? []).filter((product) => Boolean(product.upc?.trim())),
            ),
          }),
          onFailure: (error): ProductSearchResult => {
            logProductSearchError(request.term, error);

            return { ...request, status: "failed", error };
          },
        }),
        Effect.tap(() => {
          completedSearches++;

          return notifyProgress(onSearchComplete, completedSearches, totalSearches);
        }),
      );
    };

    return yield* mapCatalogRequests(requests, search);
  });
}

export function logProductSearchError(term: string, error: AppError) {
  if (error._tag === "AuthError") {
    console.warn(`Search unavailable for "${term}":`, error.message);

    return;
  }

  console.error(`Error searching products for "${term}":`, error.message);
}

import { Effect } from "effect";

/** Per-operation catalog budget, shared by search and list enrichment.
 * Forty exact products fit a normal grocery list while bounding provider work;
 * text search remains capped at ten, with at most five requests in flight.
 */
export const MAX_CATALOG_REQUESTS = 40;

export const MAX_TEXT_TERMS = 10;

export const CATALOG_CONCURRENCY = 5;

/** Preserve the search tool's distinction between names and copied UPCs. */
export function isUpcTerm(term: string): boolean {
  return /^\d{8,13}$/.test(term.trim());
}

export function normalizeProductTerm(term: string): string {
  const trimmed = term.trim();

  return isUpcTerm(trimmed) ? trimmed.padStart(13, "0") : trimmed;
}

/** Resolve catalog requests in input order with at most `concurrency` (default five) in flight. */
export function mapCatalogRequests<T, R, E, Env>(
  items: ReadonlyArray<T>,
  resolve: (item: T, index: number) => Effect.Effect<R, E, Env>,
  concurrency = CATALOG_CONCURRENCY,
): Effect.Effect<R[], E, Env> {
  return Effect.forEach(items, resolve, { concurrency });
}

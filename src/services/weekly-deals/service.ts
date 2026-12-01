import { Effect, Result } from "effect";

import type { AppError } from "../../errors.js";
import type { QfcDealsApiResponse, WeeklyDealsCacheEntry } from "./schema.js";
import type { WeeklyDealsCache, WeeklyDealsCacheParams } from "./cache.js";

import { AppErrorException, networkError, notFoundError } from "../../errors.js";
import { addWeeklyDealsWarning as addWarning, buildWeeklyDealsCacheKey } from "./cache.js";
import { fromResult, runResult } from "../../utils/result.js";
import { weeklyDealWarning } from "./schema.js";

// Fetch limits form the cache identity shared by browsing, meal planning and item flags.
export const WEEKLY_DEALS_FETCH = { limit: 50, pageLimit: 2 } as const;

export type WeeklyDealsServiceDependencies = {
  resolveLocationId: (storeId: string | undefined) => Promise<Result.Result<string, AppError>>;
  weeklyDealsCache: WeeklyDealsCache;
  fetchLive: (params: {
    locationId: string;
    limit: number;
    pageLimit: number;
    signal?: AbortSignal;
  }) => Promise<QfcDealsApiResponse>;
};

export type LoadedWeeklyDeals = {
  data: QfcDealsApiResponse;
  cacheState: "miss" | "fresh" | "stale";
};

export type WeeklyDealsLoadParams = {
  storeId?: string;
  limit: number;
  pageLimit: number;
  signal?: AbortSignal;
};

export type WeeklyDealsLoader = (
  params: WeeklyDealsLoadParams,
) => Promise<Result.Result<LoadedWeeklyDeals, AppError>>;

/**
 * Shared cache/live policy for weekly deals.  MCP tools provide dependencies
 * through `WeeklyDealsServiceDependencies`; this module owns stale fallback,
 * degraded refresh handling, and cache write policy.
 */
export function loadWeeklyDeals(
  deps: WeeklyDealsServiceDependencies,
  { storeId, limit, pageLimit, signal }: WeeklyDealsLoadParams,
): Promise<Result.Result<LoadedWeeklyDeals, AppError>> {
  return runResult(
    Effect.gen(function* (): Effect.fn.Return<LoadedWeeklyDeals, AppError> {
      const locationId = yield* fromResult(() => deps.resolveLocationId(storeId)).pipe(
        Effect.mapError((error) =>
          error.type === "NOT_FOUND"
            ? notFoundError(
                "No store set. Use search_stores then set_preferred_store, or pass storeId.",
              )
            : error,
        ),
      );

      const cacheKey = buildWeeklyDealsCacheKey({ locationId, limit, pageLimit });

      const cacheResult = yield* Effect.result(
        fromResult(() => deps.weeklyDealsCache.read(cacheKey)),
      );

      const cacheReadError = Result.isFailure(cacheResult) ? cacheResult.failure : undefined;

      let staleEntry: WeeklyDealsCacheEntry | null = null;

      if (Result.isSuccess(cacheResult)) {
        if (cacheResult.success.kind === "fresh") {
          return {
            data: addWarning(cacheResult.success.entry.data, weeklyDealWarning("cache_served")),
            cacheState: "fresh",
          };
        }

        if (cacheResult.success.kind === "stale") {
          staleEntry = cacheResult.success.entry;
        }
      }

      const liveResult = yield* Effect.result(
        Effect.tryPromise({
          try: async () => {
            const options: Parameters<WeeklyDealsServiceDependencies["fetchLive"]>[0] = {
              locationId,
              limit,
              pageLimit,
            };

            if (signal) {
              options.signal = signal;
            }

            const liveData = await deps.fetchLive(options);

            // A timed-out source must not replace a usable stale entry or be cached
            // as a successful empty response.
            signal?.throwIfAborted();

            return liveData;
          },
          catch: (error): AppError =>
            error instanceof AppErrorException
              ? error.appError
              : networkError(
                  `Failed to fetch weekly deals: ${error instanceof Error ? error.message : String(error)}`,
                  error,
                ),
        }),
      );

      if (Result.isSuccess(liveResult)) {
        let liveData = liveResult.success;
        const degraded = liveData.meta?.degraded === true;

        if (degraded && staleEntry) {
          return {
            data: addWarning(
              staleEntry.data,
              weeklyDealWarning("live_refresh_partial", {
                action: "served_stale_cache",
              }),
            ),
            cacheState: "stale",
          };
        }

        if (cacheReadError) {
          liveData = addWarning(
            liveData,
            weeklyDealWarning("cache_read_failed", {
              error: cacheReadError.message,
            }),
          );
        }

        if (degraded) {
          liveData = addWarning(
            liveData,
            weeklyDealWarning("live_refresh_partial", {
              action: "not_cached",
            }),
          );
        } else if (!cacheReadError) {
          const cacheWriteResult = yield* Effect.result(
            fromResult(() => deps.weeklyDealsCache.write(cacheKey, liveData)),
          );

          if (Result.isFailure(cacheWriteResult)) {
            liveData = addWarning(
              liveData,
              weeklyDealWarning("cache_write_failed", {
                error: cacheWriteResult.failure.message,
              }),
            );
          }
        }

        return { data: liveData, cacheState: "miss" };
      }

      if (staleEntry) {
        return {
          data: addWarning(
            staleEntry.data,
            weeklyDealWarning("live_refresh_failed", {
              error: liveResult.failure.message,
            }),
          ),
          cacheState: "stale",
        };
      }

      return yield* Effect.fail(liveResult.failure);
    }),
  );
}

/**
 * Reads the cache for best-effort item annotations.  The caller intentionally
 * gets stale entries during the grace period, but never triggers a network
 * fetch or exposes cache/storage errors to a shopping tool.
 */
export async function getCachedWeeklyDealsForFlags(
  weeklyDealsCache: WeeklyDealsCache,
  params: WeeklyDealsCacheParams,
): Promise<QfcDealsApiResponse | null> {
  const key = buildWeeklyDealsCacheKey(params);
  const result = await weeklyDealsCache.read(key);

  if (Result.isFailure(result)) {
    return null;
  }

  if (result.success.kind === "miss") {
    return null;
  }

  return result.success.entry.data;
}

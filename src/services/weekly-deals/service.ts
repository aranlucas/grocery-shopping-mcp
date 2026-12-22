import { Cause, Effect, Result } from "effect";

import type { AppError } from "../../errors.js";
import type { WaitUntil } from "../kroger/client.js";
import type { QfcDealsApiResponse } from "./schema.js";
import type { WeeklyDealsCache, WeeklyDealsCacheParams } from "./cache.js";

import { isAppError, networkError, notFoundError } from "../../errors.js";
import { addWeeklyDealsWarning as addWarning, buildWeeklyDealsCacheKey } from "./cache.js";
import { withCurrentDeals } from "./current-deals.js";
import { weeklyDealWarning } from "./schema.js";

/**
 * Fetch limits form the cache identity shared by browsing, meal planning and item flags.
 * A Workers Free invocation may make 50 external requests. The ad takes one for the
 * circular, one for its listing, one per page and one per offer: at most 45 here,
 * which leaves room for the signing keys.
 */
export const WEEKLY_DEALS_FETCH = { limit: 40, pageLimit: 3 } as const;

/** Work passed to `waitUntil` is cancelled 30 seconds after the response. */
const BACKGROUND_REFRESH_TIMEOUT_MS = 25_000;

type FetchLiveParams = {
  locationId: string;
  limit: number;
  pageLimit: number;
  /** Fail instead of falling back to product searches when the ad cannot be read. */
  adOnly?: boolean;
  signal?: AbortSignal;
};

export type WeeklyDealsServiceDependencies = {
  resolveLocationId: (storeId: string | undefined) => Effect.Effect<string, AppError>;
  weeklyDealsCache: WeeklyDealsCache;
  fetchLive: (params: FetchLiveParams) => Promise<QfcDealsApiResponse>;
  waitUntil?: WaitUntil;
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
) => Effect.Effect<LoadedWeeklyDeals, AppError>;

function fetchLiveDeals(
  deps: WeeklyDealsServiceDependencies,
  params: FetchLiveParams,
): Effect.Effect<QfcDealsApiResponse, AppError> {
  return Effect.tryPromise({
    try: async () => {
      const liveData = await deps.fetchLive(params);

      // A timed-out source must not be cached as a successful empty response.
      params.signal?.throwIfAborted();

      return liveData;
    },
    catch: (error): AppError =>
      isAppError(error)
        ? error
        : networkError(
            `Failed to fetch weekly deals: ${error instanceof Error ? error.message : String(error)}`,
            error,
          ),
  });
}

/**
 * Replaces a stale entry after the response is sent. It has its own deadline
 * because the request's signal may abort as soon as the client has its answer,
 * and it reads only the ad, so a failure keeps the running ad's real prices.
 */
function refreshInBackground(
  deps: WeeklyDealsServiceDependencies,
  cacheKey: string,
  params: Pick<FetchLiveParams, "locationId" | "limit" | "pageLimit">,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!(yield* deps.weeklyDealsCache.claimRefresh(cacheKey))) {
      return;
    }

    const liveData = yield* fetchLiveDeals(deps, {
      ...params,
      adOnly: true,
      signal: AbortSignal.timeout(BACKGROUND_REFRESH_TIMEOUT_MS),
    });

    if (liveData.meta?.degraded !== true) {
      yield* deps.weeklyDealsCache.write(cacheKey, liveData);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() =>
        console.warn("Weekly deals background refresh failed:", Cause.squash(cause)),
      ),
    ),
  );
}

/**
 * Shared cache/live policy for weekly deals. A stale entry's ad is still
 * running, so it is returned at once and refreshed after the response. Once the
 * ad ends its entry is a miss, and the caller waits for the new ad.
 */
export function loadWeeklyDeals(
  deps: WeeklyDealsServiceDependencies,
  { storeId, limit, pageLimit, signal }: WeeklyDealsLoadParams,
): Effect.Effect<LoadedWeeklyDeals, AppError> {
  return Effect.gen(function* (): Effect.fn.Return<LoadedWeeklyDeals, AppError> {
    const locationId = yield* deps
      .resolveLocationId(storeId)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "NotFoundError"
            ? notFoundError(
                "No store set. Use search_stores then set_preferred_store, or pass storeId.",
              )
            : error,
        ),
      );

    const cacheKey = buildWeeklyDealsCacheKey({ locationId, limit, pageLimit });
    const cacheResult = yield* Effect.result(deps.weeklyDealsCache.read(cacheKey));

    if (Result.isSuccess(cacheResult) && cacheResult.success.kind !== "miss") {
      const { kind, entry } = cacheResult.success;

      if (kind === "fresh") {
        return {
          data: addWarning(entry.data, weeklyDealWarning("cache_served")),
          cacheState: kind,
        };
      }

      const refresh = Effect.runPromise(
        refreshInBackground(deps, cacheKey, { locationId, limit, pageLimit }),
      );

      deps.waitUntil?.(refresh);

      return {
        data: addWarning(entry.data, weeklyDealWarning("cache_refreshing")),
        cacheState: kind,
      };
    }

    const liveData = yield* fetchLiveDeals(deps, { locationId, limit, pageLimit, signal });

    if (liveData.meta?.degraded === true) {
      return {
        data: addWarning(liveData, weeklyDealWarning("live_refresh_partial")),
        cacheState: "miss",
      };
    }

    if (Result.isFailure(cacheResult)) {
      return {
        data: addWarning(
          liveData,
          weeklyDealWarning("cache_read_failed", { error: cacheResult.failure.message }),
        ),
        cacheState: "miss",
      };
    }

    const cacheWriteResult = yield* Effect.result(deps.weeklyDealsCache.write(cacheKey, liveData));

    return {
      data: Result.isFailure(cacheWriteResult)
        ? addWarning(
            liveData,
            weeklyDealWarning("cache_write_failed", { error: cacheWriteResult.failure.message }),
          )
        : liveData,
      cacheState: "miss",
    };
  }).pipe(Effect.map((loaded) => ({ ...loaded, data: withCurrentDeals(loaded.data) })));
}

/**
 * Reads the cache for best-effort item annotations. It never triggers a network
 * fetch or exposes cache/storage errors to a shopping tool.
 */
export function getCachedWeeklyDealsForFlags(
  weeklyDealsCache: WeeklyDealsCache,
  params: WeeklyDealsCacheParams,
): Effect.Effect<QfcDealsApiResponse | null> {
  return weeklyDealsCache.read(buildWeeklyDealsCacheKey(params)).pipe(
    Effect.map((result) => (result.kind === "miss" ? null : withCurrentDeals(result.entry.data))),
    Effect.orElseSucceed(() => null),
  );
}

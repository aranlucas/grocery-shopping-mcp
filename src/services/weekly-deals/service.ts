import { Cause, Effect, Result } from "effect";

import type { AppError } from "../../errors.js";
import type { WaitUntil } from "../kroger/client.js";
import type { QfcWeeklyDealsOptions, readOfferPrices } from "../qfc-weekly-deals.js";
import type { NormalizedWeeklyDeal, QfcDealsApiResponse, WeeklyDealsCacheEntry } from "./schema.js";
import type { CacheReadResult, WeeklyDealsCache, WeeklyDealsCacheParams } from "./cache.js";
import type { DealsPage } from "./paging.js";

import { isAppError, networkError, notFoundError } from "../../errors.js";
import { addWeeklyDealsWarning as addWarning, buildWeeklyDealsCacheKey } from "./cache.js";
import { currentDealFilter } from "./current-deals.js";
import { isUnpriced, isUnread, readingOrder, selectDeals } from "./paging.js";
import { weeklyDealWarning } from "./schema.js";

/** Work passed to `waitUntil` is cancelled 30 seconds after the response. */
const BACKGROUND_READ_TIMEOUT_MS = 25_000;

type FetchLiveParams = Pick<QfcWeeklyDealsOptions, "known" | "prioritize" | "signal"> & {
  locationId: string;
  /** Fail instead of falling back to product searches when the ad cannot be read. */
  adOnly?: boolean;
};

export type WeeklyDealsServiceDependencies = {
  resolveLocationId: (storeId: string | undefined) => Effect.Effect<string, AppError>;
  weeklyDealsCache: WeeklyDealsCache;
  fetchLive: (params: FetchLiveParams) => Promise<QfcDealsApiResponse>;
  readPrices: typeof readOfferPrices;
  waitUntil?: WaitUntil;
};

export type LoadedWeeklyDeals = {
  data: QfcDealsApiResponse;
  cacheState: "miss" | "fresh" | "stale";
};

export type WeeklyDealsLoadParams = {
  storeId?: string;
  /** The deals the caller will show. Their prices are read before the answer. */
  page: DealsPage;
  signal?: AbortSignal;
};

type CachedDeals = Exclude<CacheReadResult, { kind: "miss" }>;

type BackgroundReadParams = { locationId: string; page: DealsPage };

type CachedLoadParams = BackgroundReadParams & { signal?: AbortSignal };

export type WeeklyDealsLoader = (
  params: WeeklyDealsLoadParams,
) => Effect.Effect<LoadedWeeklyDeals, AppError>;

/** Runs a Promise-based ad read, whose errors may not be typed. */
function tryAdRead<T>(read: () => Promise<T>, signal?: AbortSignal): Effect.Effect<T, AppError> {
  return Effect.tryPromise({
    try: async () => {
      const result = await read();

      // A timed-out source must not be cached as a successful empty response.
      signal?.throwIfAborted();

      return result;
    },
    catch: (error): AppError =>
      isAppError(error)
        ? error
        : networkError(
            "Failed to fetch weekly deals. Try again later, or use search_products for current prices.",
            error,
          ),
  });
}

function fetchLiveDeals(
  deps: WeeklyDealsServiceDependencies,
  params: FetchLiveParams,
): Effect.Effect<QfcDealsApiResponse, AppError> {
  return tryAdRead(() => deps.fetchLive(params), params.signal);
}

/**
 * Reads the prices of `offers` and saves the result. Failed reads are saved too, so
 * the next call does not wait for them again. Background work retries them.
 * With concurrent calls the last write wins. Missing prices are read on demand.
 */
function readMorePrices(
  deps: WeeklyDealsServiceDependencies,
  cacheKey: string,
  entry: WeeklyDealsCacheEntry,
  offers: NormalizedWeeklyDeal[],
  signal?: AbortSignal,
): Effect.Effect<QfcDealsApiResponse, AppError> {
  return Effect.gen(function* () {
    const { deals, tally } = yield* tryAdRead(
      () => deps.readPrices({ data: entry.data, offers, signal }),
      signal,
    );

    const data = {
      ...entry.data,
      deals,
      // These counted the unread offers of an earlier read.
      warnings: entry.data.warnings.filter(({ code }) => code !== "print_ad_offers_partial"),
    };

    if (tally.total > 0) {
      yield* deps.weeklyDealsCache
        .write(cacheKey, data, entry)
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => console.warn("Weekly deal prices were not cached:", error)),
          ),
        );
    }

    return tally.failed > 0
      ? addWarning(
          data,
          weeklyDealWarning("print_ad_offers_partial", {
            failedOffers: tally.failed,
            totalOffers: tally.total,
          }),
        )
      : data;
  });
}

/**
 * Reads the ad after the response is sent: all of it again when the entry is
 * stale, otherwise the prices still missing. It has its own deadline because the
 * request's signal may abort as soon as the client has its answer, and it never
 * searches products, so a failure keeps the running ad's real prices.
 */
function readInBackground(
  deps: WeeklyDealsServiceDependencies,
  cacheKey: string,
  { kind, entry }: CachedDeals,
  { locationId, page }: BackgroundReadParams,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!(yield* deps.weeklyDealsCache.claimRefresh(cacheKey))) {
      return;
    }

    const signal = AbortSignal.timeout(BACKGROUND_READ_TIMEOUT_MS);

    if (kind === "fresh") {
      const unread = readingOrder(entry.data.deals, page).filter(isUnread);
      yield* readMorePrices(deps, cacheKey, entry, unread, signal);

      return;
    }

    const liveData = yield* fetchLiveDeals(deps, {
      locationId,
      known: entry.data,
      prioritize: (deals) => readingOrder(deals, page),
      adOnly: true,
      signal,
    });

    if (liveData.meta?.degraded !== true) {
      yield* deps.weeklyDealsCache.write(cacheKey, liveData);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => console.warn("Weekly deals background read failed:", Cause.squash(cause))),
    ),
  );
}

/**
 * Answers from a cached ad that is still running. One invocation has requests for
 * either the page's missing prices or background work, so it never does both.
 */
function loadCachedDeals(
  deps: WeeklyDealsServiceDependencies,
  cacheKey: string,
  cached: CachedDeals,
  { locationId, page, signal }: CachedLoadParams,
): Effect.Effect<LoadedWeeklyDeals, AppError> {
  return Effect.gen(function* () {
    const { kind, entry } = cached;

    if (selectDeals(entry.data, page).needsPrices) {
      const unpriced = readingOrder(entry.data.deals, page).filter(isUnpriced);
      const data = yield* readMorePrices(deps, cacheKey, entry, unpriced, signal);

      return { data: addWarning(data, weeklyDealWarning("cache_served")), cacheState: kind };
    }

    if (kind === "stale" || entry.data.deals.some(isUnread)) {
      const read = Effect.runPromise(
        readInBackground(deps, cacheKey, cached, { locationId, page }),
      );

      deps.waitUntil?.(read);
    }

    return {
      data: addWarning(
        entry.data,
        weeklyDealWarning(kind === "stale" ? "cache_refreshing" : "cache_served"),
      ),
      cacheState: kind,
    };
  });
}

/** The deals are still good, so the caller gets a warning and the log gets the error. */
function withCacheFailure(
  data: QfcDealsApiResponse,
  code: "cache_read_failed" | "cache_write_failed",
  error: AppError,
): QfcDealsApiResponse {
  console.warn(`Weekly deals cache failed (${code}):`, error);

  return addWarning(data, weeklyDealWarning(code));
}

/**
 * Shared cache/live policy for weekly deals. A stale entry's ad is still
 * running, so it is returned at once and refreshed after the response. Once the
 * ad ends its entry is a miss, and the caller waits for the new ad.
 */
export function loadWeeklyDeals(
  deps: WeeklyDealsServiceDependencies,
  { storeId, page, signal }: WeeklyDealsLoadParams,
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

    const cacheKey = buildWeeklyDealsCacheKey({ locationId });
    const cacheResult = yield* Effect.result(deps.weeklyDealsCache.read(cacheKey));

    if (Result.isSuccess(cacheResult) && cacheResult.success.kind !== "miss") {
      return yield* loadCachedDeals(deps, cacheKey, cacheResult.success, {
        locationId,
        page,
        signal,
      });
    }

    const liveData = yield* fetchLiveDeals(deps, {
      locationId,
      prioritize: (deals) => readingOrder(deals, page),
      signal,
    });

    if (liveData.meta?.degraded === true) {
      return {
        data: addWarning(liveData, weeklyDealWarning("live_refresh_partial")),
        cacheState: "miss",
      };
    }

    if (Result.isFailure(cacheResult)) {
      return {
        data: withCacheFailure(liveData, "cache_read_failed", cacheResult.failure),
        cacheState: "miss",
      };
    }

    const cacheWriteResult = yield* Effect.result(deps.weeklyDealsCache.write(cacheKey, liveData));

    return {
      data: Result.isFailure(cacheWriteResult)
        ? withCacheFailure(liveData, "cache_write_failed", cacheWriteResult.failure)
        : liveData,
      cacheState: "miss",
    };
  });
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
    Effect.map((result) => {
      if (result.kind === "miss") {
        return null;
      }

      const { data } = result.entry;

      return { ...data, deals: data.deals.filter(currentDealFilter(data)) };
    }),
    Effect.orElseSucceed(() => null),
  );
}

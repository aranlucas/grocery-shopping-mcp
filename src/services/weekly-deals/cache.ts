import { Effect, Result } from "effect";

import type { AppError } from "../../errors.js";
import type { KvLike } from "../../utils/kv.js";
import { safeJsonParseWithSchema } from "../../utils/json.js";
import type { QfcDealsApiResponse, WeeklyDealWarning, WeeklyDealsCacheEntry } from "./schema.js";

import { storageError } from "../../errors.js";
import { weeklyDealCacheEntrySchema } from "./schema.js";

export type WeeklyDealsCacheParams = { locationId?: string };

/** Version 1 may hold prices of unrelated products; version 2 holds only the ad's first pages. */
export const WEEKLY_DEALS_CACHE_VERSION = 3;

/** After this, an ad that is still running is served while it refreshes. */
export const AD_FRESH_MS = 6 * 60 * 60 * 1000;

/** Search-derived deals stand in for an unreadable ad, so they are kept briefly. */
export const SEARCH_DEALS_TTL_MS = 60 * 60 * 1000;

/** Minimum gap between background ad reads, so a failing source is not hit on every call. */
const REFRESH_CLAIM_SECONDS = 10 * 60;

export type CacheReadResult =
  | { kind: "miss" }
  | { kind: "fresh"; entry: WeeklyDealsCacheEntry }
  | { kind: "stale"; entry: WeeklyDealsCacheEntry };

/**
 * Weekly-deals cache contract used by services and tools.
 *
 * The Worker binding is optional in some deployments. That infrastructure
 * detail is handled once by `createWeeklyDealsCache`; consumers always get a
 * cache object whose missing-binding behavior is a normal cache miss.
 */
export interface WeeklyDealsCache {
  read(key: string): Effect.Effect<CacheReadResult, AppError>;
  /** `previous` keeps an entry's age when only more of its prices were read. */
  write(
    key: string,
    data: QfcDealsApiResponse,
    previous?: WeeklyDealsCacheEntry,
  ): Effect.Effect<void, AppError>;
  /**
   * True when this caller should read the ad in the background. Advisory: KV is eventually
   * consistent, so two callers may both be told to refresh.
   */
  claimRefresh(key: string): Effect.Effect<boolean, AppError>;
}

export function buildWeeklyDealsCacheKey(params: WeeklyDealsCacheParams): string {
  const locationId = params.locationId?.length ? params.locationId : "default";

  return ["qfc", "weekly-deals", `v${WEEKLY_DEALS_CACHE_VERSION}`, `loc:${locationId}`].join("|");
}

export function parseWeeklyDealsCacheEntry(raw: string | null): WeeklyDealsCacheEntry | null {
  if (!raw) {
    return null;
  }

  return Result.getOrElse(safeJsonParseWithSchema(raw, weeklyDealCacheEntrySchema), () => null);
}

export function readWeeklyDealsCache(
  kv: KvLike,
  key: string,
): Effect.Effect<CacheReadResult, AppError> {
  return Effect.tryPromise({
    try: () => kv.get(key),
    catch: (error) =>
      storageError(
        `Failed to read cache: ${error instanceof Error ? error.message : String(error)}`,
        error,
      ),
  }).pipe(
    Effect.map((raw) => {
      const entry = parseWeeklyDealsCacheEntry(raw);

      if (!entry) {
        return { kind: "miss" as const };
      }

      const now = Date.now();

      if (now <= entry.freshUntil) {
        return { kind: "fresh" as const, entry };
      }

      if (now <= entry.staleUntil) {
        return { kind: "stale" as const, entry };
      }

      return { kind: "miss" as const };
    }),
  );
}

export function writeWeeklyDealsCache(
  kv: KvLike,
  key: string,
  data: QfcDealsApiResponse,
  previous?: WeeklyDealsCacheEntry,
): Effect.Effect<void, AppError> {
  const now = Date.now();
  const adEnd = data.sourceMode === "print_fallback" ? data.printCircular?.eventEndDate : undefined;

  // An entry never outlives its ad: ended prices are not deals.
  const staleUntil =
    previous?.staleUntil ?? (adEnd ? Date.parse(adEnd) : now + SEARCH_DEALS_TTL_MS);

  const freshUntil = previous?.freshUntil ?? Math.min(now + AD_FRESH_MS, staleUntil);

  const entry: WeeklyDealsCacheEntry = {
    version: WEEKLY_DEALS_CACHE_VERSION,
    createdAt: previous?.createdAt ?? now,
    freshUntil,
    staleUntil,
    data,
  };

  const expiration = Math.max(Math.ceil(staleUntil / 1000), Math.ceil(now / 1000) + 60);

  return Effect.tryPromise({
    try: () => kv.put(key, JSON.stringify(entry), { expiration }),
    catch: (error) =>
      storageError(
        `Cache write failed: ${error instanceof Error ? error.message : String(error)}`,
        error,
      ),
  });
}

/** A separate key: KV allows one write per second per key, and a refresh can finish sooner. */
function claimWeeklyDealsRefresh(kv: KvLike, key: string): Effect.Effect<boolean, AppError> {
  const claimKey = `${key}|refreshing`;

  return Effect.tryPromise({
    try: async () => {
      if (await kv.get(claimKey)) {
        return false;
      }

      await kv.put(claimKey, "1", { expirationTtl: REFRESH_CLAIM_SECONDS });

      return true;
    },
    catch: (error) => storageError("Failed to claim the weekly deals refresh.", error),
  });
}

export function createWeeklyDealsCache(kv: KvLike | null): WeeklyDealsCache {
  if (!kv) {
    return {
      read: () => Effect.succeed({ kind: "miss" as const }),
      write: () => Effect.void,
      claimRefresh: () => Effect.succeed(true),
    };
  }

  return {
    read: (key) => readWeeklyDealsCache(kv, key),
    write: (key, data, previous) => writeWeeklyDealsCache(kv, key, data, previous),
    claimRefresh: (key) => claimWeeklyDealsRefresh(kv, key),
  };
}

export function addWeeklyDealsWarning(
  result: QfcDealsApiResponse,
  warning: WeeklyDealWarning,
): QfcDealsApiResponse {
  return {
    ...result,
    warnings: [...result.warnings, warning],
  };
}

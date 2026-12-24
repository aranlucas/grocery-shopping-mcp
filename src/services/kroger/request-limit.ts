import { Effect } from "effect";

import { type AppError, apiError } from "../../errors.js";

/**
 * Kroger counts requests per app and day, so one shopper could use them all.
 * Each shopper gets about a tenth: Kroger documents 1,600 a day for each Locations
 * endpoint; 10,000 for Products and 5,000 for Cart are reported by other users of the API.
 */
export const DAILY_REQUEST_LIMITS = { products: 1000, locations: 160, cart: 500 } as const;

export type KrogerApi = keyof typeof DAILY_REQUEST_LIMITS;

type RequestLimits = Record<KrogerApi, number>;

/** Counts one shopper's requests. */
export interface KrogerRequestCounter {
  /** Counts one request and returns true, or returns false once `limit` is used up today. */
  countKrogerRequest(api: KrogerApi, limit: number): Promise<boolean>;
}

/** Succeeds when the shopper may send one more request to this API. */
export type KrogerRequestLimiter = (api: KrogerApi) => Effect.Effect<void, AppError>;

/**
 * Protects a shared quota, so a counter that fails must not stop shopping. A slow one is
 * waited for, within the request's deadline: a burst slows its own count.
 */
export function createKrogerRequestLimiter(
  counter: KrogerRequestCounter,
  limits: RequestLimits = DAILY_REQUEST_LIMITS,
): KrogerRequestLimiter {
  return (api) =>
    Effect.tryPromise(() => counter.countKrogerRequest(api, limits[api])).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          console.warn("Kroger request was not counted:", error);

          return true;
        }),
      ),
      Effect.flatMap((allowed) =>
        allowed
          ? Effect.void
          : Effect.fail(
              apiError(
                `Daily limit of ${limits[api]} Kroger ${api} API requests per shopper reached. Nothing was sent to Kroger. Try again after 00:00 UTC; saved lists, pantry and meal plans still work.`,
                undefined,
                429,
              ),
            ),
      ),
    );
}

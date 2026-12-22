import { Effect } from "effect";
import type { KrogerClients, WaitUntil } from "../kroger/client.js";

import type { ProductSearchFn } from "../qfc-weekly-deals.js";
import type { PreferredLocationStore } from "../../utils/shopping-store.js";
import type { WeeklyDealsLoader, WeeklyDealsServiceDependencies } from "./service.js";
import type { WeeklyDealsCache } from "./cache.js";

import { getQfcWeeklyDeals, readOfferPrices } from "../qfc-weekly-deals.js";
import { loadWeeklyDeals } from "./service.js";
import { abortWith } from "../../utils/fetch.js";
import { resolveLocation } from "../../utils/resolve-location.js";

export type WeeklyDealsLoaderDependencies = {
  preferredLocation: PreferredLocationStore;
  productClient: KrogerClients["productClient"];
  weeklyDealsCache: WeeklyDealsCache;
  fetchDeals?: typeof getQfcWeeklyDeals;
  readPrices?: typeof readOfferPrices;
  waitUntil?: WaitUntil;
};

export function createWeeklyDealsLoader(
  dependencies: WeeklyDealsLoaderDependencies,
): WeeklyDealsLoader {
  const serviceDependencies: WeeklyDealsServiceDependencies = {
    resolveLocationId: (storeId) =>
      resolveLocation(dependencies.preferredLocation, storeId).pipe(
        Effect.map(({ locationId }) => locationId),
      ),
    weeklyDealsCache: dependencies.weeklyDealsCache,
    waitUntil: dependencies.waitUntil,
    fetchLive: async ({ locationId, prioritize, known, adOnly, signal }) => {
      const options: Parameters<typeof getQfcWeeklyDeals>[0] = {
        locationId,
        prioritize,
        known,
      };

      if (!adOnly) {
        options.searchProducts = createProductSearch(dependencies.productClient, signal);
      }

      if (signal) {
        options.signal = signal;
      }

      return (dependencies.fetchDeals ?? getQfcWeeklyDeals)(options);
    },
    readPrices: dependencies.readPrices ?? readOfferPrices,
  };

  return (params) => loadWeeklyDeals(serviceDependencies, params);
}

/** The Promise-based QFC loader's product search: one Kroger call run at its own edge. */
function createProductSearch(
  productClient: KrogerClients["productClient"],
  signal?: AbortSignal,
): ProductSearchFn {
  return (term, locationId, limit) =>
    Effect.runPromise(
      productClient
        .GET(
          "/v1/products",
          {
            params: {
              query: {
                "filter.term": term,
                "filter.locationId": locationId,
                "filter.limit": limit,
              },
            },
          },
          `search weekly deals for "${term}"`,
        )
        .pipe(
          Effect.map((value) => value.data ?? []),
          abortWith(signal),
        ),
    );
}

import { Effect } from "effect";
import { memoryKv } from "@test/memory-kv.js";
import { fromPromises } from "@test/promise-ports.js";
import { describe, expect, it } from "vitest";

import type { QfcDealsApiResponse } from "@/services/qfc-weekly-deals.js";
import type { WeeklyDealsCache } from "@/services/weekly-deals/cache.js";
import { createWeeklyDealsCache, buildWeeklyDealsCacheKey } from "@/services/weekly-deals/cache.js";
import type { WeeklyDealsCacheEntry } from "@/services/weekly-deals/schema.js";
import type { PantryItem } from "@/domain/shopping.js";
import type { PantryStore } from "@/utils/shopping-store.js";

import {
  dealFlagLabel,
  getDealsForFlags,
  getPantryForFlags,
  itemFlagLabels,
  pantryFlagLabel,
} from "@/tools/item-flags.js";

function makePantryItem(overrides: Partial<PantryItem> = {}): PantryItem {
  return {
    productName: "Whole Milk",
    quantity: 1,
    addedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeDealsResponse(overrides: Partial<QfcDealsApiResponse> = {}): QfcDealsApiResponse {
  return {
    sourceMode: "print_fallback",
    locationId: "70500847",
    divisionCode: "705",
    warnings: [],
    deals: [],
    ...overrides,
  };
}

function makeCacheEntry(overrides: Partial<WeeklyDealsCacheEntry> = {}): WeeklyDealsCacheEntry {
  const now = Date.now();

  return {
    version: 2,
    createdAt: now,
    freshUntil: now + 60_000,
    staleUntil: now + 120_000,
    data: makeDealsResponse(),
    ...overrides,
  };
}

function makeCacheContext(store: Map<string, string> | null): WeeklyDealsCache {
  const kv = store ? memoryKv(store) : null;

  return createWeeklyDealsCache(kv);
}

// ---------------------------------------------------------------------------
// pantryFlagLabel
// ---------------------------------------------------------------------------

describe("pantryFlagLabel", () => {
  it("matches when the pantry item name contains the requested name", () => {
    const pantry = [makePantryItem({ productName: "Whole Milk" })];
    expect(pantryFlagLabel("milk", pantry)).toBe("in pantry");
  });

  it("matches when the requested name contains the pantry item name", () => {
    const pantry = [makePantryItem({ productName: "milk" })];
    expect(pantryFlagLabel("organic whole milk", pantry)).toBe("in pantry");
  });

  it("is case-insensitive", () => {
    const pantry = [makePantryItem({ productName: "EGGS" })];
    expect(pantryFlagLabel("eggs", pantry)).toBe("in pantry");
  });

  it("returns undefined when nothing matches", () => {
    const pantry = [makePantryItem({ productName: "Bread" })];
    expect(pantryFlagLabel("milk", pantry)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// dealFlagLabel
// ---------------------------------------------------------------------------

describe("dealFlagLabel", () => {
  it("names the ad item with its price, so a loose match is not read as this product's price", () => {
    const deals = [
      {
        id: "d1",
        title: "Kroger Whole Milk, Gallon",
        price: "$2.99",
        source: "print" as const,
      },
    ];

    expect(dealFlagLabel("whole milk", deals)).toBe("related ad: Kroger Whole Milk, Gallon, $2.99");
  });

  it("names only the ad item when the deal has no price", () => {
    const deals = [
      {
        id: "d1",
        title: "Kroger Whole Milk, Gallon",
        source: "print" as const,
      },
    ];

    expect(dealFlagLabel("whole milk", deals)).toBe("related ad: Kroger Whole Milk, Gallon");
  });

  it("returns undefined when no deal matches", () => {
    const deals = [{ id: "d1", title: "Frozen Pizza", source: "print" as const }];

    expect(dealFlagLabel("whole milk", deals)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// itemFlagLabels
// ---------------------------------------------------------------------------

describe("itemFlagLabels", () => {
  it("returns only the pantry and deal labels that apply", () => {
    const pantry = [makePantryItem({ productName: "Whole Milk" })];

    const deals = [
      {
        id: "d1",
        title: "Kroger Whole Milk, Gallon",
        price: "$2.99",
        source: "print" as const,
      },
    ];

    expect(itemFlagLabels("whole milk", pantry, deals)).toEqual([
      "in pantry",
      "related ad: Kroger Whole Milk, Gallon, $2.99",
    ]);
    expect(itemFlagLabels("bread", pantry, deals)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// getPantryForFlags
// ---------------------------------------------------------------------------

describe("getPantryForFlags", () => {
  it("returns the pantry list on success", async () => {
    const pantry = [makePantryItem()];
    const pantryStore = { getAll: async () => pantry };

    expect(
      await Effect.runPromise(
        getPantryForFlags(fromPromises<Pick<PantryStore, "getAll">>(pantryStore)),
      ),
    ).toEqual(pantry);
  });

  it("returns an empty list when storage throws", async () => {
    const pantryStore = {
      getAll: async () => {
        throw new Error("KV unavailable");
      },
    };

    expect(
      await Effect.runPromise(
        getPantryForFlags(fromPromises<Pick<PantryStore, "getAll">>(pantryStore)),
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// getDealsForFlags
// ---------------------------------------------------------------------------

describe("getDealsForFlags", () => {
  it("returns deals from a fresh cache entry", async () => {
    const deals = [
      {
        id: "d1",
        title: "Bananas",
        price: "$0.59/lb",
        source: "print" as const,
      },
    ];

    const store = new Map<string, string>();

    const cacheKey = buildWeeklyDealsCacheKey({
      locationId: "70500847",
      limit: 40,
      pageLimit: 3,
    });

    store.set(cacheKey, JSON.stringify(makeCacheEntry({ data: makeDealsResponse({ deals }) })));

    const cache = makeCacheContext(store);

    expect(await Effect.runPromise(getDealsForFlags(cache, "70500847"))).toEqual(deals);
  });

  it("returns deals from a stale entry whose ad is still running", async () => {
    const deals = [
      {
        id: "d1",
        title: "Bananas",
        price: "$0.59/lb",
        source: "print" as const,
      },
    ];

    const now = Date.now();
    const store = new Map<string, string>();

    const cacheKey = buildWeeklyDealsCacheKey({
      locationId: "70500847",
      limit: 40,
      pageLimit: 3,
    });

    store.set(
      cacheKey,
      JSON.stringify(
        makeCacheEntry({
          freshUntil: now - 60_000,
          staleUntil: now + 60_000,
          data: makeDealsResponse({ deals }),
        }),
      ),
    );

    const cache = makeCacheContext(store);

    expect(await Effect.runPromise(getDealsForFlags(cache, "70500847"))).toEqual(deals);
  });

  it("returns an empty list on a cold cache (no KV entry)", async () => {
    const cache = makeCacheContext(new Map());
    expect(await Effect.runPromise(getDealsForFlags(cache, "70500847"))).toEqual([]);
  });

  it("returns an empty list once the cached ad has ended", async () => {
    const now = Date.now();
    const store = new Map<string, string>();

    const cacheKey = buildWeeklyDealsCacheKey({
      locationId: "70500847",
      limit: 40,
      pageLimit: 3,
    });

    store.set(
      cacheKey,
      JSON.stringify(makeCacheEntry({ freshUntil: now - 120_000, staleUntil: now - 60_000 })),
    );

    const cache = makeCacheContext(store);

    expect(await Effect.runPromise(getDealsForFlags(cache, "70500847"))).toEqual([]);
  });

  it("returns an empty list, not a throw, for a corrupted cache entry", async () => {
    const store = new Map<string, string>();

    const cacheKey = buildWeeklyDealsCacheKey({
      locationId: "70500847",
      limit: 40,
      pageLimit: 3,
    });

    store.set(cacheKey, "{not-valid-json");

    const cache = makeCacheContext(store);

    await expect(Effect.runPromise(getDealsForFlags(cache, "70500847"))).resolves.toEqual([]);
  });

  it("returns an empty list when there is no USER_DATA_KV binding", async () => {
    const cache = makeCacheContext(null);
    expect(await Effect.runPromise(getDealsForFlags(cache, "70500847"))).toEqual([]);
  });
});

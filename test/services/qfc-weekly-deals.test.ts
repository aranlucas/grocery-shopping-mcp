import type { JsonInput } from "@test/json-input.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { components as ProductComponents } from "@/services/kroger/product.js";
import type { ProductSearchFn } from "@/services/qfc-weekly-deals.js";

import { authError } from "@/errors.js";
import { getQfcWeeklyDeals } from "@/services/qfc-weekly-deals.js";
import { readingOrder, selectDeals } from "@/services/weekly-deals/paging.js";

type ProductOptions = {
  productId?: string;
  description?: string;
  regular?: number;
  promo?: number;
  categories?: string[];
  size?: string;
};

type KrogerProduct = ProductComponents["schemas"]["products.productModel"];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockOkResponse(data: JsonInput): Response {
  return new Response(JSON.stringify(data), { status: 200 });
}

function mockErrorResponse(status: number, data: JsonInput = {}): Response {
  return new Response(JSON.stringify(data), { status });
}

/** Extract a URL string from any fetch input type. */
function urlOf(input: string | Request | URL): string {
  return input instanceof Request ? input.url : String(input);
}

/** Build a minimal Kroger product with optional pricing. */
function makeProduct(opts: ProductOptions): KrogerProduct {
  return {
    productId: opts.productId ?? "0001111041700",
    description: opts.description ?? "Test Product",
    brand: "Kroger",
    categories: opts.categories ?? ["Produce"],
    items: [
      {
        itemId: opts.productId ?? "0001111041700",
        size: opts.size ?? "1 lb",
        price: {
          regular: opts.regular,
          promo: opts.promo,
        },
      },
    ],
    images: [
      {
        default: true,
        perspective: "front",
        sizes: [{ size: "medium", url: "https://example.com/img/product.jpg" }],
      },
    ],
  };
}

/** Build a DACS mapConfig JSON string. */
type MapContent = {
  id: number;
  headline: string;
  bodyCopy: string | null;
  imageURL: string | null;
  offerVersionProductGroupId?: number;
};

function makeMapConfig(
  id: number,
  headline: string,
  bodyCopy?: string | null,
  imageURL?: string | null,
  offerVersionProductGroupId?: number,
) {
  const content: MapContent = {
    id,
    headline,
    bodyCopy: bodyCopy ?? null,
    imageURL: imageURL ?? null,
  };

  if (offerVersionProductGroupId !== undefined) {
    content.offerVersionProductGroupId = offerVersionProductGroupId;
  }

  return JSON.stringify({ content });
}

const now = Date.now();

const MOCK_PRINT_CIRCULAR = {
  id: "circ-print-1",
  eventId: "evt-print-1",
  eventName: "QFC Weekly Ad",
  eventStartDate: new Date(now - 3 * 86_400_000).toISOString(),
  eventEndDate: new Date(now + 4 * 86_400_000).toISOString(),
  divisionCode: "705",
  divisionName: "QFC",
  week: "2026-02-19",
  previewCircular: false,
  timezone: "America/Los_Angeles",
  circularType: "print",
  tags: ["CLASSIC_VIEW"],
  description: "Weekly print ad",
  locationId: "70500847",
};

const MOCK_CIRCULARS_RESPONSE = { data: [MOCK_PRINT_CIRCULAR] };

const MOCK_LISTING_RESPONSE = {
  pages: [{ eventPageId: "page-1", page: "1" }],
  adId: "ad-1",
  adTitle: "QFC Weekly Ad",
};

const MOCK_PAGE_RESPONSE = {
  eventPageId: "page-1",
  contents: [
    {
      contentType: "Offer",
      mapConfig: makeMapConfig(101, "Fresh Strawberries", "1 lb"),
    },
    {
      contentType: "Offer",
      mapConfig: makeMapConfig(102, "Boneless Chicken Breast", "per lb"),
    },
    // Non-offer content should be ignored
    { contentType: "Banner", mapConfig: makeMapConfig(103, "Store Header") },
  ],
};

// ---------------------------------------------------------------------------
// Test setup
// ---------------------------------------------------------------------------

let fetchMock: ReturnType<typeof vi.spyOn<typeof globalThis, "fetch">>;

beforeEach(() => {
  fetchMock = vi.spyOn(global, "fetch");
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Configure fetchMock for the happy print-ad path. */
function setupPrintAdFetch(circularsResponse: JsonInput = MOCK_CIRCULARS_RESPONSE) {
  fetchMock.mockImplementation((input: string | Request | URL) => {
    const url = urlOf(input);

    if (url.includes("digitalads/v1/circulars")) {
      return Promise.resolve(mockOkResponse(circularsResponse));
    }

    if (url.includes(`/api/dacs/evt-print-1?`)) {
      return Promise.resolve(mockOkResponse(MOCK_LISTING_RESPONSE));
    }

    if (url.includes(`/api/dacs/evt-print-1/pages/page-1`)) {
      return Promise.resolve(mockOkResponse(MOCK_PAGE_RESPONSE));
    }

    return Promise.reject(new Error(`Unmocked URL: ${url}`));
  });
}

function setupFailedPrintAdFetchForSearchFallback() {
  fetchMock.mockImplementation((input: string | Request | URL) => {
    const url = urlOf(input);

    if (url.includes("digitalads/v1/circulars")) {
      return Promise.resolve(mockOkResponse(MOCK_CIRCULARS_RESPONSE));
    }

    if (url.includes("przone.net")) {
      return Promise.resolve(mockErrorResponse(503, { error: "Service Unavailable" }));
    }

    return Promise.reject(new Error(`Unmocked URL: ${url}`));
  });
}

type OfferDetailsFetch = (offerId: number) => Promise<Response>;

/**
 * Offers "Deal 1".."Deal N" on one print-ad page; with `fetchOfferDetails`, each has DACS
 * details, except the first `withoutDetails`.
 */
function setupPrintAdWithOffers(
  count: number,
  fetchOfferDetails?: OfferDetailsFetch,
  withoutDetails = 0,
) {
  const contents = Array.from({ length: count }, (_, index) => ({
    contentType: "Offer",
    mapConfig: makeMapConfig(
      index + 1,
      `Deal ${index + 1}`,
      null,
      null,
      fetchOfferDetails && index >= withoutDetails ? index + 1 : undefined,
    ),
  }));

  fetchMock.mockImplementation((input: string | Request | URL) => {
    const url = urlOf(input);

    if (url.includes("digitalads/v1/circulars")) {
      return Promise.resolve(mockOkResponse(MOCK_CIRCULARS_RESPONSE));
    }

    if (url.includes("/api/dacs/evt-print-1?")) {
      return Promise.resolve(mockOkResponse(MOCK_LISTING_RESPONSE));
    }

    if (url.includes("/api/dacs/evt-print-1/pages/page-1")) {
      return Promise.resolve(mockOkResponse({ contents }));
    }

    const offerId = new URL(url).pathname.split("/offers/")[1];

    if (offerId && fetchOfferDetails) {
      return fetchOfferDetails(Number(offerId));
    }

    return Promise.reject(new Error(`Unmocked URL: ${url}`));
  });
}

/** Tracks how many calls run at once; each call takes a few milliseconds. */
function concurrencyProbe() {
  let running = 0;
  let peak = 0;

  return {
    peak: () => peak,
    run: async <T>(respond: () => T): Promise<T> => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => {
        setTimeout(resolve, 2);
      });
      running -= 1;

      return respond();
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getQfcWeeklyDeals", () => {
  describe("print-ad primary path", () => {
    it("returns sourceMode print_fallback and two normalized deals", async () => {
      setupPrintAdFetch();

      const result = await getQfcWeeklyDeals({ locationId: "70500847" });

      expect(result.sourceMode).toBe("print_fallback");
      expect(result.locationId).toBe("70500847");
      expect(result.divisionCode).toBe("705");
      expect(result.deals).toHaveLength(2);
    });

    it("retrieves print deals and date context when circulars omit locationId", async () => {
      const { locationId, ...circular } = MOCK_PRINT_CIRCULAR;
      setupPrintAdFetch({ data: [circular] });

      const result = await getQfcWeeklyDeals({ locationId });

      expect(result.sourceMode).toBe("print_fallback");
      expect(result.locationId).toBe(locationId);
      expect(result.printCircular?.eventId).toBe(circular.eventId);
      expect(result.warnings).toEqual([]);
      expect(result.deals).toHaveLength(2);

      for (const deal of result.deals) {
        expect(deal.validFrom).toBe(circular.eventStartDate);
        expect(deal.validTill).toBe(circular.eventEndDate);
      }
    });

    it("normalizes deal titles and source from print-ad offers", async () => {
      setupPrintAdFetch();

      const result = await getQfcWeeklyDeals({ locationId: "70500847" });

      const [strawberry, chicken] = result.deals;
      expect(strawberry.title).toBe("Fresh Strawberries");
      expect(strawberry.source).toBe("print");
      expect(strawberry.price).toBe("See print ad");
      expect(strawberry.details).toBe("1 lb");

      expect(chicken.title).toBe("Boneless Chicken Breast");
      expect(chicken.source).toBe("print");
      expect(chicken.price).toBe("See print ad");
    });

    it("enriches print offers with structured DACS promotion details", async () => {
      fetchMock.mockImplementation((input: string | Request | URL) => {
        const url = urlOf(input);

        if (url.includes("digitalads/v1/circulars")) {
          return Promise.resolve(mockOkResponse(MOCK_CIRCULARS_RESPONSE));
        }

        if (url.includes("/api/dacs/evt-print-1?")) {
          return Promise.resolve(mockOkResponse(MOCK_LISTING_RESPONSE));
        }

        if (url.includes("/api/dacs/evt-print-1/pages/page-1")) {
          return Promise.resolve(
            mockOkResponse({
              contents: [
                {
                  contentType: "Offer",
                  mapConfig: makeMapConfig(
                    101,
                    "Fresh Strawberries",
                    "1 lb",
                    "https://example.com/page.jpg",
                    9001,
                  ),
                },
              ],
            }),
          );
        }

        if (url.includes("/api/dacs/evt-print-1/offers/9001")) {
          return Promise.resolve(
            mockOkResponse({
              headline: "Fresh Strawberries",
              bodyCopy: "1 lb",
              pricingText: "$2.99 LB With Card",
              startDate: "2026-02-19",
              endDate: "2026-02-25",
              disclaimer: "While supplies last",
              imageURL: "https://example.com/offer.jpg",
              isShoppable: true,
            }),
          );
        }

        return Promise.reject(new Error(`Unmocked URL: ${url}`));
      });

      const result = await getQfcWeeklyDeals({ locationId: "70500847" });
      const strawberry = result.deals[0];

      expect(strawberry.price).toBe("$2.99 LB With Card");
      expect(strawberry.details).toBe("1 lb • While supplies last");
      expect(strawberry.validFrom).toBe("2026-02-19");
      expect(strawberry.validTill).toBe("2026-02-25");
      expect(strawberry.imageUrl).toBe("https://example.com/offer.jpg");
      expect(strawberry.rawType).toBe("shoppable");
    });

    it("keeps the page-level deal when DACS offer enrichment fails", async () => {
      fetchMock.mockImplementation((input: string | Request | URL) => {
        const url = urlOf(input);

        if (url.includes("digitalads/v1/circulars")) {
          return Promise.resolve(mockOkResponse(MOCK_CIRCULARS_RESPONSE));
        }

        if (url.includes("/api/dacs/evt-print-1?")) {
          return Promise.resolve(mockOkResponse(MOCK_LISTING_RESPONSE));
        }

        if (url.includes("/api/dacs/evt-print-1/pages/page-1")) {
          return Promise.resolve(
            mockOkResponse({
              contents: [
                {
                  contentType: "Offer",
                  mapConfig: makeMapConfig(101, "Fresh Strawberries", "1 lb", null, 9002),
                },
              ],
            }),
          );
        }

        if (url.includes("/api/dacs/evt-print-1/offers/9002")) {
          return Promise.resolve(mockErrorResponse(503, { error: "Unavailable" }));
        }

        return Promise.reject(new Error(`Unmocked URL: ${url}`));
      });

      const result = await getQfcWeeklyDeals({ locationId: "70500847" });
      const strawberry = result.deals[0];

      expect(strawberry.price).toBe("See print ad");
      expect(strawberry.details).toBe("1 lb");
      expect(strawberry.source).toBe("print");
    });

    it("deduplicates offers with the same id across pages", async () => {
      // Return the same offer on both pages
      fetchMock.mockImplementation((input: string | Request | URL) => {
        const url = urlOf(input);

        if (url.includes("digitalads/v1/circulars")) {
          return Promise.resolve(mockOkResponse(MOCK_CIRCULARS_RESPONSE));
        }

        if (url.includes("/api/dacs/evt-print-1?")) {
          return Promise.resolve(
            mockOkResponse({
              pages: [
                { eventPageId: "page-1", page: "1" },
                { eventPageId: "page-2", page: "2" },
              ],
            }),
          );
        }

        // Both pages return the same offer id
        if (url.includes("/api/dacs/evt-print-1/pages/")) {
          return Promise.resolve(
            mockOkResponse({
              contents: [
                {
                  contentType: "Offer",
                  mapConfig: makeMapConfig(101, "Fresh Strawberries", "1 lb"),
                },
              ],
            }),
          );
        }

        return Promise.reject(new Error(`Unmocked URL: ${url}`));
      });

      const result = await getQfcWeeklyDeals({ locationId: "70500847" });

      expect(result.deals.filter((d) => d.id === "101")).toHaveLength(1);
    });

    it("uses default location when none provided", async () => {
      setupPrintAdFetch();

      const result = await getQfcWeeklyDeals();

      expect(result.locationId).toBe("70500847");
      expect((await getQfcWeeklyDeals({ locationId: "" })).locationId).toBe("70500847");
    });
  });

  it("keeps the ad's own price when product search offers a similar product", async () => {
    // The live ad priced berries at 2/$4.00 while a loose title search returned $7.99.
    setupPrintAdWithOffers(1, async () => mockOkResponse({ pricingText: "2/$4.00 with card" }));

    const searchProducts = vi
      .fn<ProductSearchFn>()
      .mockResolvedValue([makeProduct({ description: "Deal 1", regular: 7.99 })]);

    const result = await getQfcWeeklyDeals({ locationId: "70500847", searchProducts });

    expect(result.deals[0]).toMatchObject({ price: "2/$4.00 with card" });
    expect(result.deals[0].savings).toBeUndefined();
    expect(searchProducts).not.toHaveBeenCalled();
  });

  it.each([
    ["lists no pages", {}, { contents: [] }],
    [
      "has only unreadable offers",
      MOCK_LISTING_RESPONSE,
      { contents: [{ contentType: "Offer", mapConfig: "{" }] },
    ],
  ])("fails instead of returning an empty ad when it %s", async (_, listing, page) => {
    fetchMock.mockImplementation(async (input: string | Request | URL) => {
      const url = urlOf(input);

      if (url.includes("digitalads/v1/circulars")) {
        return mockOkResponse(MOCK_CIRCULARS_RESPONSE);
      }

      return mockOkResponse(url.includes("/pages/") ? page : listing);
    });

    await expect(getQfcWeeklyDeals({ locationId: "70500847" })).rejects.toThrow(
      /Failed to fetch deals/,
    );
  });

  it.each([
    ["holds only unreadable offers", { eventPageId: "page-2", page: "2" }],
    ["has no ID", { page: "2" }],
  ])("marks the ad degraded when one of its pages %s", async (_, secondPage) => {
    fetchMock.mockImplementation(async (input: string | Request | URL) => {
      const url = urlOf(input);

      if (url.includes("digitalads/v1/circulars")) {
        return mockOkResponse(MOCK_CIRCULARS_RESPONSE);
      }

      if (url.includes("/pages/page-1")) {
        return mockOkResponse(MOCK_PAGE_RESPONSE);
      }

      if (url.includes("/pages/page-2")) {
        return mockOkResponse({ contents: [{ contentType: "Offer", mapConfig: "{" }] });
      }

      return mockOkResponse({ pages: [...MOCK_LISTING_RESPONSE.pages, secondPage] });
    });

    const result = await getQfcWeeklyDeals({ locationId: "70500847" });

    expect(result.deals).toHaveLength(2);
    expect(result.meta?.degraded).toBe(true);
  });

  it("does not present an ad that has not started", async () => {
    setupPrintAdFetch({
      data: [{ ...MOCK_PRINT_CIRCULAR, eventStartDate: new Date(now + 86_400_000).toISOString() }],
    });

    await expect(getQfcWeeklyDeals({ locationId: "70500847" })).rejects.toThrow(
      /Failed to fetch deals/,
    );
  });

  describe("reading offer prices", () => {
    it("lists every offer but stops at the request limit of one invocation", async () => {
      setupPrintAdWithOffers(60, async () => mockOkResponse({ pricingText: "$1.00" }));

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        prioritize: (deals) => deals.toReversed(),
      });

      expect(result.deals).toHaveLength(60);
      // Workers Free allows 50 external requests; a few stay free for the signing keys.
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(45);
      expect(result.deals.at(-1)?.price).toBe("$1.00");
      expect(result.deals[0].price).toBeUndefined();
    });

    it("keeps prices read earlier from the same ad and reads the missing ones", async () => {
      setupPrintAdWithOffers(60, async () => mockOkResponse({ pricingText: "$1.00" }));
      const known = await getQfcWeeklyDeals({ locationId: "70500847" });

      const refreshed = await getQfcWeeklyDeals({
        locationId: "70500847",
        known,
        prioritize: (deals) => deals.filter((deal) => deal.readAt === undefined),
      });

      expect(refreshed.deals.every((deal) => deal.price === "$1.00")).toBe(true);
    });

    it("reads the requested page when an earlier offer has no price to read", async () => {
      setupPrintAdWithOffers(60, async () => mockOkResponse({ pricingText: "$1.00" }), 1);
      const page = { offset: 1, limit: 5 };

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        prioritize: (deals) => readingOrder(deals, page),
      });

      expect(selectDeals(result, page).deals).toHaveLength(5);
    });

    it("says so when an ad has more pages than are read", async () => {
      setupPrintAdFetch();
      const respond = fetchMock.getMockImplementation();

      fetchMock.mockImplementation(async (input, init) => {
        const url = urlOf(input);

        if (url.includes("/api/dacs/evt-print-1?")) {
          return mockOkResponse({
            pages: Array.from({ length: 25 }, () => ({ eventPageId: "page-1" })),
          });
        }

        return respond?.(input, init) ?? Response.error();
      });

      const result = await getQfcWeeklyDeals({ locationId: "70500847" });

      expect(result.warnings).toContainEqual({
        code: "print_ad_partial",
        details: { failedPages: 1, totalPages: 25 },
      });
    });

    it("does not carry prices over to another ad", async () => {
      setupPrintAdWithOffers(60, async () => mockOkResponse({ pricingText: "$1.00" }));
      const known = await getQfcWeeklyDeals({ locationId: "70500847" });

      const next = await getQfcWeeklyDeals({
        locationId: "70500847",
        known: { ...known, printCircular: { ...MOCK_PRINT_CIRCULAR, eventId: "evt-last-week" } },
        prioritize: () => [],
      });

      expect(next.deals.every((deal) => deal.price === undefined)).toBe(true);
    });

    it("keeps at most ten offer-detail requests in flight", async () => {
      const probe = concurrencyProbe();

      setupPrintAdWithOffers(30, (offerId) =>
        probe.run(() => mockOkResponse({ pricingText: `$${offerId}.00` })),
      );

      const result = await getQfcWeeklyDeals({ locationId: "70500847" });

      expect(result.deals.map((deal) => deal.price)).toEqual(
        Array.from({ length: 30 }, (_, index) => `$${index + 1}.00`),
      );
      expect(probe.peak()).toBeLessThanOrEqual(10);
      expect(probe.peak()).toBeGreaterThan(1);
    });

    // A degraded refresh is never cached, so it cannot stand in for the ad all week.
    it.each([
      [2, false],
      [3, true],
    ])(
      "with %i of 10 offer-detail requests failed, marks the refresh degraded: %s",
      async (failures, degraded) => {
        setupPrintAdWithOffers(10, async (offerId) =>
          offerId <= failures
            ? mockErrorResponse(503, { error: "Unavailable" })
            : mockOkResponse({ pricingText: "$1.00" }),
        );

        const result = await getQfcWeeklyDeals({ locationId: "70500847" });

        expect(result.deals).toHaveLength(10);
        expect(result.warnings).toContainEqual({
          code: "print_ad_offers_partial",
          details: { failedOffers: failures, totalOffers: 10 },
        });
        expect(result.meta?.degraded === true).toBe(degraded);
      },
    );
  });

  describe("search API fallback when print-ad fails", () => {
    it("falls back to search API when print-ad listing returns error", async () => {
      setupFailedPrintAdFetchForSearchFallback();

      const searchProducts: ProductSearchFn = vi
        .fn<ProductSearchFn>()
        .mockImplementation(async (term: string) => {
          if (term === "chicken") {
            return [
              makeProduct({
                productId: "0001111000001",
                description: "Rotisserie Chicken",
                regular: 7.99,
                promo: 4.99,
              }),
            ];
          }

          return [];
        });

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        searchProducts,
      });

      expect(result.sourceMode).toBe("search_api");
      expect(result.deals.length).toBeGreaterThan(0);
      expect(result.deals[0].title).toBe("Rotisserie Chicken");
      expect(result.deals[0].source).toBe("search_api");
    });

    it("includes print-ad failure warning in response", async () => {
      setupFailedPrintAdFetchForSearchFallback();

      const searchProducts: ProductSearchFn = vi.fn<ProductSearchFn>().mockResolvedValue([
        makeProduct({
          productId: "0001111000001",
          regular: 5.99,
          promo: 3.99,
        }),
      ]);

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        searchProducts,
      });

      expect(result.warnings.some((warning) => warning.code === "print_ad_failed")).toBe(true);
    });

    it("excludes products with missing or zero promo prices from fallback sale discovery", async () => {
      setupFailedPrintAdFetchForSearchFallback();

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        searchProducts: vi
          .fn<ProductSearchFn>()
          .mockResolvedValue([
            makeProduct({ productId: "missing-promo", regular: 4 }),
            makeProduct({ productId: "zero-promo", regular: 4, promo: 0 }),
            makeProduct({ productId: "on-sale", regular: 4, promo: 3 }),
          ]),
      });

      expect(result.deals).toHaveLength(1);
      expect(result.deals[0].price).toBe("$3.00");
    });

    it("deduplicates search API results by productId", async () => {
      setupFailedPrintAdFetchForSearchFallback();

      // Return the same productId from two different category searches
      const duplicateProduct = makeProduct({
        productId: "DUPLICATE-001",
        regular: 5.99,
        promo: 3.99,
      });

      const searchProducts: ProductSearchFn = vi
        .fn<ProductSearchFn>()
        .mockResolvedValue([duplicateProduct]);

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        searchProducts,
      });

      const ids = result.deals.map((d) => d.id);
      const unique = new Set(ids);
      expect(ids.length).toBe(unique.size);
    });

    it("correctly prices search API deals with promo savings", async () => {
      setupFailedPrintAdFetchForSearchFallback();

      const searchProducts: ProductSearchFn = vi
        .fn<ProductSearchFn>()
        .mockImplementation(async (term: string) => {
          if (term === "beef") {
            return [
              makeProduct({
                productId: "0001111000003",
                description: "Ground Beef",
                regular: 8.99,
                promo: 5.99,
              }),
            ];
          }

          return [];
        });

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        searchProducts,
      });

      const beef = result.deals.find((d) => d.title === "Ground Beef");
      expect(beef?.price).toBe("$5.99");
      expect(beef?.savings).toContain("Save");
      expect(beef?.savings).toContain("$3.00");
    });
  });

  describe("error handling", () => {
    it("throws when print-ad fails and no searchProducts provided", async () => {
      fetchMock.mockImplementation((input: string | Request | URL) => {
        const url = urlOf(input);

        if (url.includes("digitalads/v1/circulars")) {
          return Promise.resolve(mockOkResponse(MOCK_CIRCULARS_RESPONSE));
        }

        return Promise.resolve(mockErrorResponse(503));
      });

      await expect(getQfcWeeklyDeals({ locationId: "70500847" })).rejects.toThrow(
        /Failed to fetch deals/,
      );
    });

    it("preserves an all-failed search refresh as an error", async () => {
      fetchMock.mockImplementation((input: string | Request | URL) => {
        const url = urlOf(input);

        if (url.includes("digitalads/v1/circulars")) {
          return Promise.resolve(mockOkResponse(MOCK_CIRCULARS_RESPONSE));
        }

        return Promise.resolve(mockErrorResponse(503));
      });

      const searchProducts: ProductSearchFn = vi
        .fn<ProductSearchFn>()
        .mockRejectedValue(authError("Kroger authentication expired."));

      await expect(
        getQfcWeeklyDeals({
          locationId: "70500847",
          searchProducts,
        }),
      ).rejects.toMatchObject({ _tag: "AuthError" });
    });

    it("does not treat rejected searches with an undefined reason as empty success", async () => {
      fetchMock.mockImplementation((input: string | Request | URL) => {
        const url = urlOf(input);

        if (url.includes("digitalads/v1/circulars")) {
          return Promise.resolve(mockOkResponse(MOCK_CIRCULARS_RESPONSE));
        }

        return Promise.resolve(mockErrorResponse(503));
      });

      const searchProducts: ProductSearchFn = vi.fn<ProductSearchFn>().mockRejectedValue(undefined);

      await expect(getQfcWeeklyDeals({ locationId: "70500847", searchProducts })).rejects.toThrow(
        /Failed to fetch deals/,
      );
    });

    it("keeps a legitimate empty search success distinct from failed searches", async () => {
      setupFailedPrintAdFetchForSearchFallback();

      const searchProducts: ProductSearchFn = vi.fn<ProductSearchFn>().mockResolvedValue([]);

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        searchProducts,
      });

      expect(result.sourceMode).toBe("search_api");
      expect(result.deals).toHaveLength(0);
      expect(result.warnings.some((warning) => warning.code === "print_ad_failed")).toBe(true);
      expect(result.meta?.degraded).toBeUndefined();
    });

    it("returns partial search results with a degraded marker", async () => {
      setupFailedPrintAdFetchForSearchFallback();

      const searchProducts: ProductSearchFn = vi
        .fn<ProductSearchFn>()
        .mockImplementation(async (term: string) => {
          if (term === "chicken") {
            return [
              makeProduct({
                productId: "0001111000001",
                description: "Rotisserie Chicken",
                regular: 7.99,
                promo: 4.99,
              }),
            ];
          }

          throw new Error(`Search failed for ${term}`);
        });

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        searchProducts,
      });

      expect(result.deals).toHaveLength(1);
      expect(result.deals[0]?.title).toBe("Rotisserie Chicken");
      expect(result.meta).toMatchObject({ degraded: true, failedTermCount: 9 });
      expect(result.warnings.some((warning) => warning.code === "search_partial")).toBe(true);
    });

    it("throws when no print circular is found and no searchProducts provided", async () => {
      fetchMock.mockImplementation((input: string | Request | URL) => {
        const url = urlOf(input);

        if (url.includes("digitalads/v1/circulars")) {
          // Return circulars without a print type
          return Promise.resolve(
            mockOkResponse({
              data: [
                {
                  ...MOCK_PRINT_CIRCULAR,
                  circularType: "weeklyAd",
                  tags: ["SHOPPABLE"],
                },
              ],
            }),
          );
        }

        return Promise.reject(new Error(`Unmocked URL: ${url}`));
      });

      await expect(getQfcWeeklyDeals({ locationId: "70500847" })).rejects.toThrow(
        /Failed to fetch deals/,
      );
    });

    it("adds warning but continues when circular fetch fails", async () => {
      fetchMock.mockImplementation((input: string | Request | URL) => {
        const url = urlOf(input);

        if (url.includes("digitalads/v1/circulars")) {
          return Promise.resolve(mockErrorResponse(500));
        }

        return Promise.reject(new Error(`Unmocked URL: ${url}`));
      });

      // With no circular, we have no printCircular → falls to searchProducts
      const searchProducts: ProductSearchFn = vi.fn<ProductSearchFn>().mockResolvedValue([
        makeProduct({
          productId: "0001111000001",
          regular: 3.99,
          promo: 1.99,
        }),
      ]);

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        searchProducts,
      });

      expect(result.warnings.some((warning) => warning.code === "circular_fetch_failed")).toBe(
        true,
      );
      expect(result.sourceMode).toBe("search_api");
    });

    it("rejects malformed circular metadata before selecting a print source", async () => {
      fetchMock.mockImplementation((input: string | Request | URL) => {
        const url = urlOf(input);

        if (url.includes("digitalads/v1/circulars")) {
          return Promise.resolve(
            mockOkResponse({ data: [{ eventId: "missing-required-fields" }] }),
          );
        }

        return Promise.reject(new Error(`Unmocked URL: ${url}`));
      });

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        searchProducts: vi.fn<ProductSearchFn>().mockResolvedValue([
          makeProduct({
            productId: "malformed-circular-fallback",
            regular: 4,
            promo: 3,
          }),
        ]),
      });

      expect(result.sourceMode).toBe("search_api");
      expect(result.warnings.some((warning) => warning.code === "circular_fetch_failed")).toBe(
        true,
      );
    });
  });

  describe("division code inference", () => {
    it("uses explicit divisionCode when provided", async () => {
      fetchMock.mockImplementation((input: string | Request | URL) => {
        const url = urlOf(input);

        if (url.includes("digitalads/v1/circulars")) {
          return Promise.resolve(mockOkResponse(MOCK_CIRCULARS_RESPONSE));
        }

        if (url.includes("/pages/")) {
          return Promise.resolve(mockOkResponse(MOCK_PAGE_RESPONSE));
        }

        if (url.includes("przone.net")) {
          return Promise.resolve(mockOkResponse(MOCK_LISTING_RESPONSE));
        }

        return Promise.reject(new Error(`Unmocked URL: ${url}`));
      });

      const result = await getQfcWeeklyDeals({
        locationId: "70500847",
        divisionCode: "999",
      });

      expect(result.divisionCode).toBe("999");
    });
  });
});

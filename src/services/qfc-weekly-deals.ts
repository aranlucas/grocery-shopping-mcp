import { normalizeKrogerPrice } from "./kroger/price.js";
import { mapCatalogRequests } from "./kroger/catalog-workload.js";
import { Effect, Result, Schema } from "effect";

import type {
  Circular,
  NormalizedWeeklyDeal,
  ProductSearchProduct,
  QfcDealsApiResponse,
} from "./weekly-deals/schema.js";

import { isAppError } from "../errors.js";
import { fetchWebResponse } from "../utils/fetch.js";
import { safeJsonParse } from "../utils/json.js";
import { REQUEST_TIMEOUT_MS } from "../utils/request-timeout.js";
import {
  circularsResponseSchema,
  dacsListingResponseSchema,
  dacsMapConfigSchema,
  dacsOfferDetailsSchema,
  dacsPageResponseSchema,
  normalizedWeeklyDealsResultSchema,
  productSearchProductsSchema,
  weeklyDealWarning,
} from "./weekly-deals/schema.js";

type JsonResponse<TSchema extends Schema.ConstraintDecoder<unknown>> = {
  data: TSchema["Type"];
  response: Response;
};

type CircularsParams = {
  divisionCode: string;
  signal?: AbortSignal;
};

type SearchDealsParams = {
  locationId: string;
  searchProducts: ProductSearchFn;
  limit?: number;
};

type SearchDealsResult = {
  deals: NormalizedWeeklyDeal[];
  termCount: number;
  failedTermCount: number;
  failures: unknown[];
};

type PrintAdListingParams = {
  eventId: string;
  locationId: string;
  signal?: AbortSignal;
};

type PrintAdPageParams = {
  eventId: string;
  eventPageId: string;
  locationId: string;
  signal?: AbortSignal;
};

type PrintAdOfferParams = {
  eventId: string;
  offerVersionProductGroupId: string;
  locationId: string;
  signal?: AbortSignal;
};

type IdentifiedDeal = { id: string };

type NormalizePrintDealsParams = {
  printCircular: Circular;
  locationId: string;
  pageLimit?: number;
  limit?: number;
  signal?: AbortSignal;
};

/** Enrichment lookups that failed out of those attempted. */
type EnrichmentTally = { failed: number; total: number };

type PrintDealsResult = {
  deals: NormalizedWeeklyDeal[];
  pageCount: number;
  failedPageCount: number;
  offerDetails: EnrichmentTally;
};

type EnrichedOffer = { deal: NormalizedWeeklyDeal; outcome: "enriched" | "failed" | "skipped" };

type AugmentedDealsResult = {
  augmented: NormalizedWeeklyDeal[];
  augmentedCount: number;
  searches: EnrichmentTally;
};

type AugmentedDeal = { deal: NormalizedWeeklyDeal; failed: boolean };

export type {
  NormalizedWeeklyDeal,
  QfcDealsApiResponse,
  WeeklyDealWarning,
  WeeklyDealWarningCode,
} from "./weekly-deals/schema.js";

const QFC_WEEKLY_AD_BASE = "https://www.qfc.com";

const KROGER_DIGITAL_ADS_BASE = "https://api.kroger.com";

const DACS_BASE = "https://oms-kroger-webapp-da-classic-api-prod.przone.net";

const DACS_PUBLIC_API_KEY = "bqwwosbzrzcvffztxzyczieljzsahmkp";

const DEFAULT_QFC_LOCATION_ID = "70500847";

/**
 * Offer-detail and price lookups in flight at once. A refresh makes about one
 * of each per deal (up to 50), so unbounded fan-out would start ~100 at once.
 */
const ENRICHMENT_CONCURRENCY = 10;

/** A refresh missing more than this share of its enrichment lookups is degraded, so it is not cached. */
const MAX_ENRICHMENT_FAILURE_RATIO = 0.2;

/**
 * Callback for searching Kroger products via the authenticated Product API.
 * Returns an array of products matching the search term at the given location.
 */
export type ProductSearchFn = (
  term: string,
  locationId: string,
  limit: number,
) => Promise<unknown[]>;

export interface QfcWeeklyDealsOptions {
  locationId?: string;
  divisionCode?: string;
  limit?: number;
  pageLimit?: number;

  searchProducts?: ProductSearchFn;
  signal?: AbortSignal;
}

type DacsListingResponse = (typeof dacsListingResponseSchema)["Type"];

type DacsPageResponse = (typeof dacsPageResponseSchema)["Type"];

type DacsOfferDetails = (typeof dacsOfferDetailsSchema)["Type"];

interface ParsedDacsOffer {
  id: string;
  title: string;
  details?: string;
  imageUrl?: string;
  offerVersionProductGroupId?: string;
}

type DealProduct = ProductSearchProduct;

function getDefaultLocationId(locationId?: string): string {
  return locationId?.length ? locationId : DEFAULT_QFC_LOCATION_ID;
}

function inferDivisionCode(locationId: string, explicit?: string): string {
  if (explicit) {
    return explicit;
  }

  return locationId.slice(0, 3);
}

function safeErrorMessage(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.message;
  }

  return String(cause);
}

/** Enrich in input order through the shared catalog workload helper, with a bounded fan-out. */
function mapEnrichment<T, R>(items: readonly T[], enrich: (item: T) => Promise<R>): Promise<R[]> {
  return Effect.runPromise(
    mapCatalogRequests(items, (item) => Effect.promise(() => enrich(item)), ENRICHMENT_CONCURRENCY),
  );
}

function enrichmentDegraded({ failed, total }: EnrichmentTally): boolean {
  return total > 0 && failed / total > MAX_ENRICHMENT_FAILURE_RATIO;
}

function normalizedResult(
  value: (typeof normalizedWeeklyDealsResultSchema)["Encoded"],
): QfcDealsApiResponse {
  return Schema.decodeUnknownSync(normalizedWeeklyDealsResultSchema)(value);
}

function formatPrice(value: number | null | undefined, uom?: string | null): string {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return "";
  }

  const price = value >= 1 ? `$${value.toFixed(2)}` : `${Math.round(value * 100)}¢`;

  return uom ? `${price}/${uom}` : price;
}

async function fetchJson<TSchema extends Schema.ConstraintDecoder<unknown>>(
  url: string,
  schema: TSchema,
  init?: RequestInit,
): Promise<JsonResponse<TSchema>> {
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;

  const response = await Effect.runPromise(fetchWebResponse(new Request(url, { ...init, signal })));
  const text = await response.text();

  const parsed = text
    ? Result.match(safeJsonParse(text), {
        onSuccess: (value) => value,
        onFailure: () => {
          throw new Error(
            `Invalid JSON from ${url} (status ${response.status}): ${text.slice(0, 200)}`,
          );
        },
      })
    : {};

  if (!response.ok) {
    const errorDetails = Schema.decodeUnknownResult(Schema.Struct({ errors: Schema.Unknown }))(
      parsed,
    );

    const errorText =
      Result.isSuccess(errorDetails) && "errors" in errorDetails.success
        ? JSON.stringify(errorDetails.success.errors)
        : JSON.stringify(parsed).slice(0, 400);

    throw new Error(`HTTP ${response.status} for ${url}: ${errorText}`);
  }

  const validated = Schema.decodeUnknownResult(schema)(parsed);

  if (!Result.isSuccess(validated)) {
    throw new Error(`Invalid response from ${url}: ${validated.failure.message}`);
  }

  return { data: validated.success, response };
}

async function fetchQfcWeeklyCirculars(params: CircularsParams): Promise<Circular[]> {
  const url = new URL("/digitalads/v1/circulars", KROGER_DIGITAL_ADS_BASE);
  url.searchParams.append("filter.tags", "SHOPPABLE");
  url.searchParams.append("filter.tags", "CLASSIC_VIEW");
  url.searchParams.append("filter.div", params.divisionCode);

  const { data } = await fetchJson(url.toString(), circularsResponseSchema, {
    headers: { accept: "application/json", "user-agent": "Mozilla/5.0" },
    signal: params.signal,
  });

  return data.data || [];
}

function selectCurrentCirculars(circulars: Circular[]) {
  const now = Date.now();

  const active = circulars.filter((c) => {
    const start = Date.parse(c.eventStartDate);
    const end = Date.parse(c.eventEndDate);

    return Number.isFinite(start) && Number.isFinite(end) && start <= now && now <= end;
  });

  const shoppable =
    active.find((c) => c.circularType === "weeklyAd" && c.tags.includes("SHOPPABLE")) ??
    circulars.find((c) => c.circularType === "weeklyAd" && !c.previewCircular);

  const print =
    active.find((c) => c.circularType === "print" && c.tags.includes("CLASSIC_VIEW")) ??
    circulars.find((c) => c.circularType === "print" && !c.previewCircular);

  return { shoppable, print };
}

// ---------------------------------------------------------------------------
// Kroger Product Search API — deal discovery
// ---------------------------------------------------------------------------

const DEAL_SEARCH_TERMS = [
  "chicken",
  "beef",
  "milk",
  "bread",
  "frozen",
  "juice",
  "snack",
  "vegetable",
  "seafood",
  "cereal",
] as const;

const PRODUCTS_PER_TERM = 50;

function productDealPrice(product: DealProduct) {
  const { price, regularPrice } = normalizeKrogerPrice(product.items?.[0]?.price);

  return {
    price: price === undefined ? undefined : formatPrice(price),
    savings:
      price !== undefined && regularPrice !== undefined && regularPrice > price
        ? `Save ${formatPrice(regularPrice - price)} (was ${formatPrice(regularPrice)})`
        : undefined,
  };
}

function normalizeProductAsDeal(product: DealProduct): NormalizedWeeklyDeal {
  const item = product.items?.[0];
  const { price, savings } = productDealPrice(product);

  const department = product.categories?.[0];
  const title = product.description?.length ? product.description : "Unknown Product";
  const normalizedDescription = product.description?.trim().toLowerCase().replaceAll(/\s+/g, "-");

  const defaultImage = product.images?.find((img) => img.default) ?? product.images?.[0];

  const mediumImageUrl = defaultImage?.sizes?.find((s) => s.size === "medium")?.url;
  const imageUrl = mediumImageUrl?.length ? mediumImageUrl : defaultImage?.sizes?.[0]?.url;

  return {
    id: product.productId?.length
      ? product.productId
      : product.upc?.length
        ? product.upc
        : normalizedDescription?.length
          ? normalizedDescription
          : "unknown-product",
    title,
    details: item?.size?.length ? item.size : undefined,
    price,
    savings,
    department,
    imageUrl,
    source: "search_api",
  };
}

async function fetchDealsBySearchApi(params: SearchDealsParams): Promise<SearchDealsResult> {
  const limit = Math.max(
    1,
    Math.min(
      params.limit !== undefined && params.limit !== 0 && !Number.isNaN(params.limit)
        ? params.limit
        : 50,
      200,
    ),
  );

  const searchPromises = DEAL_SEARCH_TERMS.map((term) =>
    Promise.resolve()
      .then(() => params.searchProducts(term, params.locationId, PRODUCTS_PER_TERM))
      .then(
        (products) => {
          const parsed = Schema.decodeUnknownResult(productSearchProductsSchema)(products);

          if (!Result.isSuccess(parsed)) {
            throw new Error(`Invalid product search response: ${parsed.failure.message}`);
          }

          return { ok: true as const, products: parsed.success };
        },
        (cause: unknown) => ({
          ok: false as const,
          products: [],
          error: cause,
        }),
      ),
  );

  const results = await Promise.all(searchPromises);

  const failures = results.flatMap((result) => (result.ok ? [] : [result.error]));

  if (failures.length === results.length) {
    const firstFailure = failures[0];

    if (isAppError(firstFailure)) {
      throw firstFailure;
    }

    throw new Error(`All weekly deal searches failed: ${safeErrorMessage(firstFailure)}`);
  }

  const allProducts = results.flatMap((result) => result.products);

  const onSale = allProducts.filter((product) => {
    const { price, regularPrice } = normalizeKrogerPrice(product.items?.[0]?.price);

    return price !== undefined && regularPrice !== undefined && price < regularPrice;
  });

  const seen = new Set<string>();

  const unique = onSale.filter((product) => {
    const id = product.productId?.length ? product.productId : product.upc;

    if (!id || seen.has(id)) {
      return false;
    }

    seen.add(id);

    return true;
  });

  const deals = unique.slice(0, limit).map(normalizeProductAsDeal);

  return {
    deals,
    termCount: DEAL_SEARCH_TERMS.length,
    failedTermCount: failures.length,
    failures,
  };
}

// ---------------------------------------------------------------------------
// Print-ad fallback (DACS)
// ---------------------------------------------------------------------------

async function fetchPrintAdListing(params: PrintAdListingParams): Promise<DacsListingResponse> {
  const url = new URL(`/api/dacs/${params.eventId}`, DACS_BASE);
  url.searchParams.set("location", params.locationId);

  const { data } = await fetchJson(url.toString(), dacsListingResponseSchema, {
    headers: {
      accept: "*/*",
      "user-agent": "Mozilla/5.0",
      referer: `${QFC_WEEKLY_AD_BASE}/weeklyad`,
      origin: QFC_WEEKLY_AD_BASE,
      xapikey: DACS_PUBLIC_API_KEY,
      "content-type": "application/json",
    },
    signal: params.signal,
  });

  return data;
}

async function fetchPrintAdPage(params: PrintAdPageParams): Promise<DacsPageResponse> {
  const url = new URL(`/api/dacs/${params.eventId}/pages/${params.eventPageId}`, DACS_BASE);

  url.searchParams.set("location", params.locationId);

  const { data } = await fetchJson(url.toString(), dacsPageResponseSchema, {
    headers: {
      accept: "*/*",
      "user-agent": "Mozilla/5.0",
      referer: `${QFC_WEEKLY_AD_BASE}/weeklyad`,
      origin: QFC_WEEKLY_AD_BASE,
      xapikey: DACS_PUBLIC_API_KEY,
      "content-type": "application/json",
    },
    signal: params.signal,
  });

  return data;
}

async function fetchPrintAdOfferDetails(params: PrintAdOfferParams): Promise<DacsOfferDetails> {
  const url = new URL(
    `/api/dacs/${params.eventId}/offers/${params.offerVersionProductGroupId}`,
    DACS_BASE,
  );

  url.searchParams.set("location", params.locationId);

  const { data } = await fetchJson(url.toString(), dacsOfferDetailsSchema, {
    headers: {
      accept: "*/*",
      "user-agent": "Mozilla/5.0",
      referer: `${QFC_WEEKLY_AD_BASE}/weeklyad`,
      origin: QFC_WEEKLY_AD_BASE,
      xapikey: DACS_PUBLIC_API_KEY,
      "content-type": "application/json",
    },
    signal: params.signal,
  });

  return data;
}

function parseDacsOfferFromMapConfig(mapConfig: string): ParsedDacsOffer | null {
  const parsed = Result.flatMap(
    safeJsonParse(mapConfig),
    Schema.decodeUnknownResult(dacsMapConfigSchema),
  );

  if (!Result.isSuccess(parsed)) {
    return null;
  }

  const { content } = parsed.success;
  const title = content.headline.trim();

  if (!title) {
    return null;
  }

  const bodyCopy = content.bodyCopy?.trim() ? content.bodyCopy : undefined;

  const imageURL = content.imageURL?.trim() ? content.imageURL : undefined;

  return {
    id: String(content.id),
    title,
    details: bodyCopy,
    imageUrl: imageURL,
    offerVersionProductGroupId:
      content.offerVersionProductGroupId === undefined
        ? undefined
        : String(content.offerVersionProductGroupId),
  };
}

function normalizeDacsText(value: string | null | undefined): string | undefined {
  const normalized = value?.replaceAll(/\s+/g, " ").trim();

  return normalized?.length ? normalized : undefined;
}

function applyDacsOfferDetails(
  deal: NormalizedWeeklyDeal,
  offer: DacsOfferDetails,
): NormalizedWeeklyDeal {
  const bodyCopy = normalizeDacsText(offer.bodyCopy);
  const disclaimer = normalizeDacsText(offer.disclaimer);

  const details = [bodyCopy, disclaimer].filter((value): value is string => Boolean(value));

  const pricingText = normalizeDacsText(offer.pricingText);

  return {
    ...deal,
    details: details.length > 0 ? details.join(" • ") : deal.details,
    price: pricingText?.length ? pricingText : deal.price,
    validFrom: offer.startDate?.length ? offer.startDate : deal.validFrom,
    validTill: offer.endDate?.length ? offer.endDate : deal.validTill,
    imageUrl: offer.imageURL?.length ? offer.imageURL : deal.imageUrl,
    rawType: offer.isShoppable ? "shoppable" : deal.rawType,
  };
}

function dedupeDealsById<T extends IdentifiedDeal>(deals: T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];

  for (const deal of deals) {
    if (seen.has(deal.id)) {
      continue;
    }

    seen.add(deal.id);
    unique.push(deal);
  }

  return unique;
}

async function normalizePrintDeals(params: NormalizePrintDealsParams): Promise<PrintDealsResult> {
  const listing = await fetchPrintAdListing({
    eventId: params.printCircular.eventId,
    locationId: params.locationId,
    signal: params.signal,
  });

  const pages = listing.pages ?? [];

  const pageLimit = Math.max(
    1,
    Math.min(
      params.pageLimit !== undefined && params.pageLimit !== 0 && !Number.isNaN(params.pageLimit)
        ? params.pageLimit
        : 2,
      10,
    ),
  );

  const limit = Math.max(
    1,
    Math.min(
      params.limit !== undefined && params.limit !== 0 && !Number.isNaN(params.limit)
        ? params.limit
        : 50,
      200,
    ),
  );

  const selectedPages = pages.slice(0, pageLimit);

  const pageResponses = await Promise.all(
    selectedPages.map(async (page) => {
      if (!page.eventPageId) {
        return { contents: [], error: undefined };
      }

      try {
        const response = await fetchPrintAdPage({
          eventId: params.printCircular.eventId,
          eventPageId: page.eventPageId,
          locationId: params.locationId,
          signal: params.signal,
        });

        return { contents: response.contents ?? [], error: undefined };
      } catch (error) {
        return { contents: [], error };
      }
    }),
  );

  const failedPageCount = pageResponses.filter((page) => page.error !== undefined).length;

  if (selectedPages.length > 0 && failedPageCount === selectedPages.length) {
    const firstFailure = pageResponses.find((page) => page.error !== undefined)?.error;

    throw new Error(`All print-ad pages failed: ${safeErrorMessage(firstFailure)}`);
  }

  const parsedOffers: ParsedDacsOffer[] = [];

  for (const page of pageResponses) {
    for (const content of page.contents || []) {
      if (content.contentType !== "Offer" || !content.mapConfig) {
        continue;
      }

      const parsed = parseDacsOfferFromMapConfig(content.mapConfig);

      if (!parsed) {
        continue;
      }

      parsedOffers.push(parsed);
    }
  }

  const selectedOffers = dedupeDealsById(parsedOffers).slice(0, limit);

  const offers = await mapEnrichment(selectedOffers, async (parsed): Promise<EnrichedOffer> => {
    const deal: NormalizedWeeklyDeal = {
      id: parsed.id,
      title: parsed.title,
      details: parsed.details,
      price: "See print ad",
      validFrom: params.printCircular.eventStartDate,
      validTill: params.printCircular.eventEndDate,
      imageUrl: parsed.imageUrl,
      source: "print",
    };

    if (!parsed.offerVersionProductGroupId) {
      return { deal, outcome: "skipped" };
    }

    try {
      const offer = await fetchPrintAdOfferDetails({
        eventId: params.printCircular.eventId,
        offerVersionProductGroupId: parsed.offerVersionProductGroupId,
        locationId: params.locationId,
        signal: params.signal,
      });

      return { deal: applyDacsOfferDetails(deal, offer), outcome: "enriched" };
    } catch {
      // Offer details are enrichment: keep the page-level deal, but count the
      // failure so a mostly unenriched refresh is not cached as complete.
      return { deal, outcome: "failed" };
    }
  });

  if (failedPageCount > 0 && offers.length === 0) {
    throw new Error(
      `Print-ad pages partially failed and returned no offers (${failedPageCount}/${selectedPages.length} failed).`,
    );
  }

  return {
    deals: offers.map((offer) => offer.deal),
    pageCount: selectedPages.length,
    failedPageCount,
    offerDetails: {
      failed: offers.filter((offer) => offer.outcome === "failed").length,
      total: offers.filter((offer) => offer.outcome !== "skipped").length,
    },
  };
}

// ---------------------------------------------------------------------------
// Search API augmentation for print-ad deals
// ---------------------------------------------------------------------------

/** A deal's candidate products, or undefined when the search failed or returned malformed data. */
async function searchDealProducts(
  searchProducts: ProductSearchFn,
  deal: NormalizedWeeklyDeal,
  locationId: string,
): Promise<DealProduct[] | undefined> {
  try {
    const parsed = Schema.decodeUnknownResult(productSearchProductsSchema)(
      await searchProducts(deal.title, locationId, 5),
    );

    return Result.isSuccess(parsed) ? parsed.success : undefined;
  } catch {
    return undefined;
  }
}

async function augmentPrintDealsWithSearchApi(
  deals: NormalizedWeeklyDeal[],
  searchProducts: ProductSearchFn,
  locationId: string,
): Promise<AugmentedDealsResult> {
  const results = await mapEnrichment(deals, async (deal): Promise<AugmentedDeal> => {
    const products = await searchDealProducts(searchProducts, deal, locationId);

    if (products === undefined) {
      return { deal, failed: true };
    }

    const match =
      products.find((p) => normalizeKrogerPrice(p.items?.[0]?.price).regularPrice !== undefined) ??
      products.find((p) => normalizeKrogerPrice(p.items?.[0]?.price).price !== undefined);

    if (!match) {
      return { deal, failed: false };
    }

    const { price, savings } = productDealPrice(match);

    if (!price) {
      return { deal, failed: false };
    }

    return { deal: { ...deal, price, savings }, failed: false };
  });

  const augmented = results.map((result) => result.deal);

  const augmentedCount = augmented.filter((d, i) => d.price !== deals[i].price).length;

  return {
    augmented,
    augmentedCount,
    searches: { failed: results.filter((result) => result.failed).length, total: deals.length },
  };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export async function getQfcWeeklyDeals(
  options: QfcWeeklyDealsOptions = {},
): Promise<QfcDealsApiResponse> {
  const locationId = getDefaultLocationId(options.locationId);
  const divisionCode = inferDivisionCode(locationId, options.divisionCode);
  const warnings: QfcDealsApiResponse["warnings"] = [];

  // Fetch circular metadata for date context (no auth required)
  let shoppableCircular: Circular | undefined;
  let printCircular: Circular | undefined;

  try {
    const circulars = await fetchQfcWeeklyCirculars({
      divisionCode,
      signal: options.signal,
    });

    const selected = selectCurrentCirculars(circulars);
    shoppableCircular = selected.shoppable;
    printCircular = selected.print;
  } catch (error) {
    warnings.push(
      weeklyDealWarning("circular_fetch_failed", {
        error: safeErrorMessage(error),
      }),
    );
  }

  // Primary: print-ad parsing via DACS (no auth required)
  if (printCircular) {
    try {
      const { deals, pageCount, failedPageCount, offerDetails } = await normalizePrintDeals({
        printCircular,
        locationId,
        pageLimit: options.pageLimit,
        limit: options.limit,
        signal: options.signal,
      });

      let finalDeals = deals;
      let augmentedCount: number | undefined;
      // Price lookups made for the print deals; none without a product search.
      let searches: EnrichmentTally = { failed: 0, total: 0 };
      let augmentationFailed = false;

      if (options.searchProducts && deals.length > 0) {
        try {
          const result = await augmentPrintDealsWithSearchApi(
            deals,
            options.searchProducts,
            locationId,
          );

          finalDeals = result.augmented;
          augmentedCount = result.augmentedCount;
          searches = result.searches;
        } catch (error) {
          augmentationFailed = true;
          warnings.push(
            weeklyDealWarning("search_augmentation_failed", {
              error: safeErrorMessage(error),
            }),
          );
        }
      }

      if (failedPageCount > 0) {
        warnings.push(
          weeklyDealWarning("print_ad_partial", {
            failedPages: failedPageCount,
            totalPages: pageCount,
          }),
        );
      }

      if (offerDetails.failed > 0) {
        warnings.push(
          weeklyDealWarning("print_ad_offers_partial", {
            failedOffers: offerDetails.failed,
            totalOffers: offerDetails.total,
          }),
        );
      }

      if (searches.failed > 0) {
        warnings.push(
          weeklyDealWarning("search_augmentation_partial", {
            failedSearches: searches.failed,
            totalSearches: searches.total,
          }),
        );
      }

      const meta: NonNullable<QfcDealsApiResponse["meta"]> = {
        pageCount,
        augmentedCount,
      };

      if (
        failedPageCount > 0 ||
        augmentationFailed ||
        enrichmentDegraded(offerDetails) ||
        enrichmentDegraded(searches)
      ) {
        meta.degraded = true;
      }

      return normalizedResult({
        sourceMode: "print_fallback",
        locationId,
        divisionCode,
        shoppableCircular,
        printCircular,
        warnings,
        deals: finalDeals,
        meta,
      });
    } catch (error) {
      warnings.push(
        weeklyDealWarning("print_ad_failed", {
          error: safeErrorMessage(error),
        }),
      );
    }
  }

  // Fallback: Kroger Product Search API (requires auth)
  if (options.searchProducts) {
    try {
      const { deals, termCount, failedTermCount, failures } = await fetchDealsBySearchApi({
        locationId,
        searchProducts: options.searchProducts,
        limit: options.limit,
      });

      if (failedTermCount > 0) {
        warnings.push(
          weeklyDealWarning("search_partial", {
            failedTerms: failedTermCount,
            totalTerms: termCount,
          }),
        );
      }

      const meta: NonNullable<QfcDealsApiResponse["meta"]> = { termCount };

      if (failedTermCount > 0) {
        meta.degraded = true;
        meta.failedTermCount = failedTermCount;
      }

      if (failures.length > 0) {
        meta.failureMessages = failures.map((failure) => safeErrorMessage(failure)).slice(0, 3);
      }

      return normalizedResult({
        sourceMode: "search_api",
        locationId,
        divisionCode,
        shoppableCircular,
        printCircular,
        warnings,
        deals,
        meta,
      });
    } catch (error) {
      warnings.push(
        weeklyDealWarning("search_failed", {
          error: safeErrorMessage(error),
        }),
      );

      if (isAppError(error)) {
        throw error;
      }

      throw new Error(
        `Failed to fetch deals from all sources (division ${divisionCode}). ${safeErrorMessage(error)}`.trim(),
        { cause: error },
      );
    }
  }

  throw new Error(`Failed to fetch deals from all sources (division ${divisionCode}).`.trim());
}

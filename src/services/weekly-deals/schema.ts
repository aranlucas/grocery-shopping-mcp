import { Schema, SchemaTransformation } from "effect";

/**
 * The warning codes are part of the weekly-deals domain contract.  Callers
 * can choose their own wording for a warning without having to parse a
 * diagnostic string produced by a lower layer.
 */
export const weeklyDealWarningCodeSchema = Schema.Literals([
  "legacy",
  "circular_fetch_failed",
  "print_ad_failed",
  "print_ad_partial",
  "print_ad_offers_partial",
  "search_partial",
  "search_failed",
  "cache_served",
  "cache_refreshing",
  "cache_read_failed",
  "live_refresh_partial",
  "cache_write_failed",
]);

const warningDetailValueSchema = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);

export const weeklyDealWarningSchema = Schema.Struct({
  code: weeklyDealWarningCodeSchema,
  details: Schema.optional(Schema.Record(Schema.String, warningDetailValueSchema)),
});

export type WeeklyDealWarningCode = (typeof weeklyDealWarningCodeSchema)["Type"];

export type WeeklyDealWarning = (typeof weeklyDealWarningSchema)["Type"];

export function weeklyDealWarning(
  code: Exclude<WeeklyDealWarningCode, "legacy">,
  details?: Record<string, string | number | boolean>,
): WeeklyDealWarning {
  return details === undefined ? { code } : { code, details };
}

/**
 * Circular metadata returned by the Kroger Digital Ads endpoint.  The API
 * response is deliberately parsed at the source boundary instead of being
 * accepted through a generated TypeScript type assertion.
 */
export const circularSchema = Schema.Struct({
  id: Schema.String,
  eventId: Schema.String,
  eventName: Schema.String,
  eventStartDate: Schema.String,
  eventEndDate: Schema.String,
  divisionCode: Schema.String,
  divisionName: Schema.String,
  week: Schema.String,
  previewCircular: Schema.Boolean,
  timezone: Schema.String,
  circularType: Schema.String,
  tags: Schema.mutable(Schema.Array(Schema.String)),
  description: Schema.String,
  // Division-scoped circular responses can omit the store location.
  locationId: Schema.optional(Schema.String),
});

export const circularsResponseSchema = Schema.Struct({
  data: Schema.mutable(Schema.Array(circularSchema)),
});

export type Circular = (typeof circularSchema)["Type"];

/** Raw DACS responses used by the print-ad adapter. */
export const dacsListingResponseSchema = Schema.Struct({
  pages: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          eventPageId: Schema.optional(Schema.String),
          page: Schema.optional(Schema.String),
        }),
      ),
    ),
  ),
  adId: Schema.optional(Schema.String),
  adTitle: Schema.optional(Schema.String),
  startDate: Schema.optional(Schema.String),
  endDate: Schema.optional(Schema.String),
});

export const dacsPageResponseSchema = Schema.Struct({
  eventPageId: Schema.optional(Schema.String),
  contents: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          contentType: Schema.optional(Schema.String),
          mapConfig: Schema.optional(Schema.String),
        }),
      ),
    ),
  ),
});

export const dacsOfferDetailsSchema = Schema.Struct({
  headline: Schema.optional(Schema.String),
  bodyCopy: Schema.optional(Schema.NullOr(Schema.String)),
  pricingText: Schema.optional(Schema.NullOr(Schema.String)),
  startDate: Schema.optional(Schema.String),
  endDate: Schema.optional(Schema.String),
  imageURL: Schema.optional(Schema.NullOr(Schema.String)),
  disclaimer: Schema.optional(Schema.NullOr(Schema.String)),
  isShoppable: Schema.optional(Schema.Boolean),
});

export const dacsMapConfigSchema = Schema.Struct({
  content: Schema.Struct({
    id: Schema.Finite,
    headline: Schema.String,
    bodyCopy: Schema.optional(Schema.NullOr(Schema.String)),
    imageURL: Schema.optional(Schema.NullOr(Schema.String)),
    offerVersionProductGroupId: Schema.optional(Schema.Finite),
  }),
});

/**
 * Only fields used by deal normalization are retained from product search
 * responses.  Unknown product fields are harmless and are accepted by the
 * source adapter, but fields used by normalization must have the expected
 * runtime types.
 */
const productSearchItemSchema = Schema.Struct({
  size: Schema.optional(Schema.String),
  price: Schema.optional(
    Schema.Struct({
      regular: Schema.optional(Schema.Finite),
      promo: Schema.optional(Schema.Finite),
    }),
  ),
});

const productSearchImageSizeSchema = Schema.Struct({
  size: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
});

const productSearchImageSchema = Schema.Struct({
  default: Schema.optional(Schema.Boolean),
  sizes: Schema.optional(Schema.mutable(Schema.Array(productSearchImageSizeSchema))),
});

export const productSearchProductSchema = Schema.Struct({
  productId: Schema.optional(Schema.String),
  upc: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  categories: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  items: Schema.optional(Schema.mutable(Schema.Array(productSearchItemSchema))),
  images: Schema.optional(Schema.mutable(Schema.Array(productSearchImageSchema))),
});

export const productSearchProductsSchema = Schema.mutable(Schema.Array(productSearchProductSchema));

export type ProductSearchProduct = (typeof productSearchProductSchema)["Type"];

const normalizedDealSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  title: Schema.String.check(Schema.isMinLength(1)),
  details: Schema.optional(Schema.String),
  price: Schema.optional(Schema.String),
  savings: Schema.optional(Schema.String),
  loyalty: Schema.optional(Schema.String),
  department: Schema.optional(Schema.String),
  validFrom: Schema.optional(Schema.String),
  validTill: Schema.optional(Schema.String),
  disclaimer: Schema.optional(Schema.String),
  imageUrl: Schema.optional(Schema.String),
  source: Schema.Literals(["search_api", "print"]),
  rawType: Schema.optional(Schema.String),
  /** Identifies the ad offer that holds this deal's price. */
  offerGroupId: Schema.optional(Schema.String),
  /** When the price was read from the ad. Missing while it has not been. */
  readAt: Schema.optional(Schema.Finite),
});

export const normalizedWeeklyDealsMetaSchema = Schema.Struct({
  termCount: Schema.optional(
    Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
  ),
  pageCount: Schema.optional(
    Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
  ),
  degraded: Schema.mutableKey(Schema.optional(Schema.Boolean)),
  failedTermCount: Schema.mutableKey(
    Schema.optional(Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  failureMessages: Schema.mutableKey(Schema.optional(Schema.mutable(Schema.Array(Schema.String)))),
});

export const normalizedWeeklyDealsResultSchema = Schema.Struct({
  sourceMode: Schema.Literals(["search_api", "print_fallback"]),
  locationId: Schema.String.check(Schema.isMinLength(1)),
  divisionCode: Schema.String.check(Schema.isMinLength(1)),
  shoppableCircular: Schema.optional(circularSchema),
  printCircular: Schema.optional(circularSchema),
  warnings: Schema.mutable(Schema.Array(weeklyDealWarningSchema)),
  deals: Schema.mutable(Schema.Array(normalizedDealSchema)),
  meta: Schema.optional(normalizedWeeklyDealsMetaSchema),
});

export type NormalizedWeeklyDeal = (typeof normalizedDealSchema)["Type"];

export type QfcDealsApiResponse = (typeof normalizedWeeklyDealsResultSchema)["Type"];

/**
 * A cache entry may contain warnings written by the previous string-based
 * model.  Convert those records to an explicit legacy warning at the cache
 * boundary; every value returned from this parser is still normalized.
 */
const cacheWarningSchema = Schema.Union([
  weeklyDealWarningSchema,
  Schema.String.pipe(
    Schema.decodeTo(
      weeklyDealWarningSchema,
      SchemaTransformation.transform({
        decode: (message): WeeklyDealWarning => ({
          code: "legacy",
          details: { message },
        }),
        encode: (warning) => String(warning.details?.message ?? ""),
      }),
    ),
  ),
]);

export const cacheWeeklyDealsResultSchema = Schema.Struct({
  ...normalizedWeeklyDealsResultSchema.fields,
  warnings: Schema.mutable(Schema.Array(cacheWarningSchema)),
});

export const weeklyDealCacheEntrySchema = Schema.Struct({
  version: Schema.Literal(3),
  createdAt: Schema.Finite,
  freshUntil: Schema.Finite,
  staleUntil: Schema.Finite,
  data: cacheWeeklyDealsResultSchema,
})
  .check(
    Schema.makeFilter(
      (entry) => entry.createdAt <= entry.staleUntil || "createdAt must not be after staleUntil",
    ),
  )
  .check(
    Schema.makeFilter(
      (entry) => entry.freshUntil <= entry.staleUntil || "freshUntil must not be after staleUntil",
    ),
  );

export type WeeklyDealsCacheEntry = (typeof weeklyDealCacheEntrySchema)["Type"];

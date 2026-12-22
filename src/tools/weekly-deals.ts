import { CoercedNumber } from "../utils/schema.js";
import { registerEffectAppTool } from "../utils/effect-mcp.js";
import type { McpRegistration } from "../utils/effect-mcp.js";
import { Schema, Effect } from "effect";

import type { QfcDealsApiResponse } from "../services/weekly-deals/schema.js";
import { WEEKLY_DEALS_FETCH, type WeeklyDealsLoader } from "../services/weekly-deals/service.js";

import { appResult } from "../app-results.js";
import {
  formatWeeklyDealAppWarnings,
  formatWeeklyDealWarnings,
} from "../services/weekly-deals/format.js";
import { sortDealsByCategory } from "../utils/deal-category.js";
import { formatWeeklyDealsMarkdown } from "../utils/format-response.js";
import { APP_VIEW_URI } from "../utils/view-resource.js";
import { storeIdSchema } from "../domain/shopping-schemas.js";

type WeeklyDealsPage = { limit: number; offset: number };

export type WeeklyDealsToolDependencies = {
  loadWeeklyDeals: WeeklyDealsLoader;
};

export function registerWeeklyDealsTools(
  server: McpRegistration,
  { loadWeeklyDeals }: WeeklyDealsToolDependencies,
): void {
  registerEffectAppTool(
    server,
    "get_weekly_deals",
    {
      title: "Get Weekly Deals",
      description:
        "Fetches this week's QFC/Kroger sale items and promotions. Returns deal titles, prices, and savings. Use this when the user wants to know what's on sale or wants to plan meals around current discounts.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: Schema.Struct({
        storeId: Schema.optional(storeIdSchema).pipe(
          Schema.annotateEncoded({
            description:
              "8-character storeId from search_stores. Uses your preferred store if omitted.",
          }),
        ),
        limit: CoercedNumber.check(Schema.isInt())
          .check(Schema.isGreaterThanOrEqualTo(1))
          .check(Schema.isLessThanOrEqualTo(50))
          .pipe(Schema.withDecodingDefaultType(Effect.sync(() => 15)))
          .pipe(Schema.annotateEncoded({ description: "Number of deals per page (1-50)" })),
        offset: CoercedNumber.check(Schema.isInt())
          .check(Schema.isGreaterThanOrEqualTo(0))
          .pipe(Schema.withDecodingDefaultType(Effect.sync(() => 0)))
          .pipe(
            Schema.annotateEncoded({
              description: "Deals to skip; pass the nextOffset from the previous page",
            }),
          ),
      }),
    },
    ({ storeId, limit, offset }, requestContext) =>
      Effect.gen(function* () {
        // Always load the shared cache entry (item flags and meal planning read
        // it too); `limit` only trims what is shown.
        const { data, cacheState } = yield* loadWeeklyDeals({
          storeId,
          ...WEEKLY_DEALS_FETCH,
          signal: requestContext.signal,
        });

        return formatWeeklyDealsToolResponse(data, cacheState, {
          limit,
          offset,
        });
      }),
  );
}

function formatDealsPage(offset: number, shown: number, total: number) {
  if (shown === total) {
    return "";
  }

  const end = offset + shown;

  if (shown === 0) {
    return `\nNo deals at offset ${offset}; there are ${total}.`;
  }

  return end < total
    ? `\nDeals ${offset + 1}-${end} of ${total}. More: nextOffset=${end}`
    : `\nDeals ${offset + 1}-${end} of ${total} (last page).`;
}

export function formatWeeklyDealsToolResponse(
  result: QfcDealsApiResponse,
  cacheState: "miss" | "fresh" | "stale",
  page: WeeklyDealsPage = {
    limit: WEEKLY_DEALS_FETCH.limit,
    offset: 0,
  },
) {
  const validFrom =
    result.printCircular?.eventStartDate ??
    result.shoppableCircular?.eventStartDate ??
    result.deals.find((d) => d.validFrom)?.validFrom;

  const validTill =
    result.printCircular?.eventEndDate ??
    result.shoppableCircular?.eventEndDate ??
    result.deals.find((d) => d.validTill)?.validTill;

  // Sort before paging, so the first page holds the food rather than the front-page drinks.
  const deals = sortDealsByCategory(result.deals)
    .slice(page.offset, page.offset + page.limit)
    .map((deal) => ({
      title: deal.title,
      details: deal.details,
      price: deal.price,
      savings: deal.savings,
      validFrom: deal.validFrom,
      validTill: deal.validTill,
      category: deal.category,
    }));

  const total = result.deals.length;
  const end = page.offset + deals.length;

  return {
    content: [
      {
        type: "text" as const,
        text:
          formatWeeklyDealsMarkdown(
            deals,
            validFrom,
            validTill,
            formatWeeklyDealWarnings(result.warnings),
          ) + formatDealsPage(page.offset, deals.length, total),
      },
    ],
    ...appResult("get_weekly_deals", {
      deals,
      total,
      nextOffset: deals.length > 0 && end < total ? end : undefined,
      validFrom,
      validTill,
      cache: { state: cacheState },
      warnings: formatWeeklyDealAppWarnings(result.warnings),
      storeId: result.locationId,
    }),
  };
}

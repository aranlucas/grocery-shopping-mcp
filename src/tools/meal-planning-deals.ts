import { Effect } from "effect";
import type { QfcDealsApiResponse } from "../services/weekly-deals/schema.js";
import type { WeeklyDealsLoader } from "../services/weekly-deals/service.js";

import { formatWeeklyDealWarnings } from "../services/weekly-deals/format.js";
import { selectDeals } from "../services/weekly-deals/paging.js";
import { RETAILER_TEXT_NOTICE } from "../utils/format-response.js";
import { REQUEST_TIMEOUT_MS } from "../utils/request-timeout.js";

const MEAL_PLANNING_PAGE = { offset: 0, limit: 10 };

/** Optional context: a deal outage must not discard the shopper's pantry context. */
export function getMealPlanningDeals(
  loadWeeklyDeals: WeeklyDealsLoader,
  storeId?: string,
): Effect.Effect<string> {
  return loadWeeklyDeals({
    storeId,
    page: MEAL_PLANNING_PAGE,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).pipe(
    Effect.match({
      onSuccess: ({ data, cacheState }) => formatMealPlanningDeals(data, cacheState),
      onFailure: (error) => {
        console.warn("Weekly deals were left out of the shopping profile:", error);

        return `\nWeekly deals unavailable: ${error.message}\nContinue with pantry context; use get_weekly_deals to retry.`;
      },
    }),
  );
}

function formatMealPlanningDeals(
  data: QfcDealsApiResponse,
  cacheState: "miss" | "fresh" | "stale",
) {
  const { deals, total } = selectDeals(data, MEAL_PLANNING_PAGE);

  const parts = [
    `\nWeekly deals (QFC/Kroger): storeId=${data.locationId} | cache=${cacheState}`,
    `Showing ${deals.length} of ${total} offers. Sale items are not in the pantry; confirm exact products and prices with search_products before create_shopping_list.`,
  ];

  for (const warning of formatWeeklyDealWarnings(data.warnings)) {
    parts.push(`Warning: ${warning}`);
  }

  if (deals.length === 0) {
    parts.push("No weekly offers found. Plan from pantry and regular-price ingredients.");
  }

  if (deals.length > 0) {
    parts.push(RETAILER_TEXT_NOTICE);
  }

  for (const deal of deals) {
    const circular = deal.source === "print" ? data.printCircular : data.shoppableCircular;

    const validFrom = deal.validFrom ?? circular?.eventStartDate;
    const validTill = deal.validTill ?? circular?.eventEndDate;

    const fields = [
      deal.title,
      deal.details,
      deal.price,
      deal.savings,
      deal.loyalty,
      deal.disclaimer,
      validFrom ? `from ${validFrom}` : undefined,
      validTill ? `until ${validTill}` : undefined,
    ];

    parts.push(`- ${fields.filter(Boolean).join(" | ")}`);
  }

  if (total > deals.length) {
    parts.push("Use get_weekly_deals for more offers; its category input lists one department.");
  }

  return parts.join("\n");
}

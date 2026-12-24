import { Effect } from "effect";
import { getCachedWeeklyDealsForFlags } from "../services/weekly-deals/service.js";
/**
 * Best-effort pantry/deal annotations shared by `shop_for_items` and
 * `create_shopping_list`: a short " | in pantry" / " | related ad: X" suffix
 * per line, saving the model a separate `get_shopping_profile` or
 * `get_weekly_deals` call. Both flags are best-effort — any storage or cache
 * error yields no flag, never a failed tool call.
 */
import type { Deal } from "../utils/deal-match.js";
import type { PantryItem } from "../domain/shopping.js";
import type { PantryStore } from "../utils/shopping-store.js";

import type { WeeklyDealsCache } from "../services/weekly-deals/cache.js";
import { findDealForItem } from "../utils/deal-match.js";

type PantryReader = Pick<PantryStore, "getAll">;

/** Best-effort pantry fetch: any storage failure or defect yields an empty list. */
export function getPantryForFlags(pantry: PantryReader): Effect.Effect<PantryItem[]> {
  return pantry.getAll().pipe(Effect.catchCause(() => Effect.succeed([])));
}

/** Starts a flag that quotes the ad. */
export const RELATED_AD = "related ad: ";

/**
 * Best-effort weekly-deals lookup for line-item flags. Reads the KV cache
 * `get_weekly_deals` populates
 * ONLY — this never fetches the QFC circular inline. Returns an empty list
 * (no flags, no failure) when the cache is cold, its ad has ended, or it is
 * corrupted. A deal whose price has not been read yet is named without one.
 */
export function getDealsForFlags(
  weeklyDealsCache: WeeklyDealsCache,
  locationId: string | undefined,
): Effect.Effect<Deal[]> {
  return getCachedWeeklyDealsForFlags(weeklyDealsCache, { locationId }).pipe(
    Effect.map((cached) => cached?.deals ?? []),
    Effect.catchCause(() => Effect.succeed([])),
  );
}

export function pantryFlagLabel(requestedName: string, pantry: PantryItem[]): string | undefined {
  const lower = requestedName.toLowerCase().trim();

  if (!lower) {
    return undefined;
  }

  const inPantry = pantry.some((item) => {
    const itemLower = item.productName.toLowerCase();

    return itemLower.includes(lower) || lower.includes(itemLower);
  });

  return inPantry ? "in pantry" : undefined;
}

export function dealFlagLabel(requestedName: string, deals: Deal[]): string | undefined {
  const deal = findDealForItem(requestedName, deals);

  if (!deal) {
    return undefined;
  }

  // Names the ad item: a loose title match must not read as this product's price.
  return `${RELATED_AD}${[deal.title, deal.price].filter(Boolean).join(", ")}`;
}

export function itemFlagLabels(
  requestedName: string,
  pantry: PantryItem[],
  deals: Deal[],
): string[] {
  const labels: string[] = [];
  const pantryLabel = pantryFlagLabel(requestedName, pantry);

  if (pantryLabel) {
    labels.push(pantryLabel);
  }

  const dealLabel = dealFlagLabel(requestedName, deals);

  if (dealLabel) {
    labels.push(dealLabel);
  }

  return labels;
}

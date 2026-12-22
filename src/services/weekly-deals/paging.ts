import type { DealCategory } from "../../utils/deal-category.js";
import type { NormalizedWeeklyDeal, QfcDealsApiResponse } from "./schema.js";

import { sortDealsByCategory } from "../../utils/deal-category.js";
import { currentDealFilter } from "./current-deals.js";

/**
 * `offset` is a position in the whole listed ad, including offers that are over.
 * An offer that ends between two pages therefore never moves the ones after it.
 */
export type DealsPage = { offset: number; limit: number; category?: DealCategory };

type ListedDeal = ReturnType<typeof sortDealsByCategory<NormalizedWeeklyDeal>>[number];

type SelectedDeals = {
  deals: ListedDeal[];
  /** Current offers in the ad, or in the page's category. */
  total: number;
  nextOffset?: number;
  /** The page stops at an unpriced offer. One whose read failed is listed without waiting for it. */
  needsPrices: boolean;
};

/** Its price has not been read, or reading it failed. */
export function isUnread(deal: NormalizedWeeklyDeal): boolean {
  return deal.offerGroupId !== undefined && deal.readAt === undefined;
}

/** Its price has not been tried yet. */
export function isUnpriced(deal: NormalizedWeeklyDeal): boolean {
  return isUnread(deal) && deal.price === undefined;
}

/** The deals a page counts through: food first, or one category. */
function listedDeals(deals: NormalizedWeeklyDeal[], category?: DealCategory): ListedDeal[] {
  const sorted = sortDealsByCategory(deals);

  return category ? sorted.filter((deal) => deal.category === category) : sorted;
}

/** The page's current deals. It ends early at an unpriced offer, which starts the next page. */
export function selectDeals(
  data: QfcDealsApiResponse,
  { offset, limit, category }: DealsPage,
): SelectedDeals {
  const listed = listedDeals(data.deals, category);
  const isCurrent = currentDealFilter(data);
  const deals: ListedDeal[] = [];
  let next = offset;
  let stopped = false;

  while (next < listed.length && deals.length < limit && !stopped) {
    const deal = listed[next];

    const current = isCurrent(deal);
    stopped = current && isUnpriced(deal);

    if (current && !stopped) {
      deals.push(deal);
    }

    next += stopped ? 0 : 1;
  }

  return {
    deals,
    total: listed.filter(isCurrent).length,
    nextOffset: listed.slice(next).some(isCurrent) ? next : undefined,
    needsPrices: stopped,
  };
}

/**
 * Orders offers for reading: unread ones from the requested page onwards, then
 * the other unread ones, then the prices read longest ago.
 */
export function readingOrder(
  deals: NormalizedWeeklyDeal[],
  page: DealsPage,
): NormalizedWeeklyDeal[] {
  const wanted = new Set(
    listedDeals(deals, page.category)
      .slice(page.offset)
      .map((deal) => deal.id),
  );

  const rank = (deal: NormalizedWeeklyDeal) => deal.readAt ?? (wanted.has(deal.id) ? -1 : 0);

  return listedDeals(deals).toSorted((a, b) => rank(a) - rank(b));
}

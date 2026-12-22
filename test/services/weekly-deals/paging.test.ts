import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { NormalizedWeeklyDeal, QfcDealsApiResponse } from "@/services/weekly-deals/schema.js";
import { selectDeals } from "@/services/weekly-deals/paging.js";

function offer(id: string, fields: Partial<NormalizedWeeklyDeal> = {}): NormalizedWeeklyDeal {
  return {
    id,
    title: `Offer ${id}`,
    source: "print",
    offerGroupId: `group-${id}`,
    price: "$1",
    readAt: 1,
    ...fields,
  };
}

function ad(...deals: NormalizedWeeklyDeal[]): QfcDealsApiResponse {
  return {
    sourceMode: "print_fallback",
    locationId: "70500847",
    divisionCode: "705",
    warnings: [],
    deals,
  };
}

const ids = (deals: readonly NormalizedWeeklyDeal[]) => deals.map((deal) => deal.id);

describe("selectDeals", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-24T20:00:00Z"), toFake: ["Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not skip an offer when an earlier one ends between two pages", () => {
    const data = ad(offer("a", { validTill: "2026-12-24" }), offer("b"), offer("c"));
    const first = selectDeals(data, { offset: 0, limit: 1 });
    expect(ids(first.deals)).toEqual(["a"]);

    vi.setSystemTime(new Date("2026-12-25T20:00:00Z"));

    expect(ids(selectDeals(data, { offset: first.nextOffset ?? 0, limit: 1 }).deals)).toEqual([
      "b",
    ]);
  });

  it("fills a page past offers that are over, and counts only current ones", () => {
    const over = { validTill: "2026-12-20" };
    const data = ad(offer("a", over), offer("b"), offer("c", over), offer("d"), offer("e", over));
    const page = selectDeals(data, { offset: 0, limit: 2 });

    expect(ids(page.deals)).toEqual(["b", "d"]);
    expect(page.total).toBe(2);
    expect(page.nextOffset).toBeUndefined();
  });

  it("moves past an offer whose price could not be read instead of waiting for it", () => {
    const failed = offer("a", { price: "See print ad", readAt: undefined });
    const page = selectDeals(ad(failed, offer("b")), { offset: 0, limit: 1 });

    expect(ids(page.deals)).toEqual(["a"]);
    expect(page).toMatchObject({ nextOffset: 1, needsPrices: false });
  });
});

import type { NormalizedWeeklyDeal, QfcDealsApiResponse } from "./schema.js";

const STORE_TIME_ZONE = "America/Los_Angeles";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date at the store as YYYY-MM-DD, comparable with the ad's date-only bounds. */
function storeDate(now: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function hasStarted(validFrom: string | undefined, now: number, today: string): boolean {
  if (!validFrom) {
    return true;
  }

  return DATE_ONLY.test(validFrom) ? validFrom <= today : !(Date.parse(validFrom) > now);
}

function hasEnded(validTill: string | undefined, now: number, today: string): boolean {
  if (!validTill) {
    return false;
  }

  // A date-only end includes that whole day at the store.
  return DATE_ONLY.test(validTill) ? validTill < today : Date.parse(validTill) < now;
}

/**
 * Tells which offers can be bought now. Offers in one ad end on different days,
 * so a cached ad that is still running can hold offers that are over.
 */
export function currentDealFilter(
  data: Pick<QfcDealsApiResponse, "printCircular">,
  now: number = Date.now(),
): (deal: NormalizedWeeklyDeal) => boolean {
  const today = storeDate(now, data.printCircular?.timezone ?? STORE_TIME_ZONE);

  return (deal) => hasStarted(deal.validFrom, now, today) && !hasEnded(deal.validTill, now, today);
}

import type { WeeklyDealWarning } from "./schema.js";

function detail(warning: WeeklyDealWarning, key: string): string | number | boolean | undefined {
  return warning.details?.[key];
}

function detailText(warning: WeeklyDealWarning, key: string): string {
  const value = detail(warning, key);

  return value === undefined ? "unknown error" : String(value);
}

export function formatWeeklyDealWarning(warning: WeeklyDealWarning): string {
  switch (warning.code) {
    case "legacy":
      return String(detail(warning, "message") ?? "Weekly deals warning.");
    case "circular_fetch_failed":
      return `Unable to fetch weekly circulars for date context: ${detailText(warning, "error")}`;
    case "print_ad_failed":
      return `Print-ad parsing failed; falling back to search API. (${detailText(warning, "error")})`;
    case "print_ad_partial":
      return `Print-ad data is partial; ${String(detail(warning, "failedPages") ?? "?")} of ${String(detail(warning, "totalPages") ?? "?")} page(s) could not be read.`;
    case "print_ad_offers_partial":
      return `Print-ad offer details are partial; ${String(detail(warning, "failedOffers") ?? "?")} of ${String(detail(warning, "totalOffers") ?? "?")} offer(s) could not be read.`;
    case "search_partial":
      return `Weekly deal search was partial: ${String(detail(warning, "failedTerms") ?? "?")} of ${String(detail(warning, "totalTerms") ?? "?")} category searches failed.`;
    case "search_failed":
      return `Search API deal fetch also failed. (${detailText(warning, "error")})`;
    case "cache_served":
      return "Served from KV cache.";
    case "cache_refreshing":
      return "Served from KV cache; a refresh is running in the background.";
    case "cache_read_failed":
      return `KV cache read failed; live deals were fetched without trusting the cache. (${detailText(warning, "error")})`;
    case "live_refresh_partial":
      return "Live refresh was partial; results were not cached.";
    case "cache_write_failed":
      return `Cache write failed; live deals are still current for this response. (${detailText(warning, "error")})`;
    default: {
      const unexpected: never = warning.code;
      throw new Error(`Unknown weekly-deal warning: ${String(unexpected)}`);
    }
  }
}

export function formatWeeklyDealWarnings(warnings: WeeklyDealWarning[]): string[] {
  return warnings.map(formatWeeklyDealWarning);
}

export function formatWeeklyDealAppWarning(warning: WeeklyDealWarning): string | undefined {
  switch (warning.code) {
    case "cache_served":
    case "cache_refreshing":
      return undefined;
    case "cache_read_failed":
      return "Saved deals could not be loaded. Showing current results.";
    case "cache_write_failed":
      return "Current deals loaded, but could not be saved for later.";
    case "circular_fetch_failed":
    case "legacy":
    case "live_refresh_partial":
    case "print_ad_failed":
    case "print_ad_partial":
    case "print_ad_offers_partial":
    case "search_failed":
    case "search_partial":
      return formatWeeklyDealWarning(warning);
    default: {
      const unexpected: never = warning.code;
      throw new Error(`Unknown weekly-deal warning: ${String(unexpected)}`);
    }
  }
}

export function formatWeeklyDealAppWarnings(warnings: WeeklyDealWarning[]): string[] {
  return warnings.flatMap((warning) => {
    const formatted = formatWeeklyDealAppWarning(warning);

    return formatted === undefined ? [] : [formatted];
  });
}

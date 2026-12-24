/** Package sizes as the catalog prints them, for comparing one product's price with another's. */
type Measure = "weight" | "volume" | "count";

type PackageSize = { measure: Measure; amount: number };

type SizeUnit = { measure: Measure; perUnit: number };

/** Weight in ounces, volume in fluid ounces. A plain "oz" is a weight, so it never matches "fl oz". */
const UNITS = new Map<string, SizeUnit>([
  ["oz", { measure: "weight", perUnit: 1 }],
  ["lb", { measure: "weight", perUnit: 16 }],
  ["g", { measure: "weight", perUnit: 0.035_274 }],
  ["kg", { measure: "weight", perUnit: 35.274 }],
  ["fl oz", { measure: "volume", perUnit: 1 }],
  ["pt", { measure: "volume", perUnit: 16 }],
  ["qt", { measure: "volume", perUnit: 32 }],
  ["gal", { measure: "volume", perUnit: 128 }],
  ["ml", { measure: "volume", perUnit: 0.033_814 }],
  ["l", { measure: "volume", perUnit: 33.814 }],
  ["ct", { measure: "count", perUnit: 1 }],
]);

const UNIT_LABELS = { weight: "oz", volume: "fl oz", count: "ct" } as const;

/** A swap keeps the package count, so the packages must hold about as much as each other. */
const MAX_SIZE_RATIO = 4 / 3;

function normalizeSize(size: string | undefined): string {
  return (size ?? "").trim().toLowerCase().replaceAll(/\s+/g, " ");
}

/**
 * Reads a single measured amount. "each", a count of one and multipacks such as
 * "6 ct / 12 oz" return undefined: the first two say nothing about the size, and
 * the catalog does not say whether a multipack's weight is per unit or in total.
 */
function parsePackageSize(size: string | undefined): PackageSize | undefined {
  const match = /^(?:(\d+)\/)?(\d*\.?\d+) ?([a-z][a-z ]*?)\.?$/.exec(normalizeSize(size));
  const unit = match ? UNITS.get(match[3]) : undefined;

  if (!match || !unit) {
    return undefined;
  }

  const number = match[1] === undefined ? Number(match[2]) : Number(match[1]) / Number(match[2]);
  const amount = number * unit.perUnit;

  if (!Number.isFinite(amount) || amount <= 0 || (unit.measure === "count" && amount <= 1)) {
    return undefined;
  }

  return { measure: unit.measure, amount };
}

/** How many times as much `other` holds as `size`; undefined when the two cannot be compared. */
export function packageSizeRatio(
  size: string | undefined,
  other: string | undefined,
): number | undefined {
  const base = parsePackageSize(size);
  const compared = parsePackageSize(other);

  if (base && compared) {
    return base.measure === compared.measure ? compared.amount / base.amount : undefined;
  }

  // Two identical multipacks hold the same amount, whatever the label means.
  const label = normalizeSize(size);

  return /\d.*\/.*\d/.test(label) && label === normalizeSize(other) ? 1 : undefined;
}

export function isComparableRatio(ratio: number): boolean {
  return ratio <= MAX_SIZE_RATIO && ratio >= 1 / MAX_SIZE_RATIO;
}

/** For example "$0.031/fl oz". */
export function formatUnitPrice(
  price: number | undefined,
  size: string | undefined,
): string | undefined {
  const parsed = parsePackageSize(size);

  if (price === undefined || !parsed) {
    return undefined;
  }

  const perUnit = price / parsed.amount;

  return `$${perUnit.toFixed(perUnit < 1 ? 3 : 2)}/${UNIT_LABELS[parsed.measure]}`;
}

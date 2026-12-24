import { formatUnitPrice, isComparableRatio, packageSizeRatio } from "./package-size.js";
import type { StoredShoppingListItem } from "./shopping.js";

export const CHECK_STATUSES = [
  "not_sold",
  "out_of_stock",
  "not_offered",
  "price_up",
  "unknown",
  "needs_match",
  "available",
] as const;

/** Most urgent first; everything before "available" needs the shopper's attention. */
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export const SWAP_NOTES = [
  "none_similar",
  "size_unknown",
  "none_comparable",
  "none_cheaper",
  "search_failed",
  "not_searched",
] as const;

export type SwapNote = (typeof SWAP_NOTES)[number];

/** One product as the store sells it today, reduced to what a check needs. */
export type StoreProduct = {
  upc: string;
  name: string;
  brand?: string;
  size?: string;
  categories: readonly string[];
  price?: number;
  stock?: "high" | "low" | "out";
  /** Undefined when Kroger returned no store data for the product. */
  offer?: "requested" | "other" | "none";
};

export type SwapOption = {
  upc: string;
  name: string;
  size: string;
  price: number;
  unitPrice?: string;
  stock?: "high" | "low";
  /** Dollars saved at checkout for the item's package count; negative costs more. */
  saving?: number;
};

export type CheckedItem = {
  id: string;
  productName: string;
  upc?: string;
  quantity: number;
  notes?: string;
  status: CheckStatus;
  /** Missing when Kroger did not report a stock level. */
  stock?: "high" | "low";
  savedPrice?: number;
  currentPrice?: number;
  size?: string;
  unitPrice?: string;
  swaps: SwapOption[];
  swapNote?: SwapNote;
};

export type CheckTotals = {
  saved: number;
  savedCount: number;
  current: number;
  currentCount: number;
  /** Current minus saved, over only the items priced both times. */
  change: number;
  changeCount: number;
};

const MAX_SWAPS = 3;

function toCents(dollars: number): number {
  return Math.round(dollars * 100);
}

function statusOf(savedPrice: number | undefined, product: StoreProduct): CheckStatus {
  switch (product.offer) {
    case undefined:
      return "unknown";
    case "none":
      return "not_sold";
    case "other":
      return product.stock === "out" ? "out_of_stock" : "not_offered";
    case "requested":
      break;
  }

  if (product.stock === "out") {
    return "out_of_stock";
  }

  return savedPrice !== undefined &&
    product.price !== undefined &&
    toCents(product.price) > toCents(savedPrice)
    ? "price_up"
    : "available";
}

/** `product` is null when Kroger has no such product, and undefined when the lookup failed. */
export function checkItem(
  { id, productName, upc, quantity, notes, price }: StoredShoppingListItem,
  product: StoreProduct | null | undefined,
): CheckedItem {
  const item: CheckedItem = {
    id,
    productName,
    quantity,
    notes,
    savedPrice: price,
    status: "needs_match",
    swaps: [],
  };

  if (!upc) {
    return item;
  }

  if (!product) {
    return { ...item, upc, status: product === null ? "not_sold" : "unknown" };
  }

  return {
    ...item,
    upc,
    status: statusOf(price, product),
    stock: product.stock === "out" || !product.offer ? undefined : product.stock,
    currentPrice: product.price,
    size: product.size,
    unitPrice: formatUnitPrice(product.price, product.size),
  };
}

export function wantsSwap(item: CheckedItem): boolean {
  return ["not_sold", "out_of_stock", "not_offered", "price_up"].includes(item.status);
}

type PricedItem = Pick<CheckedItem, "savedPrice" | "currentPrice" | "quantity">;

export function checkTotals(items: ReadonlyArray<PricedItem>): CheckTotals {
  const totals = {
    saved: 0,
    savedCount: 0,
    current: 0,
    currentCount: 0,
    change: 0,
    changeCount: 0,
  };

  for (const { savedPrice, currentPrice, quantity } of items) {
    if (savedPrice !== undefined) {
      totals.saved += savedPrice * quantity;
      totals.savedCount += 1;
    }

    if (currentPrice !== undefined) {
      totals.current += currentPrice * quantity;
      totals.currentCount += 1;
    }

    if (savedPrice !== undefined && currentPrice !== undefined) {
      totals.change += (currentPrice - savedPrice) * quantity;
      totals.changeCount += 1;
    }
  }

  return {
    ...totals,
    saved: toCents(totals.saved) / 100,
    current: toCents(totals.current) / 100,
    change: toCents(totals.change) / 100,
  };
}

/** Package words and filler that do not say what the product is. */
const FILLER = new Set(
  "a and bag bottle box can carton each family for fresh gallon grade half in jar jug of original pack package size tub value with".split(
    " ",
  ),
);

/** A dietary promise the replacement has to keep. */
const KEPT_CLAIMS = ["organic", "gluten", "kosher", "halal", "free", "keto", "sodium"];

/** One of these on only one side means a different product, not another brand of the same one. */
const DISTINCT_CLAIMS = [
  "decaf",
  "diet",
  "frozen",
  "lactose",
  "nonfat",
  "sugar",
  "unsalted",
  "unsweetened",
  "vegan",
  "zero",
];

type NamedProduct = Pick<StoreProduct, "name" | "brand"> &
  Partial<Pick<StoreProduct, "categories">>;

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\d%]+/gu) ?? [];
}

function kindWords({ name, brand = "" }: NamedProduct): string[] {
  const brandWords = new Set(words(brand));

  return words(name).filter(
    (word) => !brandWords.has(word) && !FILLER.has(word) && /[\p{L}%]/u.test(word),
  );
}

/** A search phrase for the same kind of product from any brand; undefined when the name has none. */
export function swapSearchTerm(product: NamedProduct): string | undefined {
  const kind = kindWords(product);

  if (kind.length === 0) {
    return undefined;
  }

  // "Simple Truth Organic" carries its claim in the brand.
  const claims = words(product.name).filter(
    (word) => KEPT_CLAIMS.includes(word) && !kind.includes(word),
  );

  return [...new Set([...claims, ...kind])].join(" ");
}

function stem(word: string): string {
  return word.replace(/(?<=\p{L}{3})s$/u, "");
}

/** The kind words two names must share, as a Sorensen-Dice score. */
const MIN_NAME_OVERLAP = 0.6;

function isSameKind(product: NamedProduct, other: StoreProduct) {
  const categories = product.categories ?? [];

  if (
    categories.length > 0 &&
    other.categories.length > 0 &&
    !categories.some((category) => other.categories.includes(category))
  ) {
    return false;
  }

  const claims = new Set(words(product.name));
  const otherClaims = new Set(words(other.name));

  if (
    KEPT_CLAIMS.some((claim) => claims.has(claim) && !otherClaims.has(claim)) ||
    DISTINCT_CLAIMS.some((claim) => claims.has(claim) !== otherClaims.has(claim))
  ) {
    return false;
  }

  const kind = new Set(kindWords(product).map(stem));
  const otherKind = new Set(kindWords(other).map(stem));
  const shared = [...kind].filter((word) => otherKind.has(word)).length;

  return shared > 0 && (2 * shared) / (kind.size + otherKind.size) >= MIN_NAME_OVERLAP;
}

type SwapResult = Pick<CheckedItem, "swaps" | "swapNote">;

/**
 * Up to three replacements for one item, cheapest for the same amount first.
 * A replacement for a pricier item must cost less both per unit and at checkout.
 */
export function findSwaps(
  item: CheckedItem,
  product: NamedProduct,
  candidates: readonly StoreProduct[],
  listUpcs: ReadonlySet<string>,
): SwapResult {
  const similar = candidates.filter(
    (candidate) =>
      !listUpcs.has(candidate.upc) &&
      candidate.offer === "requested" &&
      candidate.stock !== "out" &&
      candidate.price !== undefined &&
      isSameKind(product, candidate),
  );

  if (similar.length === 0) {
    return { swaps: [], swapNote: "none_similar" };
  }

  const measured = similar.flatMap(({ upc, name, size, price, stock }) => {
    const ratio = packageSizeRatio(item.size, size);

    return ratio === undefined || size === undefined || price === undefined || stock === "out"
      ? []
      : [{ ratio, sameAmountPrice: price / ratio, upc, name, size, price, stock }];
  });

  if (measured.length === 0) {
    return { swaps: [], swapNote: "size_unknown" };
  }

  const comparable = measured.filter(({ ratio }) => isComparableRatio(ratio));

  if (comparable.length === 0) {
    return { swaps: [], swapNote: "none_comparable" };
  }

  const { currentPrice } = item;

  const offered =
    item.status === "price_up" && currentPrice !== undefined
      ? comparable.filter(
          ({ price, sameAmountPrice }) =>
            toCents(price) < toCents(currentPrice) && sameAmountPrice < currentPrice,
        )
      : comparable;

  if (offered.length === 0) {
    return { swaps: [], swapNote: "none_cheaper" };
  }

  const reference = currentPrice ?? item.savedPrice;

  return {
    swaps: offered
      .toSorted((a, b) => a.sameAmountPrice - b.sameAmountPrice)
      .slice(0, MAX_SWAPS)
      .map(({ upc, name, size, price, stock }) => ({
        upc,
        name,
        size,
        price,
        stock,
        unitPrice: formatUnitPrice(price, size),
        saving:
          reference === undefined ? undefined : toCents((reference - price) * item.quantity) / 100,
      })),
  };
}

/** Why an item that needs a swap has none. */
export function swapNoteText(note: SwapNote, size: string | undefined): string {
  switch (note) {
    case "none_similar":
      return "No similar product was found at this store.";
    case "size_unknown":
      return size
        ? `Sizes can't be compared (this one is "${size}"), so no swap is suggested.`
        : "Kroger gives no size for this product, so sizes can't be compared and no swap is suggested.";
    case "none_comparable":
      return "Similar products come only in much larger or smaller packages.";
    case "none_cheaper":
      return "No comparable product is cheaper.";
    case "search_failed":
      return "The search for swaps failed. Check again shortly.";
    case "not_searched":
      return "Swaps were not searched for this item; one check covers 10 items.";
  }
}

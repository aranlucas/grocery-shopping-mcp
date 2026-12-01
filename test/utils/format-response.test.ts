import { describe, expect, it } from "vitest";

import type { components as LocationComponents } from "@/services/kroger/location.js";
import type { components as ProductComponents } from "@/services/kroger/product.js";
import type { ProductSearchResult } from "@/services/kroger/search.js";
import type { ProductData } from "@/app-results.js";
import type {
  EquipmentItem,
  PantryItem,
  PreferredLocation,
  ShoppingListItem,
} from "@/domain/shopping.js";

import { apiError } from "@/errors.js";

import {
  formatEquipmentItemCompact,
  formatEquipmentListCompact,
  formatPantryItemCompact,
  formatPantryListCompact,
  formatPreferredLocationCompact,
  formatProductLine,
  formatProductSearchMarkdown,
  formatShoppingListItemCompact,
  formatStoreDetailMarkdown,
  formatStoreLineMarkdown,
  formatStoreListMarkdown,
  formatWeeklyDealsMarkdown,
} from "@/utils/format-response.js";

type Product = ProductComponents["schemas"]["products.productModel"];

type Location = LocationComponents["schemas"]["locations.location"];

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    upc: "0001111041700",
    description: "Kroger 2% Reduced Fat Milk",
    brand: "Kroger",
    aisleLocations: [{ description: "Dairy", number: "21" }],
    items: [
      {
        size: "1 gal",
        price: { regular: 3.49, promo: 2.99 },
        fulfillment: {
          curbside: true,
          instore: true,
          delivery: false,
          shiptohome: false,
        },
      },
    ],
    ...overrides,
  };
}

function makeLocation(overrides: Partial<Location> = {}): Location {
  return {
    locationId: "70500034",
    name: "QFC Broadway",
    chain: "QFC",
    address: {
      addressLine1: "417 Broadway E",
      city: "Seattle",
      state: "WA",
      zipCode: "98102",
    },
    phone: "206-555-1234",
    ...overrides,
  };
}

// ----- Pantry Item Compact -----

describe("formatPantryItemCompact", () => {
  it("formats item with no expiry as 'Name xQty'", () => {
    const item: PantryItem = {
      productName: "Milk",
      quantity: 1,
      addedAt: "2025-01-15T00:00:00Z",
    };

    expect(formatPantryItemCompact(item)).toBe("Milk x1");
  });

  it("shows expired indicator for past expiry dates", () => {
    const item: PantryItem = {
      productName: "Eggs",
      quantity: 12,
      addedAt: "2025-01-01T00:00:00Z",
      expiresAt: "2020-01-01T00:00:00Z",
    };

    const result = formatPantryItemCompact(item);
    expect(result).toContain("❌EXPIRED");
  });

  it("shows TODAY indicator when item expires today (daysUntil === 0)", () => {
    // 12 hours from now → Math.floor(0.5 days) = 0
    const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();

    const item: PantryItem = {
      productName: "Yogurt",
      quantity: 2,
      addedAt: new Date().toISOString(),
      expiresAt,
    };

    const result = formatPantryItemCompact(item);
    expect(result).toContain("⚠️TODAY");
  });

  it("shows day count warning when item expires within 1-3 days", () => {
    // 2.5 days from now → Math.floor(2.5) = 2
    const expiresAt = new Date(Date.now() + 2.5 * 24 * 60 * 60 * 1000).toISOString();

    const item: PantryItem = {
      productName: "Cheese",
      quantity: 1,
      addedAt: new Date().toISOString(),
      expiresAt,
    };

    const result = formatPantryItemCompact(item);
    expect(result).toContain("⚠️2d");
  });

  it("shows plain locale date string when item expires more than 3 days away", () => {
    const futureMs = Date.now() + 5 * 24 * 60 * 60 * 1000;
    const expiresAt = new Date(futureMs).toISOString();
    const expectedDate = new Date(futureMs).toLocaleDateString();

    const item: PantryItem = {
      productName: "Flour",
      quantity: 2,
      addedAt: new Date().toISOString(),
      expiresAt,
    };

    const result = formatPantryItemCompact(item);
    expect(result).toBe(`Flour x2 | ${expectedDate}`);
  });
});

// ----- Pantry List Compact -----

describe("formatPantryListCompact", () => {
  it("returns empty message for empty pantry", () => {
    expect(formatPantryListCompact([])).toBe("Pantry empty.");
  });

  it("formats non-empty list as numbered items", () => {
    const items: PantryItem[] = [
      { productName: "Milk", quantity: 1, addedAt: "2025-01-15T00:00:00Z" },
      { productName: "Eggs", quantity: 12, addedAt: "2025-01-15T00:00:00Z" },
    ];

    const result = formatPantryListCompact(items);
    expect(result).toContain("1. Milk x1");
    expect(result).toContain("2. Eggs x12");
  });
});

// ----- Equipment Item Compact -----

describe("formatEquipmentItemCompact", () => {
  it("formats equipment with category as 'Name | Category'", () => {
    const item: EquipmentItem = {
      equipmentName: "Oven",
      category: "Cooking",
      addedAt: "2025-01-01T00:00:00Z",
    };

    expect(formatEquipmentItemCompact(item)).toBe("Oven | Cooking");
  });

  it("formats equipment without category as just the name", () => {
    const item: EquipmentItem = {
      equipmentName: "Knife",
      addedAt: "2025-01-01T00:00:00Z",
    };

    expect(formatEquipmentItemCompact(item)).toBe("Knife");
  });
});

// ----- Equipment List Compact -----

describe("formatEquipmentListCompact", () => {
  it("returns empty message for no equipment", () => {
    expect(formatEquipmentListCompact([])).toBe("Equipment list empty.");
  });

  it("formats non-empty equipment list as numbered items", () => {
    const items: EquipmentItem[] = [
      {
        equipmentName: "Oven",
        category: "Cooking",
        addedAt: "2025-01-01T00:00:00Z",
      },
      { equipmentName: "Knife", addedAt: "2025-01-01T00:00:00Z" },
    ];

    const result = formatEquipmentListCompact(items);
    expect(result).toContain("1. Oven | Cooking");
    expect(result).toContain("2. Knife");
  });
});

// ----- Preferred Location Compact -----

describe("formatPreferredLocationCompact", () => {
  it("formats as 'Name (Chain) | Address | LocationId'", () => {
    const location: PreferredLocation = {
      locationId: "70500847",
      locationName: "QFC #815",
      address: "100 Main St",
      chain: "QFC",
      setAt: "2025-01-01T00:00:00Z",
    };

    expect(formatPreferredLocationCompact(location)).toBe(
      "QFC #815 (QFC) | 100 Main St | 70500847",
    );
  });
});

// ----- Shopping List Item Compact -----

describe("formatShoppingListItemCompact", () => {
  it("formats item without UPC or notes as 'Name xQty'", () => {
    const item: ShoppingListItem = {
      productName: "Butter",
      quantity: 1,
    };

    expect(formatShoppingListItemCompact(item)).toBe("Butter x1");
  });

  it("formats a Kroger UPC", () => {
    const item: ShoppingListItem = {
      productName: "Eggs",
      quantity: 12,
      upc: "0001111042010",
      notes: "large",
    };

    expect(formatShoppingListItemCompact(item)).toBe("Eggs x12 | upc=0001111042010 | large");
  });
});

// ----- Markdown formatters (model-facing content) -----

function productData(overrides: Partial<ProductData> = {}): ProductData {
  return {
    upc: "0001111041700",
    name: "Kroger 2% Reduced Fat Milk",
    brand: "Kroger",
    size: "1 gal",
    price: 2.99,
    regularPrice: 3.49,
    available: true,
    pickup: true,
    ...overrides,
  };
}

describe("formatProductLine", () => {
  it("labels the product with its UPC and omits location by default", () => {
    const line = formatProductLine(productData());
    expect(line).toBe(
      "- upc=0001111041700 | Kroger 2% Reduced Fat Milk | Kroger | 1 gal | $2.99 (was $3.49) | pickup: yes",
    );
  });

  it("omits the 'was' price when there is no promo", () => {
    const line = formatProductLine(productData({ price: 3.49, regularPrice: undefined }));

    expect(line).toContain("$3.49");
    expect(line).not.toContain("was");
  });

  it("shows pickup: no when the item is not available for pickup", () => {
    const line = formatProductLine(productData({ pickup: false }));
    expect(line).toContain("pickup: no");
  });

  it("marks an unavailable item", () => {
    const line = formatProductLine(productData({ available: false }));
    expect(line).toContain("out of stock");
  });
});

describe("formatProductSearchMarkdown", () => {
  it("renders a label and product lines per search term", () => {
    const results: ProductSearchResult[] = [
      {
        requestId: "term_0",
        term: "milk",
        products: [makeProduct()],
        status: "success",
      },
    ];

    const text = formatProductSearchMarkdown(results);
    expect(text).toContain("milk:\n");
    expect(text).not.toContain("## ");
    expect(text).toContain("upc=0001111041700");
    expect(text).not.toContain("location:");
  });

  it("preserves an empty successful result", () => {
    const text = formatProductSearchMarkdown([
      {
        requestId: "term_0",
        term: "unobtainium",
        products: [],
        status: "success",
      },
    ]);

    expect(text).toContain("unobtainium:");
    expect(text).toContain("No Kroger results.");
  });

  it("preserves a failed result and its recovery guidance", () => {
    const text = formatProductSearchMarkdown([
      {
        requestId: "term_0",
        term: "eggs",
        status: "failed",
        error: apiError("Unavailable"),
      },
    ]);

    expect(text).toContain("Kroger search failed for this term.");
    expect(text).toContain("Unavailable");
  });
});

describe("formatStoreLineMarkdown / formatStoreListMarkdown", () => {
  it("formats storeId, name, address, and phone", () => {
    const line = formatStoreLineMarkdown(makeLocation());
    expect(line).toBe(
      "- storeId=70500034 | QFC Broadway | 417 Broadway E, Seattle WA 98102 | phone 206-555-1234",
    );
  });

  it("returns 'No stores found.' for an empty list", () => {
    expect(formatStoreListMarkdown([])).toBe("No stores found.");
  });

  it("formats one line per store", () => {
    const text = formatStoreListMarkdown([
      makeLocation(),
      makeLocation({ locationId: "70500099" }),
    ]);

    expect(text).toContain("storeId=70500034");
    expect(text).toContain("storeId=70500099");
  });
});

describe("formatStoreDetailMarkdown", () => {
  it("includes the store line plus hours when hours are present", () => {
    const text = formatStoreDetailMarkdown(
      makeLocation({
        hours: {
          timezone: "America/Los_Angeles",
          monday: { open: "07:00", close: "22:00" },
        },
      }),
    );

    expect(text).toContain("storeId=70500034");
    expect(text).toContain("hours:");
    expect(text).toContain("monday: 07:00-22:00");
  });

  it("omits the hours block when no hours are present", () => {
    const text = formatStoreDetailMarkdown(makeLocation());
    expect(text).not.toContain("hours:");
  });
});

describe("formatWeeklyDealsMarkdown", () => {
  it("includes a validity header and dealCount when both dates are present", () => {
    const text = formatWeeklyDealsMarkdown(
      [
        {
          title: "Ground Beef",
          details: "80% Lean",
          price: "$3.99/lb",
          savings: "Save $2.00",
          category: "Meat & Seafood",
        },
      ],
      "2026-06-25",
      "2026-07-01",
    );

    expect(text).toContain("Deals valid 2026-06-25 to 2026-07-01. dealCount: 1");
    expect(text).toContain("- Ground Beef | 80% Lean | $3.99/lb | Save $2.00");
  });

  it("includes warnings when present", () => {
    const text = formatWeeklyDealsMarkdown([], undefined, undefined, ["Live refresh failed"]);

    expect(text).toContain("warnings: Live refresh failed");
  });

  it("handles an empty deals array", () => {
    const text = formatWeeklyDealsMarkdown([]);
    expect(text).toBe("dealCount: 0");
  });

  it("groups consecutive deals under a category label, without repeating it", () => {
    const text = formatWeeklyDealsMarkdown([
      { title: "Flank Steaks", price: "$6.99/lb", category: "Meat & Seafood" },
      { title: "Ground Beef", price: "$4.99/lb", category: "Meat & Seafood" },
      { title: "Zucchini", price: "$1.99", category: "Produce" },
    ]);

    const lines = text.split("\n");
    expect(lines).toEqual([
      "dealCount: 3",
      "Meat & Seafood:",
      "- Flank Steaks | $6.99/lb",
      "- Ground Beef | $4.99/lb",
      "Produce:",
      "- Zucchini | $1.99",
    ]);
  });
});

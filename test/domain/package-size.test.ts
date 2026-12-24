import { describe, expect, it } from "vitest";

import { formatUnitPrice, packageSizeRatio } from "@/domain/package-size.js";

describe("package sizes", () => {
  it.each([
    ["1 gal", "128 fl oz", 1],
    ["1/2 gal", "64 fl oz", 1],
    ["1 lb", "16 oz", 1],
    ["12 ct", "18 CT", 1.5],
    ["6 ct / 12 fl oz", "6 ct / 12 fl oz", 1],
  ])("compares %s with %s", (size, other, ratio) => {
    expect(packageSizeRatio(size, other)).toBeCloseTo(ratio, 3);
  });

  it("compares metric with US sizes", () => {
    // 2 L is 67.628 US fluid ounces.
    expect(packageSizeRatio("2 l", "67.628 fl oz")).toBeCloseTo(1, 3);
  });

  it.each([
    ["weight with volume", "16 oz", "16 fl oz"],
    ["a count that says nothing about size", "1 each", "1 each"],
    ["one item of unknown size", "1 ct", "1 ct"],
    ["a multipack whose weight may be per unit or total", "10 ct / 7 oz", "7 oz"],
    ["a missing size", undefined, "7 oz"],
    ["a zero size", "0 oz", "7 oz"],
  ])("does not compare %s", (_case, size, other) => {
    expect(packageSizeRatio(size, other)).toBeUndefined();
  });

  it("prices a gallon per fluid ounce", () => {
    expect(formatUnitPrice(3.84, "1 gal")).toBe("$0.030/fl oz");
  });
});

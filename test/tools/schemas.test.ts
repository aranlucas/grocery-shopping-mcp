import { Result, Schema } from "effect";
import { assert, describe, expect, it } from "vitest";

import { modalityEnum, quantitySchema } from "@/tools/schemas.js";
import { storeIdSchema, upcSchema } from "@/domain/shopping-schemas.js";

describe("upcSchema", () => {
  it("accepts a 13-digit UPC unchanged", () => {
    expect(Schema.decodeUnknownSync(upcSchema)("0001111041700")).toBe("0001111041700");
  });

  it("left-pads a 10-digit UPC to 13 digits", () => {
    expect(Schema.decodeUnknownSync(upcSchema)("1111041700")).toBe("0001111041700");
  });

  it("left-pads a single digit to 13 digits", () => {
    expect(Schema.decodeUnknownSync(upcSchema)("7")).toBe("0000000000007");
  });

  it("trims surrounding whitespace before validating", () => {
    expect(Schema.decodeUnknownSync(upcSchema)("  1111041700  ")).toBe("0001111041700");
  });

  it("rejects a UPC containing letters", () => {
    const result = Schema.decodeUnknownResult(upcSchema)("abc1111041700");
    expect(Result.isSuccess(result)).toBe(false);
    assert(Result.isFailure(result));
    expect(result.failure.message).toContain("UPC must be up to 13 digits");
    expect(result.failure.message).toContain("search_products");
  });

  it("rejects a UPC longer than 13 digits", () => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(upcSchema)("00011110417001"))).toBe(false);
  });

  it("rejects an empty string", () => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(upcSchema)(""))).toBe(false);
  });

  it("rejects provider-prefixed references", () => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(upcSchema)("kroger:1"))).toBe(false);
  });
});

describe("storeIdSchema", () => {
  it("accepts an 8-character storeId", () => {
    expect(Schema.decodeUnknownSync(storeIdSchema)("70500034")).toBe("70500034");
  });

  it("trims whitespace before validating length", () => {
    expect(Schema.decodeUnknownSync(storeIdSchema)("  70500034  ")).toBe("70500034");
  });

  it("rejects a storeId shorter than 8 characters", () => {
    const result = Schema.decodeUnknownResult(storeIdSchema)("7050003");
    expect(Result.isSuccess(result)).toBe(false);
    assert(Result.isFailure(result));
    expect(result.failure.message).toContain("8-character storeId");
    expect(result.failure.message).toContain("search_stores");
  });

  it("rejects a storeId longer than 8 characters", () => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(storeIdSchema)("705000345"))).toBe(false);
  });
});

describe("quantitySchema", () => {
  it("coerces a numeric string into a number", () => {
    expect(Schema.decodeUnknownSync(quantitySchema(1, 999))("5")).toBe(5);
  });

  it("accepts a number within bounds", () => {
    expect(Schema.decodeUnknownSync(quantitySchema(1, 10))(3)).toBe(3);
  });

  it("rejects a value below the minimum", () => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(quantitySchema(1, 10))(0))).toBe(false);
  });

  it("rejects a value above the maximum", () => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(quantitySchema(1, 10))(11))).toBe(false);
  });
});

describe("modalityEnum", () => {
  it("accepts uppercase PICKUP and DELIVERY", () => {
    expect(Schema.decodeUnknownSync(modalityEnum)("PICKUP")).toBe("PICKUP");
    expect(Schema.decodeUnknownSync(modalityEnum)("DELIVERY")).toBe("DELIVERY");
  });

  it("upcases lowercase input before validating", () => {
    expect(Schema.decodeUnknownSync(modalityEnum)("pickup")).toBe("PICKUP");
    expect(Schema.decodeUnknownSync(modalityEnum)("delivery")).toBe("DELIVERY");
  });

  it("upcases mixed-case input before validating", () => {
    expect(Schema.decodeUnknownSync(modalityEnum)("PickUp")).toBe("PICKUP");
  });

  it("rejects an unknown modality value", () => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(modalityEnum)("SHIP"))).toBe(false);
  });
});

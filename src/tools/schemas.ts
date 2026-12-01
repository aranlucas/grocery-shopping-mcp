import { Predicate, Schema, SchemaTransformation } from "effect";

import { CoercedNumber } from "../utils/schema.js";

export function quantitySchema(min: number, max: number) {
  return CoercedNumber.check(Schema.isBetween({ minimum: min, maximum: max }));
}

export const modalityEnum = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (value) => value.toUpperCase(),
      encode: (value) => value,
    }),
  ),
  Schema.decodeTo(Schema.Literals(["DELIVERY", "PICKUP"])),
);

/** Accept the strings models commonly use for booleans, including mixed case. */
export const coercedBooleanSchema = Schema.Union([Schema.Boolean, Schema.String]).pipe(
  Schema.decodeTo(
    Schema.Union([Schema.Boolean, Schema.String]),
    SchemaTransformation.transform({
      decode: (value) => {
        if (Predicate.isBoolean(value)) {
          return value;
        }

        const normalized = value.trim().toLowerCase();

        return normalized === "true" ? true : normalized === "false" ? false : value;
      },
      encode: (value) => value,
    }),
  ),
  Schema.decodeTo(Schema.Boolean),
);

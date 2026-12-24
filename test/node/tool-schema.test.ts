import { Schema } from "effect";
import { expect, it } from "vitest";
import { toolJsonSchema } from "@/utils/schema.js";

it("offers null only for the optional tool arguments that accept it", () => {
  const item = Schema.Struct({ quantity: Schema.Finite, upc: Schema.optional(Schema.String) });

  const schema = Schema.Struct({
    listId: Schema.optional(Schema.String).pipe(Schema.annotateEncoded({ description: "A list" })),
    householdId: Schema.optional(Schema.NullOr(Schema.String)),
    items: Schema.optional(Schema.Array(item)),
  });

  const decode = Schema.decodeUnknownSync(schema);
  expect(() => decode({ listId: null })).toThrow("Expected string | undefined");
  expect(() => decode({ items: [{ quantity: 1, upc: null }] })).toThrow(
    "Expected string | undefined",
  );
  expect(decode({ householdId: null })).toEqual({ householdId: null });

  expect(toolJsonSchema(schema)).toMatchObject({
    properties: {
      listId: { type: "string", description: "A list" },
      householdId: { anyOf: [{ type: "string" }, { type: "null" }] },
      items: { type: "array", items: { properties: { upc: { type: "string" } } } },
    },
  });
});

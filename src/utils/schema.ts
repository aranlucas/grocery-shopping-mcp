import { Schema, SchemaTransformation } from "effect";

/** Kroger tool inputs accept numbers as well as the strings models often send. */
export const CoercedNumber = Schema.Union([Schema.Finite, Schema.String]).pipe(
  Schema.decodeTo(
    Schema.Finite,
    SchemaTransformation.transform<number, number | string>({
      decode: Number,
      encode: (value) => value,
    }),
  ),
);

export function strictStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  const struct = Schema.Struct(fields);

  return Schema.StructWithRest(struct, [Schema.Record(Schema.String, Schema.Unknown)])
    .check(
      Schema.makeFilter((value) => {
        const unexpected = Object.keys(value).find((key) => !Object.hasOwn(fields, key));

        return unexpected === undefined
          ? undefined
          : { path: [unexpected], issue: "Unexpected property" };
      }),
    )
    .pipe(
      Schema.decodeTo(Schema.toType(struct)),
      Schema.annotateEncoded({ additionalProperties: false }),
    );
}

export function toolJsonSchema(schema: Schema.Constraint) {
  const { schema: json, definitions } = Schema.toJsonSchemaDocument(schema, {
    includeAnnotationKey: (key) => key === "additionalProperties",
  });

  return Object.keys(definitions).length ? { ...json, $defs: definitions } : json;
}

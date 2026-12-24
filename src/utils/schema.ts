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

function isJsonArray(json: Schema.Json | undefined): json is Schema.JsonArray {
  return Array.isArray(json);
}

function isJsonObject(json: Schema.Json | undefined): json is Schema.JsonObject {
  return Schema.is(Schema.Record(Schema.String, Schema.Json))(json);
}

const isRequiredList = Schema.is(Schema.Array(Schema.String));

/**
 * Effect describes the `undefined` in `Schema.optional` as null, but decoding rejects null. Models
 * follow the published schema, so take that null back out. `Schema.NullOr` adds its own.
 */
function withoutOptionalNull(field: Schema.Json): Schema.Json {
  if (!isJsonObject(field)) {
    return field;
  }

  const { anyOf, ...rest } = field;

  if (!isJsonArray(anyOf)) {
    return field;
  }

  const added = anyOf.findLastIndex((variant) => isJsonObject(variant) && variant.type === "null");
  const variants = anyOf.filter((_, index) => index !== added);
  const [only] = variants;

  return variants.length === 1 && isJsonObject(only)
    ? Object.fromEntries([...Object.entries(only), ...Object.entries(rest)])
    : { ...rest, anyOf: variants };
}

function describeOptionalFields(json: Schema.Json): Schema.Json {
  if (isJsonArray(json)) {
    return json.map(describeOptionalFields);
  }

  if (!isJsonObject(json)) {
    return json;
  }

  const described = Object.fromEntries(
    Object.entries(json).map(([key, value]) => [key, describeOptionalFields(value)]),
  );

  if (!isJsonObject(described.properties)) {
    return described;
  }

  const required = isRequiredList(described.required) ? described.required : [];

  return {
    ...described,
    properties: Object.fromEntries(
      Object.entries(described.properties).map(([name, field]) => [
        name,
        required.includes(name) ? field : withoutOptionalNull(field),
      ]),
    ),
  };
}

const toolJsonSchemas = new WeakMap<Schema.Constraint, ReturnType<typeof convertToolSchema>>();

/**
 * The published JSON Schema for a tool's input. Every MCP request registers all tools, and this
 * conversion was most of that cost, so it runs once per schema. Declare tool schemas at module
 * scope: one created during registration is converted again on every request.
 */
export function toolJsonSchema(schema: Schema.Constraint) {
  const known = toolJsonSchemas.get(schema);

  if (known) {
    return known;
  }

  const converted = convertToolSchema(schema);
  toolJsonSchemas.set(schema, converted);

  return converted;
}

function convertToolSchema(schema: Schema.Constraint) {
  const { schema: json, definitions } = Schema.toJsonSchemaDocument(schema, {
    includeAnnotationKey: (key) => key === "additionalProperties",
  });

  const document = Object.keys(definitions).length ? { ...json, $defs: definitions } : json;

  return Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
    describeOptionalFields(Schema.decodeUnknownSync(Schema.Json)(document)),
  );
}

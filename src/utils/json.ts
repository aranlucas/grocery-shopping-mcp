import { Result, Schema } from "effect";

export function safeJsonParse(raw: string): Result.Result<unknown, SyntaxError> {
  return Result.try({
    try: (): unknown => JSON.parse(raw),
    catch: (error) => (error instanceof SyntaxError ? error : new SyntaxError(String(error))),
  });
}

export function safeJsonParseWithSchema<S extends Schema.ConstraintDecoder<unknown>>(
  jsonString: string,
  schema: S,
): Result.Result<S["Type"], SyntaxError | Schema.SchemaError> {
  return Result.flatMap(safeJsonParse(jsonString), Schema.decodeUnknownResult(schema));
}

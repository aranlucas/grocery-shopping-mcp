import { Schema } from "effect";

type PayloadEnvelope = { readonly structuredContent?: unknown };

/** Validate first so assertions can still inspect the original wire payload. */
export function parseToolPayload<T extends Schema.ConstraintDecoder<unknown>>(
  schema: T,
  result: PayloadEnvelope,
): T["Encoded"] {
  Schema.decodeUnknownSync(schema)(result.structuredContent);

  // SAFETY: The decoder above has validated this exact input against the schema.
  return result.structuredContent;
}

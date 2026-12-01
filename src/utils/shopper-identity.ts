import { Schema } from "effect";

/** Reject the legacy shared fallback even on grants issued before this check. */
export function isVerifiedShopperId(value: unknown): value is string {
  return Schema.is(
    Schema.String.check(
      Schema.makeFilter((id) => id.trim().length > 0 && id !== "unknown" && id === id.trim()),
    ),
  )(value);
}

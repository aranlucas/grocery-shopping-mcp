import { Context, Effect, Result, Schema } from "effect";
import { isVerifiedShopperId } from "./shopper-identity.js";

export type Props = { id: string; accessToken: string; tokenExpiresAt: number };

export const requestTokenSchema = Schema.Struct({
  accessToken: Schema.String,
  // Token expiry is enforced by the Kroger client.
  tokenExpiresAt: Schema.Number,
});

const authenticatedPropsSchema = Schema.Struct({
  props: Schema.Struct({
    ...requestTokenSchema.fields,
    id: Schema.String.check(Schema.makeFilter(isVerifiedShopperId)),
  }),
});

// Provider-owned auth extensions are untrusted until validated here.
export function parseAuthenticatedProps(value: unknown): Props {
  const parsed = Schema.decodeUnknownResult(authenticatedPropsSchema)(value);

  if (!Result.isSuccess(parsed)) {
    throw new Error("getProps() called outside an authenticated MCP request");
  }

  return parsed.success.props;
}

export const Shopper = Context.Reference<Props | null>("shopping/Shopper", {
  defaultValue: () => null,
});

export const getProps = Effect.map(Shopper, (props) => parseAuthenticatedProps({ props }));

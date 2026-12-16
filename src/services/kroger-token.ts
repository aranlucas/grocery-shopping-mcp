import { Effect, Schema } from "effect";
import type { AppEnv } from "../env.js";
import type { KrogerTokenInfo } from "./kroger/client.js";

import { abortWith } from "../utils/fetch.js";

const tokenSchema = Schema.Struct({
  accessToken: Schema.String.check(Schema.isMinLength(1)),
  expiresAt: Schema.Finite.check(Schema.isGreaterThan(0)),
});

/**
 * Every MCP request waits on this lookup, so a stalled Auth RPC would hold it
 * open. Past the deadline the lookup fails and the request gets a 503.
 */
const AUTH_TOKEN_TIMEOUT_MS = 8_000;

/** Auth's per-user broker owns refresh coordination; shopping keeps no credentials. */
export async function krogerToken(
  env: Pick<AppEnv, "AUTH">,
  userId: string,
  deadline: AbortSignal = AbortSignal.timeout(AUTH_TOKEN_TIMEOUT_MS),
): Promise<KrogerTokenInfo | null> {
  Schema.decodeUnknownSync(
    Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(256)),
  )(userId);

  // An RPC failure keeps its own error; only a missed deadline is mapped.
  const result = await Effect.runPromise(
    Effect.promise(() => env.AUTH.accessToken(userId)).pipe(
      abortWith(deadline),
      Effect.mapError(
        (reason) =>
          new Error("Auth did not return a Kroger token before the deadline", { cause: reason }),
      ),
    ),
  );

  if (result === null) {
    return null;
  }

  const token = Schema.decodeUnknownSync(tokenSchema)(result);

  if (token.expiresAt <= Date.now()) {
    throw new Error("Auth returned an expired Kroger token");
  }

  return { accessToken: token.accessToken, tokenExpiresAt: token.expiresAt };
}

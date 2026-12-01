import { Schema } from "effect";
import type { AppEnv } from "../env.js";
import type { KrogerTokenInfo } from "./kroger/client.js";

const tokenSchema = Schema.Struct({
  accessToken: Schema.String.check(Schema.isMinLength(1)),
  expiresAt: Schema.Finite.check(Schema.isGreaterThan(0)),
});

/** Auth's per-user broker owns refresh coordination; shopping keeps no credentials. */
export async function krogerToken(
  env: Pick<AppEnv, "AUTH">,
  userId: string,
): Promise<KrogerTokenInfo | null> {
  Schema.decodeUnknownSync(
    Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(256)),
  )(userId);

  const result = await env.AUTH.accessToken(userId);

  if (result === null) {
    return null;
  }

  const token = Schema.decodeUnknownSync(tokenSchema)(result);

  if (token.expiresAt <= Date.now()) {
    throw new Error("Auth returned an expired Kroger token");
  }

  return { accessToken: token.accessToken, tokenExpiresAt: token.expiresAt };
}

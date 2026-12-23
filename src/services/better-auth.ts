import { Clock, Effect, Layer, LayerMap, Redacted, Schema } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { Jwks, Jwt } from "effect/jose";

import { AUTH_ISSUER } from "../auth-issuer.js";

type McpSettingsEnv = { MCP_RESOURCE_URL: string; MCP_ALLOWED_ORIGINS?: string };

export type AuthIdentity = { id: string; issuer: string; subject: string };

type AuthBindings = {
  BETTER_AUTH_JWKS_URL: string;
};

export function authIdentity(issuer: string, subject: string): AuthIdentity {
  return { id: JSON.stringify([issuer, subject]), issuer, subject };
}

const httpsUrl = Schema.String.check(
  Schema.makeFilter((value) => {
    if (!URL.canParse(value)) {
      return false;
    }

    const url = new URL(value);

    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  }),
);

const settingsSchema = Schema.Struct({
  // Reject stale overrides in existing .dev.vars files without requiring a binding.
  BETTER_AUTH_ISSUER: Schema.optional(Schema.Literal(AUTH_ISSUER)),
  BETTER_AUTH_JWKS_URL: httpsUrl,
});

export function authSettings(env: AuthBindings) {
  const parsed = Schema.decodeUnknownSync(settingsSchema)(env);

  return {
    issuer: AUTH_ISSUER,
    jwksUrl: parsed.BETTER_AUTH_JWKS_URL,
  };
}

/** The resource identifier is the protected endpoint, not its host origin. */
export function mcpSettings(env: McpSettingsEnv) {
  const resource = Schema.decodeUnknownSync(
    httpsUrl.check(Schema.makeFilter((value) => new URL(value).pathname === "/mcp")),
  )(env.MCP_RESOURCE_URL);

  const configuredOrigins = Schema.decodeUnknownSync(
    Schema.mutable(
      Schema.Array(httpsUrl.check(Schema.makeFilter((value) => new URL(value).origin === value))),
    ),
  )(JSON.parse(env.MCP_ALLOWED_ORIGINS ?? "[]"));

  return {
    resource,
    allowedOrigins: [...new Set([new URL(resource).origin, ...configuredOrigins])],
  };
}

const clientIdSchema = Schema.String.check(Schema.isMinLength(1));

// OAuth scopes are nonempty printable ASCII tokens separated by single spaces.
const scopeSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    value.split(" ").every((scope) => /^[!#-\u005B\u005D-~]+$/u.test(scope)),
  ),
);

const accessClaimsSchema = Schema.Struct({
  sub: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(256)),
  client_id: Schema.Json,
  azp: Schema.optional(Schema.Unknown),
  scope: scopeSchema,
  exp: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThan(0)),
  iat: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
  cnf: Schema.optional(Schema.Unknown),
});

export const MCP_SCOPE = "mcp:tools";

const jwksHttp = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
);

export class SigningKeys extends LayerMap.Service<SigningKeys>()("shopping/SigningKeys", {
  lookup: (url: string) =>
    Jwks.layerRemote({ url, timeToLive: "5 minutes" }).pipe(Layer.provide(jwksHttp)),
  idleTimeToLive: "10 minutes",
}) {}

const signatures = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

export const validateAccessToken = Effect.fnUntraced(function* (
  env: AuthBindings,
  resource: string,
  token: string,
) {
  const { issuer, jwksUrl } = authSettings(env);

  const { claims } = yield* Jwt.verifyWithKeySet(accessClaimsSchema, Redacted.make(token), {
    issuer,
    audience: resource,
    algorithms: ["RS256"],
    typ: "at+jwt",
    requiredClaims: ["sub", "exp", "iat"],
  }).pipe(Effect.provide(SigningKeys.get(jwksUrl)), Effect.provide(signatures));

  const now = yield* Clock.currentTimeMillis;

  // Keep the provider's authorized-party precedence for previously issued tokens.
  let clientId: unknown = claims.client_id;

  if (claims.azp) {
    clientId = claims.azp;
  }

  if (
    !Schema.is(clientIdSchema)(clientId) ||
    claims.iat > Math.floor(now / 1000) + 30 ||
    claims.cnf !== undefined
  ) {
    return null;
  }

  return {
    props: authIdentity(issuer, claims.sub),
    clientId,
    expiresAt: claims.exp,
    scope: claims.scope.split(" "),
  };
});

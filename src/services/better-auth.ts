import { verifyBearerToken } from "better-auth/oauth2";
import type { JWTPayload } from "jose";
import { Result, Schema } from "effect";

type McpSettingsEnv = { MCP_RESOURCE_URL: string; MCP_ALLOWED_ORIGINS?: string };

export type AuthIdentity = { id: string; issuer: string; subject: string };

type AuthBindings = {
  BETTER_AUTH_ISSUER: string;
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
  BETTER_AUTH_ISSUER: httpsUrl,
  BETTER_AUTH_JWKS_URL: httpsUrl,
});

export function authSettings(env: AuthBindings) {
  const parsed = Schema.decodeUnknownSync(settingsSchema)(env);

  return {
    issuer: parsed.BETTER_AUTH_ISSUER,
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

const accessClaimsSchema = Schema.Struct({
  sub: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(256)),
  client_id: Schema.String.check(Schema.isMinLength(1)),
  scope: Schema.String,
  exp: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThan(0)),
  iat: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
});

export function accessTokenOptions(env: AuthBindings, resource: string) {
  const settings = authSettings(env);

  return {
    jwksUrl: settings.jwksUrl,
    verifyOptions: {
      issuer: settings.issuer,
      audience: resource,
      algorithms: ["EdDSA", "ES256", "RS256"],
      typ: "at+jwt",
      requiredClaims: ["sub", "client_id", "scope", "exp", "iat"],
    },
    requiredScopes: ["mcp:tools"],
  };
}

export function shoppingIdentity(issuer: string, payload: JWTPayload) {
  const claims = Schema.decodeUnknownResult(accessClaimsSchema)(payload);

  if (
    !Result.isSuccess(claims) ||
    claims.success.iat > Math.floor(Date.now() / 1000) + 30 ||
    payload.cnf !== undefined
  ) {
    return null;
  }

  return {
    props: authIdentity(issuer, claims.success.sub),
    clientId: claims.success.client_id,
    expiresAt: claims.success.exp,
    scope: claims.success.scope.split(" "),
  };
}

export async function validateAccessToken(env: AuthBindings, resource: string, token: string) {
  const payload = await verifyBearerToken(token, accessTokenOptions(env, resource));

  return shoppingIdentity(authSettings(env).issuer, payload);
}

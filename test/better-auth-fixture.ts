import { AUTH_ISSUER } from "@/auth-issuer.js";
import { env } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { authIdentity } from "@/services/better-auth.js";

const signingKeys = {
  RS256: generateKeyPair("RS256", { extractable: true }),
  ES256: generateKeyPair("ES256", { extractable: true }),
  RS384: generateKeyPair("RS384", { extractable: true }),
  EdDSA: generateKeyPair("EdDSA", { extractable: true }),
};

async function fixtureJwks(algorithm: keyof typeof signingKeys) {
  const { publicKey } = await signingKeys[algorithm];

  return {
    keys: [
      {
        ...(await exportJWK(publicKey)),
        kid: "fixture-key",
        alg: algorithm,
        use: "sig",
      },
    ],
  };
}

export async function fixtureJwksResponse(
  url: string = env.BETTER_AUTH_JWKS_URL,
  algorithm: keyof typeof signingKeys = "RS256",
) {
  const response = Response.json(await fixtureJwks(algorithm));
  Object.defineProperty(response, "url", { value: url });

  return response;
}

export async function fixtureToken(
  subject = "auth-user",
  claims: JWTPayload = {},
  typ = "at+jwt",
  kid = "fixture-key",
  algorithm: keyof typeof signingKeys = "RS256",
) {
  const { privateKey } = await signingKeys[algorithm];

  return new SignJWT({
    sub: subject,
    client_id: "mcp-client",
    scope: "mcp:tools",
    iss: AUTH_ISSUER,
    aud: env.MCP_RESOURCE_URL,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...claims,
  })
    .setProtectedHeader({ alg: algorithm, kid, typ })
    .sign(privateKey);
}

export async function seedKrogerConnection(
  subject = "auth-user",
  expiresAt = Date.now() + 1_800_000,
) {
  const identity = authIdentity(AUTH_ISSUER, subject);
  await env.AUTH.fetch("https://auth-stub/seed", {
    method: "POST",
    body: JSON.stringify({
      userId: subject,
      token: { accessToken: "kroger-access-token", expiresAt },
    }),
  });

  return identity;
}

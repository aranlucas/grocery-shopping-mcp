// Runs the Worker locally with fake credentials, on the repository's own dev server settings.
// It writes access tokens to .cloudflare/verify: numbered shoppers with a linked Kroger account,
// so each check can start with a new one, and `unlinked` without. worker.ts serves the matching key.
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { defineConfig } from "vite";
import { AUTH_ISSUER } from "../../src/auth-issuer.ts";
import devConfig from "../../vite.config.ts";

if (!process.env.PORTLESS_URL) {
  throw new Error("Start this through portless; see .agents/skills/verify/SKILL.md");
}

// The Worker requires an https resource. Its host must match the request's Host header.
const resource = `https://${new URL(process.env.PORTLESS_URL).host}/mcp`;

const subjects = [...Array.from({ length: 40 }, (_, index) => `shopper-${index + 1}`), "unlinked"];

const state = fileURLToPath(new URL("../../.cloudflare/verify", import.meta.url));

export default defineConfig(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "verify", alg: "RS256", use: "sig" };

  const sign = (subject: string) =>
    new SignJWT({ client_id: "verify", scope: "mcp:tools" })
      .setProtectedHeader({ alg: "RS256", kid: "verify", typ: "at+jwt" })
      .setIssuer(AUTH_ISSUER)
      .setAudience(resource)
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);

  await mkdir(state, { recursive: true });
  await Promise.all(
    subjects.map(async (subject) => writeFile(`${state}/${subject}.token`, await sign(subject))),
  );

  return {
    ...devConfig,
    plugins: [
      cloudflare({
        persistState: { path: state },
        // Servers that start together can pick the same inspector port.
        inspectorPort: false,
        types: { generate: false },
        config: (loaded) => ({
          ...loaded,
          worker: {
            ...loaded.worker,
            entrypoint: fileURLToPath(new URL("worker.ts", import.meta.url)),
            env: {
              ...loaded.worker.env,
              MCP_RESOURCE_URL: { type: "text", value: resource },
              BETTER_AUTH_JWKS_URL: { type: "text", value: "https://auth.invalid/jwks" },
              MCP_ALLOWED_ORIGINS: { type: "text", value: "[]" },
              VERIFY_JWKS: { type: "text", value: JSON.stringify({ keys: [jwk] }) },
              AUTH: { type: "worker", worker: loaded.worker.name, exportName: "KrogerTokens" },
            },
          },
        }),
      }),
    ],
  };
});

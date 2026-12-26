// Runs the Worker locally with fake credentials. It writes access tokens for two shoppers with
// linked Kroger accounts (shopper, partner) and one without to .cloudflare/verify; worker.ts serves the matching key.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { defineConfig } from "vite";
import { AUTH_ISSUER } from "../../src/auth-issuer.ts";

// The Worker requires an https resource. Its host must match the request's Host header.
const resource = "https://127.0.0.1:5320/mcp";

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
  await writeFile(`${state}/shopper-token`, await sign("shopper"));
  await writeFile(`${state}/partner-token`, await sign("partner"));
  await writeFile(`${state}/unlinked-token`, await sign("unlinked"));

  return {
    publicDir: "dist/views",
    resolve: { tsconfigPaths: true },
    // The Worker loads view HTML from ASSETS as https://assets.invalid.
    server: { host: "127.0.0.1", port: 5320, strictPort: true, allowedHosts: ["assets.invalid"] },
    plugins: [
      {
        // @cloudflare/vite-plugin 2.2.3 denies dev access to every import of cloudflare.config.ts,
        // including this file the Worker needs.
        name: "load-config-import",
        load: (id: string) => (id.endsWith("/src/auth-issuer.ts") ? readFile(id, "utf8") : null),
      },
      cloudflare({
        persistState: { path: state },
        types: { generate: false },
        config: (loaded) => ({
          ...loaded,
          worker: {
            ...loaded.worker,
            entrypoint: fileURLToPath(new URL("worker.ts", import.meta.url)),
            env: {
              ...loaded.worker.env,
              MCP_RESOURCE_URL: { type: "text", value: resource },
              BETTER_AUTH_JWKS_URL: { type: "text", value: `${AUTH_ISSUER}/jwks` },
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

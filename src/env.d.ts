import type { KrogerTokens } from "./services/auth-rpc.js";

// String-named external bindings are generated as Fetcher; add Auth's public RPC contract.
declare global {
  namespace Cloudflare {
    interface Env {
      AUTH: Service<KrogerTokens>;
    }
  }
}

// An interface, so Env is expanded lazily: cloudflare.config.ts infers Env from the entrypoint's
// exports, and the entrypoint's types use AppEnv.
export interface AppEnv extends Omit<
  Env,
  "BETTER_AUTH_ISSUER" | "BETTER_AUTH_JWKS_URL" | "MCP_ALLOWED_ORIGINS" | "MCP_RESOURCE_URL"
> {
  MCP_RESOURCE_URL: string;
  BETTER_AUTH_ISSUER: string;
  BETTER_AUTH_JWKS_URL: string;
  MCP_ALLOWED_ORIGINS?: string;
  SENTRY_DSN?: string;
}

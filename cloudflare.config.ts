import { bindings, defineConfig, exports } from "cf/config";

import * as entrypoint from "./src/index" with { type: "cf-worker" };
import { compatibilityDate, compatibilityFlags } from "./worker-runtime.ts";

export default defineConfig(({ mode }) => {
  // Local values come from .env.schema through `varlock run`, or from .dev.vars.
  const local = mode === "development";

  return {
    worker: {
      exports: {
        MyMCP: exports.durableObject({ state: "deleted" }),
        CartOperations: exports.durableObject({ storage: "sqlite" }),
        KrogerConnections: exports.durableObject({ state: "deleted" }),
        LoginTransactions: exports.durableObject({ state: "deleted" }),
      },
      name: "ai-meal-planner-mcp",
      compatibilityDate,
      compatibilityFlags,
      entrypoint,
      observability: {
        enabled: true,
      },
      env: {
        MCP_RESOURCE_URL: local
          ? bindings.secret()
          : bindings.text("https://ai-meal-planner-mcp.aranlucas.workers.dev/mcp"),
        SHOPPING_DB: bindings.d1({
          name: "ai-shopping-mcp",
          id: "7a03710e-48aa-445c-832d-fb14197e064b",
        }),
        // AUTH_ISSUER (src/auth-issuer.ts) followed by /jwks. Don't import it: the Vite plugin
        // denies serving this config's imports, so the Worker could not load that module.
        BETTER_AUTH_JWKS_URL: local
          ? bindings.secret()
          : bindings.text("https://auth.aranlucas.workers.dev/api/auth/jwks"),
        AUTH: bindings.worker({ worker: "auth", exportName: "KrogerTokens" }),
        MCP_ALLOWED_ORIGINS: local ? bindings.secret() : bindings.text("[]"),
        USER_DATA_KV: bindings.kv({
          id: "d7f0b87afb2b49cdbab0ead481cef6ed",
        }),
        ASSETS: bindings.assets(),
      },
    },
  };
});

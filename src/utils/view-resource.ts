import { Effect } from "effect";
import { McpSchema } from "effect/ai";
import type { McpRegistration } from "./effect-mcp.js";

export const APP_VIEW_URI = "ui://shopping-app";

/** ASSETS ignores the host, but Vite's dev server refuses hosts it does not list (vite.config.ts). */
export const VIEW_ASSETS_HOST = "assets.invalid";

const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

const ERROR_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/></head>
<body><div style="text-align:center;padding:32px;color:#9ca3af">
Error loading view</div></body></html>`;

async function loadViewHtml(env: Pick<Env, "ASSETS">, htmlPath: string): Promise<string> {
  try {
    const assets = env.ASSETS;

    if (!assets) {
      throw new Error("ASSETS binding not available");
    }

    const url = new URL(htmlPath, `https://${VIEW_ASSETS_HOST}`);
    const response = await assets.fetch(new Request(url.toString()));

    if (!response.ok) {
      throw new Error(`Failed to fetch view HTML: ${response.status}`);
    }

    return await response.text();
  } catch (error) {
    console.error(`Failed to load view ${htmlPath}:`, error);

    return ERROR_HTML;
  }
}

/**
 * Register an MCP Apps resource that serves a Vite-built View HTML file.
 *
 * The HTML is loaded from the ASSETS binding at request time (not at
 * registration time), so the Env is resolved lazily via getEnv().
 */
export function registerViewResource(
  server: McpRegistration,
  getEnv: () => Pick<Env, "ASSETS">,
  resourceUri: string,
  filename: string,
) {
  return server.registerResource(resourceUri, resourceUri, { mimeType: RESOURCE_MIME_TYPE }, () =>
    Effect.gen(function* () {
      const html = yield* Effect.promise(() => loadViewHtml(getEnv(), `/${filename}`));

      return McpSchema.ReadResourceResult.make({
        contents: [
          {
            uri: resourceUri,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                csp: {
                  resourceDomains: ["https://www.kroger.com"],
                },
              },
            },
          },
        ],
      });
    }),
  );
}

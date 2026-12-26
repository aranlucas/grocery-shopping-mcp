import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { createServer } from "vite";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";

import { VIEW_ASSETS_HOST } from "@/utils/view-resource.js";

const VIEW = "<title>built view</title>";

let folder = "";

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "dev-server-"));
  await writeFile(path.join(folder, "mcp-app.html"), VIEW);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await rm(folder, { recursive: true });
});

interface Answer {
  status: number | undefined;
  body: string;
}

function request(url: string, host: string) {
  return new Promise<Answer>((resolve, reject) => {
    get(url, { headers: { host } }, (response) => {
      text(response).then((body) => resolve({ status: response.statusCode, body }), reject);
    }).on("error", reject);
  });
}

// Builds and Worker tests pass without these: only the dev server denies files that
// cloudflare.config.ts imports, and only it checks the host the Worker loads its views from.
it.each([
  ["on its own", undefined],
  ["behind Portless", "https://shopping.localhost"],
])(
  "serves the Worker and its views from the dev server %s",
  async (_, portlessUrl) => {
    vi.stubEnv("PORTLESS_URL", portlessUrl);
    vi.stubEnv("MCP_RESOURCE_URL", "https://shopping.localhost/mcp");
    vi.stubEnv("BETTER_AUTH_JWKS_URL", "https://auth.invalid/jwks");
    vi.stubEnv("MCP_ALLOWED_ORIGINS", "[]");
    vi.stubEnv("CLOUDFLARE_DEV_REGISTRY_PATH", path.join(folder, "registry"));

    const server = await createServer({
      configFile: "vite.config.ts",
      logLevel: "silent",
      publicDir: folder,
      cacheDir: path.join(folder, "cache"),
      server: { port: 0 },
    });

    try {
      await server.listen();
      const { port } = z.object({ port: z.number() }).parse(server.httpServer?.address());
      const url = (pathname: string) => `http://127.0.0.1:${port}${pathname}`;

      const metadata = await request(
        url("/.well-known/oauth-protected-resource/mcp"),
        "shopping.localhost",
      );

      expect(metadata.status).toBe(200);
      expect(JSON.parse(metadata.body)).toMatchObject({ scopes_supported: ["mcp:tools"] });
      expect(await request(url("/mcp-app.html"), VIEW_ASSETS_HOST)).toEqual({
        status: 200,
        body: VIEW,
      });
    } finally {
      await server.close();
    }
  },
  90_000,
);

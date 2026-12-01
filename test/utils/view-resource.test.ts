import { env as workerEnv } from "cloudflare:test";
import { strictFake } from "@test/strict-fake.js";
import { Effect } from "effect";
import { McpRegistration } from "@/utils/effect-mcp.js";
import { describe, expect, it } from "vitest";

import { APP_VIEW_URI, registerViewResource } from "@/utils/view-resource.js";

const EXPECTED_MIME_TYPE = "text/html;profile=mcp-app";

function makeServer() {
  return new McpRegistration();
}

// A minimal fake Fetcher that allows controlling fetch responses in tests
type FakeFetcher = {
  fetch: (req: Request) => Promise<Response>;
};

function makeFakeEnv(assetsFetcher: FakeFetcher | null): Env {
  if (!assetsFetcher) {
    // @ts-expect-error Deliberately omit the deployment binding to verify the missing-assets fallback.
    return { ...workerEnv, ASSETS: undefined };
  }

  return {
    ...workerEnv,
    ASSETS: strictFake<Fetcher>({
      fetch: (input, init) => assetsFetcher.fetch(new Request(input, init)),
    }),
  };
}

function readResource(resource: ReturnType<typeof registerViewResource>, uri = APP_VIEW_URI) {
  return Effect.runPromise(resource.readCallback(new URL(uri)));
}

describe("registerViewResource", () => {
  describe("resource registration", () => {
    it("passes { mimeType: RESOURCE_MIME_TYPE } as the config argument", () => {
      const env = makeFakeEnv(null);
      const server = makeServer();

      const resource = registerViewResource(server, () => env, APP_VIEW_URI, "mcp-app.html");

      expect(resource.metadata?.mimeType).toBe(EXPECTED_MIME_TYPE);
    });
  });

  describe("resource handler — happy path", () => {
    it("constructs the ASSETS request URL as /<filename> relative to https://assets.invalid", async () => {
      const requestedUrls: string[] = [];

      const fakeAssets: FakeFetcher = {
        fetch: async (req: Request) => {
          requestedUrls.push(req.url);

          return new Response("<html></html>", { status: 200 });
        },
      };

      const env = makeFakeEnv(fakeAssets);
      const server = makeServer();

      const resource = registerViewResource(server, () => env, APP_VIEW_URI, "mcp-app.html");

      await readResource(resource);

      expect(requestedUrls).toHaveLength(1);
      expect(requestedUrls[0]).toBe("https://assets.invalid/mcp-app.html");
    });
  });

  describe("resource handler — error fallbacks", () => {
    it("returns ERROR_HTML fallback when env.ASSETS binding is null", async () => {
      const env = makeFakeEnv(null);
      const server = makeServer();

      const resource = registerViewResource(server, () => env, APP_VIEW_URI, "mcp-app.html");

      const result = await readResource(resource);

      expect(result.contents[0]).toHaveProperty(
        "text",
        expect.stringContaining("Error loading view"),
      );
    });

    it("returns ERROR_HTML fallback when ASSETS.fetch() returns a non-ok HTTP response", async () => {
      const fakeAssets: FakeFetcher = {
        fetch: async (_req: Request) => new Response("Not Found", { status: 404 }),
      };

      const env = makeFakeEnv(fakeAssets);
      const server = makeServer();

      const resource = registerViewResource(server, () => env, APP_VIEW_URI, "mcp-app.html");

      const result = await readResource(resource);

      expect(result.contents[0]).toHaveProperty(
        "text",
        expect.stringContaining("Error loading view"),
      );
    });

    it("returns ERROR_HTML fallback when ASSETS.fetch() throws an error", async () => {
      const fakeAssets: FakeFetcher = {
        fetch: async (_req: Request) => {
          throw new Error("Network error");
        },
      };

      const env = makeFakeEnv(fakeAssets);
      const server = makeServer();

      const resource = registerViewResource(server, () => env, APP_VIEW_URI, "mcp-app.html");

      const result = await readResource(resource);

      expect(result.contents[0]).toHaveProperty(
        "text",
        expect.stringContaining("Error loading view"),
      );
    });

    it("ERROR_HTML fallback has the correct uri and mimeType in contents[0]", async () => {
      const env = makeFakeEnv(null);
      const server = makeServer();
      const resourceUri = "ui://shopping-app";

      const resource = registerViewResource(server, () => env, resourceUri, "mcp-app.html");

      const result = await readResource(resource, resourceUri);

      expect(result.contents[0]?.uri).toBe(resourceUri);
      expect(result.contents[0]?.mimeType).toBe(EXPECTED_MIME_TYPE);
    });
  });
});

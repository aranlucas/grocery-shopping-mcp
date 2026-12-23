import { Effect, Result } from "effect";
import { z } from "zod";
import { memoryKv } from "@test/memory-kv.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AuthError, authError } from "@/errors.js";
import {
  type KrogerTokenInfo,
  createKrogerCacheMiddleware,
  createKrogerClients,
} from "@/services/kroger/client.js";

const PRODUCT_URL = "https://api.kroger.com/v1/products/0001111041700";

function validToken(accessToken = "token"): KrogerTokenInfo {
  return { accessToken, tokenExpiresAt: Date.now() + 30 * 60 * 1000 };
}

/** A product client whose transport records each request and answers with `reply`. */
function productClientWith(
  tokenInfo: KrogerTokenInfo | null,
  reply: () => Response = () => Response.json({ data: [] }),
) {
  const requests: Request[] = [];

  const { productClient } = createKrogerClients(() => tokenInfo, null, undefined, undefined, {
    fetch: async (request) => {
      requests.push(request);

      return reply();
    },
  });

  const getProduct = () =>
    Effect.runPromise(
      Effect.result(
        productClient.GET(
          "/v1/products/{id}",
          { params: { path: { id: "0001111041700" } } },
          "get product",
        ),
      ),
    );

  return { requests, getProduct };
}

function failureOf<E>(result: Result.Result<unknown, E>): E {
  return Result.getOrThrow(Result.flip(result));
}

// ----- Kroger bearer token -----

describe("Kroger bearer token", () => {
  it("adds Authorization Bearer header when token is valid", async () => {
    const { requests, getProduct } = productClientWith(validToken("my-access-token"));

    await getProduct();

    expect(requests[0]?.headers.get("Authorization")).toBe("Bearer my-access-token");
  });

  it("fails with AuthError when token expired more than 60 seconds ago", async () => {
    const { requests, getProduct } = productClientWith({
      accessToken: "expired-token",
      tokenExpiresAt: Date.now() - 90 * 1000, // 90 seconds ago — past the 60s grace period
    });

    const error = failureOf(await getProduct());

    expect(error).toBeInstanceOf(AuthError);
    expect(error.message).toContain("Kroger access token has expired.");
    expect(requests).toEqual([]);
  });

  it("sends a token that expired less than 60 seconds ago (clock-skew grace period)", async () => {
    // The 1-minute grace buffer means tokens that JUST expired still get through;
    // actual 401s from Kroger are mapped to AuthError from the response instead.
    const { requests, getProduct } = productClientWith({
      accessToken: "recent-token",
      tokenExpiresAt: Date.now() - 30 * 1000, // 30 seconds ago — within grace period
    });

    await getProduct();

    expect(requests[0]?.headers.get("Authorization")).toBe("Bearer recent-token");
  });

  it("fails with AuthError on 401 response from Kroger", async () => {
    const { getProduct } = productClientWith(validToken(), () =>
      Response.json({}, { status: 401 }),
    );

    const error = failureOf(await getProduct());

    expect(error).toBeInstanceOf(AuthError);
    expect(error.message).toContain("Kroger rejected the access token.");
  });

  it("passes through non-401 responses unchanged", async () => {
    const { getProduct } = productClientWith(validToken(), () =>
      Response.json({ data: [] }, { status: 200 }),
    );

    expect(Result.getOrThrow(await getProduct())).toEqual({ data: [] });
  });
});

// ----- createKrogerClients -----

describe("createKrogerClients", () => {
  it("fails every client with AuthError before any request when no token is available", async () => {
    const fetch = vi.fn<(request: Request) => Promise<Response>>();
    const { cartClient } = createKrogerClients(() => null, null, undefined, undefined, { fetch });

    const result = await Effect.runPromise(
      Effect.result(cartClient.PUT("/v1/cart/add", {}, "add items to cart")),
    );

    const error = failureOf(result);

    expect(error).toBeInstanceOf(AuthError);
    expect(error.message).toContain("No Kroger token available.");
    expect(fetch).not.toHaveBeenCalled();
  });
});

// ----- createKrogerCacheMiddleware -----

function makeCacheMockKv(initialData: Record<string, string> = {}) {
  const store = new Map(Object.entries(initialData));
  const kv = memoryKv(store);
  vi.spyOn(kv, "get");
  vi.spyOn(kv, "put");

  return Object.assign(kv, { store });
}

type CacheMiddleware = ReturnType<typeof createKrogerCacheMiddleware>;

function lookup(middleware: CacheMiddleware, request: Request) {
  return Effect.runPromise(middleware.onRequest({ request }));
}

function cacheResponse(middleware: CacheMiddleware, request: Request, response: Response) {
  return Effect.runPromise(middleware.onResponse({ request, response }));
}

describe("createKrogerCacheMiddleware", () => {
  it("onRequest returns null on a cache miss", async () => {
    const kv = makeCacheMockKv();
    const middleware = createKrogerCacheMiddleware(kv, 600);

    const result = await lookup(middleware, new Request(PRODUCT_URL));

    expect(result).toBeNull();
    expect(kv.get).toHaveBeenCalledWith(`kroger-cache|v1|${PRODUCT_URL}`);
  });

  it("onRequest returns a reconstructed Response on a cache hit", async () => {
    const kv = makeCacheMockKv({
      [`kroger-cache|v1|${PRODUCT_URL}`]: JSON.stringify({
        status: 200,
        body: '{"data":{"upc":"0001111041700"}}',
      }),
    });

    const middleware = createKrogerCacheMiddleware(kv, 600);

    const response = await lookup(middleware, new Request(PRODUCT_URL));

    expect(response).toBeInstanceOf(Response);
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ data: { upc: "0001111041700" } });
  });

  it("onRequest never reads the cache for non-GET requests", async () => {
    const kv = makeCacheMockKv();
    const middleware = createKrogerCacheMiddleware(kv, 600);

    const request = new Request("https://api.kroger.com/v1/cart/add", {
      method: "PUT",
    });

    expect(await lookup(middleware, request)).toBeNull();
    expect(kv.get).not.toHaveBeenCalled();
  });

  it("onRequest is a no-op when kv is null", async () => {
    const middleware = createKrogerCacheMiddleware(null, 600);

    expect(await lookup(middleware, new Request(PRODUCT_URL))).toBeNull();
  });

  it("onResponse caches a successful GET response", async () => {
    const kv = makeCacheMockKv();
    const middleware = createKrogerCacheMiddleware(kv, 600);

    const response = new Response('{"data":{"upc":"0001111041700"}}', {
      status: 200,
    });

    await cacheResponse(middleware, new Request(PRODUCT_URL), response);

    expect(kv.put).toHaveBeenCalledTimes(1);

    const call = vi.mocked(kv.put).mock.calls[0];

    if (!call) {
      throw new Error("Missing KV write");
    }

    const [key, value, options] = call;

    expect(key).toBe(`kroger-cache|v1|${PRODUCT_URL}`);
    expect(JSON.parse(z.string().parse(value))).toEqual({
      status: 200,
      body: '{"data":{"upc":"0001111041700"}}',
    });
    expect(options?.expirationTtl).toBe(600);
  });

  it("shares one cache key across query parameter orders", async () => {
    const kv = makeCacheMockKv();
    const middleware = createKrogerCacheMiddleware(kv, 600);

    await lookup(
      middleware,
      new Request("https://api.kroger.com/v1/products?filter.term=milk&filter.locationId=70500847"),
    );
    await lookup(
      middleware,
      new Request("https://api.kroger.com/v1/products?filter.locationId=70500847&filter.term=milk"),
    );

    const keys = vi.mocked(kv.get).mock.calls.map(([key]) => key);

    expect(keys[0]).toBe(keys[1]);
  });

  it("defers the cache write to waitUntil without delaying the response", async () => {
    const kv = makeCacheMockKv();
    const deferred: Promise<unknown>[] = [];

    const middleware = createKrogerCacheMiddleware(kv, 600, (promise) => {
      deferred.push(promise);
    });

    const response = new Response('{"data":{"upc":"0001111041700"}}');

    const result = await cacheResponse(middleware, new Request(PRODUCT_URL), response);

    expect(result).toBeUndefined();
    expect(await response.text()).toBe('{"data":{"upc":"0001111041700"}}');
    expect(deferred).toHaveLength(1);
    await Promise.all(deferred);
    expect(kv.put).toHaveBeenCalledTimes(1);
  });

  it("onResponse does not cache a non-GET response", async () => {
    const kv = makeCacheMockKv();
    const middleware = createKrogerCacheMiddleware(kv, 600);

    const request = new Request("https://api.kroger.com/v1/cart/add", {
      method: "PUT",
    });

    await cacheResponse(middleware, request, new Response(null, { status: 204 }));

    expect(kv.put).not.toHaveBeenCalled();
  });

  it("onResponse does not cache a non-ok GET response", async () => {
    const kv = makeCacheMockKv();
    const middleware = createKrogerCacheMiddleware(kv, 600);

    const request = new Request("https://api.kroger.com/v1/products/0009999999999");

    await cacheResponse(
      middleware,
      request,
      new Response('{"error":"not found"}', { status: 500 }),
    );

    expect(kv.put).not.toHaveBeenCalled();
  });

  it("onResponse is a no-op when kv is null", async () => {
    const middleware = createKrogerCacheMiddleware(null, 600);

    const response = new Response('{"data":{}}', { status: 200 });

    // Should not fail even though there's no kv to write to.
    await expect(
      cacheResponse(middleware, new Request(PRODUCT_URL), response),
    ).resolves.toBeUndefined();
  });

  it("a malformed cache entry is treated as a miss", async () => {
    const kv = makeCacheMockKv({
      [`kroger-cache|v1|${PRODUCT_URL}`]: "{not-valid-json",
    });

    const middleware = createKrogerCacheMiddleware(kv, 600);

    expect(await lookup(middleware, new Request(PRODUCT_URL))).toBeNull();
  });
});

// ----- createKrogerClients cache wiring -----

function getProductById(productClient: ReturnType<typeof createKrogerClients>["productClient"]) {
  return Effect.runPromise(
    productClient.GET(
      "/v1/products/{id}",
      { params: { path: { id: "0001111041700" } } },
      "get product",
    ),
  );
}

describe("createKrogerClients cache wiring", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaults to no caching when kv is omitted", async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response('{"upc":"0001111041700"}', { status: 200 }));

    vi.stubGlobal("fetch", mockFetch);

    const { productClient } = createKrogerClients(() => validToken());

    await getProductById(productClient);
    await getProductById(productClient);

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("caches repeated productClient GETs when kv is provided", async () => {
    const kv = memoryKv(new Map<string, string>());

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response('{"upc":"0001111041700"}', { status: 200 }));

    vi.stubGlobal("fetch", mockFetch);

    const { productClient } = createKrogerClients(() => validToken(), kv);

    const first = await getProductById(productClient);
    const second = await getProductById(productClient);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ upc: "0001111041700" });
    expect(second).toEqual({ upc: "0001111041700" });
  });

  it("allows a fresh lookup after malformed catalog JSON", async () => {
    const kv = makeCacheMockKv();

    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("bad JSON"))
      .mockResolvedValueOnce(Response.json({ data: { upc: "0001111041700" } }));

    const { productClient } = createKrogerClients(() => validToken(), kv, undefined, undefined, {
      fetch,
    });

    await expect(getProductById(productClient)).rejects.toMatchObject({
      _tag: "InvalidResponseError",
    });
    expect(kv.put).not.toHaveBeenCalled();
    await expect(getProductById(productClient)).resolves.toEqual({
      data: { upc: "0001111041700" },
    });
  });

  it("handles bodyless catalog responses without caching them", async () => {
    const kv = makeCacheMockKv();

    const { productClient } = createKrogerClients(() => validToken(), kv, undefined, undefined, {
      fetch: async () => new Response(null, { status: 204 }),
    });

    await expect(getProductById(productClient)).resolves.toBeUndefined();
    expect(kv.put).not.toHaveBeenCalled();
  });

  it("does not cache cartClient requests even when kv is provided", async () => {
    const store = new Map<string, string>();

    const kv = memoryKv(store);

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(null, { status: 204 }));

    vi.stubGlobal("fetch", mockFetch);

    const { cartClient } = createKrogerClients(() => validToken(), kv);

    await Effect.runPromise(
      cartClient.PUT("/v1/cart/add", { body: { items: [] } }, "add items to cart"),
    );

    expect(store.size).toBe(0);
  });
});

// ----- Kroger client failures -----

function productClientOver(fetch: (request: Request) => Promise<Response>) {
  const { productClient } = createKrogerClients(() => validToken(), null, undefined, undefined, {
    fetch,
  });

  return Effect.runPromise(
    Effect.result(
      productClient.GET(
        "/v1/products/{id}",
        { params: { path: { id: "0001111041700" } } },
        "read product",
      ),
    ),
  );
}

describe("Kroger client failures", () => {
  it("keeps synchronous transport throws out of the model-facing message", async () => {
    const cause = new Error("adapter failed before fetch");

    const result = await productClientOver(() => {
      throw cause;
    });

    const error = Result.getOrThrow(Result.flip(result));
    expect(error).toMatchObject({ _tag: "NetworkError", cause });
    expect(error.message).toContain("read product");
    expect(error.message).not.toContain("adapter failed");
  });

  it("preserves typed transport failures for synchronous and asynchronous failures", async () => {
    const failure = authError("Reconnect the grocery account.");

    const sync = await productClientOver(() => {
      throw failure;
    });

    const async = await productClientOver(() => Promise.reject(failure));

    expect(Result.getOrThrow(Result.flip(sync))).toBe(failure);
    expect(Result.getOrThrow(Result.flip(async))).toBe(failure);
  });

  it("returns the payload when data is present", async () => {
    const result = await productClientOver(async () => Response.json({ items: [1, 2, 3] }));

    expect(Result.getOrThrow(result)).toEqual({ items: [1, 2, 3] });
  });

  it("returns undefined data for 204 No Content", async () => {
    const { cartClient } = createKrogerClients(() => validToken(), null, undefined, undefined, {
      fetch: async () => new Response(null, { status: 204 }),
    });

    const result = await Effect.runPromise(
      Effect.result(cartClient.PUT("/v1/cart/add", { body: { items: [] } }, "add items to cart")),
    );

    expect(Result.isSuccess(result)).toBe(true);
    expect(Result.getOrThrow(result)).toBeUndefined();
  });

  it("fails with ApiError and the provider body when Kroger rejects the request", async () => {
    const result = await productClientOver(async () =>
      Response.json({ message: "bad request" }, { status: 400 }),
    );

    const error = Result.getOrThrow(Result.flip(result));
    expect(error).toMatchObject({
      _tag: "ApiError",
      status: 400,
      detail: { message: "bad request" },
    });
    expect(error.message).toContain("read product");
  });

  it("fails with ApiError when the response is not ok", async () => {
    const result = await productClientOver(async () => new Response(null, { status: 500 }));

    expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
      _tag: "ApiError",
      status: 500,
    });
  });

  it("keeps a rejected request's raw text out of the model-facing message", async () => {
    const result = await productClientOver(() => Promise.reject("socket hang up at 10.0.0.4"));

    const error = Result.getOrThrow(Result.flip(result));
    expect(error).toMatchObject({ _tag: "NetworkError", cause: "socket hang up at 10.0.0.4" });
    expect(error.message).toContain("read product");
    expect(error.message).not.toContain("10.0.0.4");
  });
});

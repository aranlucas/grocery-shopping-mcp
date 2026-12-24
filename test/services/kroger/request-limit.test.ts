import { exports } from "cloudflare:workers";
import { Effect, Result } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createKrogerClients } from "@/services/kroger/client.js";
import {
  createKrogerRequestLimiter,
  type KrogerRequestCounter,
} from "@/services/kroger/request-limit.js";
import { memoryKv } from "@test/memory-kv.js";

const LIMITS = { products: 2, locations: 1, cart: 1 };

const ok = () => Response.json({ data: [] });

const run = <T, E>(call: Effect.Effect<T, E>) => Effect.runPromise(Effect.result(call));

/** One shopper's clients, counting in the real Durable Object. */
function shopper(reply: () => Response = ok, counter: KrogerRequestCounter = shopperCounter()) {
  const sent: string[] = [];

  const clients = createKrogerClients(
    () => ({ accessToken: "token", tokenExpiresAt: Infinity }),
    memoryKv(new Map()),
    undefined,
    undefined,
    {
      limiter: createKrogerRequestLimiter(counter, LIMITS),
      fetch: async (request) => {
        sent.push(new URL(request.url).pathname);

        return reply();
      },
    },
  );

  return {
    sent,
    search: (term: string) =>
      run(
        clients.productClient.GET(
          "/v1/products",
          { params: { query: { "filter.term": term } } },
          "search products",
        ),
      ),
    stores: () => run(clients.locationClient.GET("/v1/locations", { params: {} }, "find stores")),
    addToCart: () =>
      run(clients.cartClient.PUT("/v1/cart/add", { body: { items: [] } }, "add to cart")),
  };
}

function shopperCounter() {
  return exports.CartOperations.getByName(crypto.randomUUID());
}

const failures = (results: Array<Result.Result<unknown, unknown>>) =>
  results.filter((result) => Result.isFailure(result));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("daily Kroger request limit", () => {
  it("refuses a shopper's next request without sending it, and serves another shopper", async () => {
    const heavy = shopper();
    const other = shopper();

    // Sent together, as one tool call does.
    const results = await Promise.all(["milk", "eggs", "bread", "rice"].map(heavy.search));

    expect(heavy.sent).toHaveLength(2);
    expect(failures(results)).toHaveLength(2);
    expect(failures(results)[0]).toMatchObject({ failure: { _tag: "ApiError", status: 429 } });
    expect(failures([await other.search("milk")])).toEqual([]);
  });

  it("does not count an answer from the cache", async () => {
    const { search, sent } = shopper();

    await search("milk");
    await search("milk");
    await search("milk");

    expect(failures([await search("eggs")])).toEqual([]);
    expect(sent).toHaveLength(2);
  });

  it("counts the automatic retry of a failed read", async () => {
    const { search, sent } = shopper(() => new Response(null, { status: 503 }));

    await search("milk");
    await search("eggs");

    expect(sent).toHaveLength(2);
  });

  it("counts each Kroger API separately", async () => {
    const { search, stores, addToCart, sent } = shopper();

    await search("milk");
    await search("eggs");
    await search("bread");
    await stores();
    await addToCart();

    expect(sent).toEqual(["/v1/products", "/v1/products", "/v1/locations", "/v1/cart/add"]);
  });

  it("starts again at 00:00 UTC", async () => {
    const { addToCart, sent } = shopper();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-24T23:59:59Z"));

    await addToCart();
    expect(failures([await addToCart()])).toHaveLength(1);

    clock.mockReturnValue(Date.parse("2026-12-25T00:00:00Z"));
    expect(failures([await addToCart()])).toEqual([]);
    expect(sent).toHaveLength(2);
  });

  it("waits for a slow count, so a burst cannot outrun its own limit", async () => {
    const { search, sent } = shopper(ok, {
      countKrogerRequest: async () => {
        await scheduler.wait(1500);

        return false;
      },
    });

    expect(failures([await search("milk")])).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("keeps shopping available when requests cannot be counted", async () => {
    vi.spyOn(console, "warn").mockReturnValue();

    const { search, sent } = shopper(ok, {
      countKrogerRequest: async () => {
        throw new Error("Durable Object unavailable");
      },
    });

    expect(failures([await search("milk"), await search("eggs"), await search("rice")])).toEqual(
      [],
    );
    expect(sent).toHaveLength(3);
  });
});

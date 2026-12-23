import { Effect } from "effect";
import { productClientWith } from "@test/kroger-clients.js";
import { describe, expect, it, vi } from "vitest";

import type { KrogerClients } from "@/services/kroger/client.js";
import { searchProductsForTerms, type ProductSearchRequest } from "@/services/kroger/search.js";

type SearchProgress = [number, number];

type SearchResponse = {
  data?: unknown;
  error?: unknown;
  response: Response;
};

type SearchOptions = {
  params: { query?: Record<string, string | number> };
};

type SearchGet = (path: string, options: SearchOptions) => Promise<SearchResponse>;

function productClient(get: SearchGet): KrogerClients["productClient"] {
  return productClientWith(get);
}

const requests: ProductSearchRequest[] = [
  { requestId: "item_0", term: "milk" },
  { requestId: "item_1", term: "unobtainium" },
];

describe("searchProductsForTerms", () => {
  it("keeps request identity and distinguishes an empty success from failure", async () => {
    const get = vi.fn<SearchGet>(async (_path, options) => {
      const term = String(options.params?.query?.["filter.term"] ?? "");

      if (term === "milk") {
        return {
          data: { data: [] },
          response: new Response(null, { status: 200 }),
        };
      }

      return {
        error: { reason: "Unavailable" },
        response: new Response(null, { status: 503 }),
      };
    });

    const results = await Effect.runPromise(
      searchProductsForTerms(productClient(get), requests, {
        limitPerTerm: 5,
      }),
    );

    expect(results).toEqual([
      {
        requestId: "item_0",
        term: "milk",
        status: "success",
        products: [],
      },
      {
        requestId: "item_1",
        term: "unobtainium",
        status: "failed",
        // SAFETY: Vitest consumes this asymmetric matcher; unknown avoids leaking its any return into the expected payload.
        error: expect.objectContaining({ _tag: "ApiError" }) as unknown,
      },
    ]);
    expect(results[0]).not.toHaveProperty("count");
    expect(results[1]).not.toHaveProperty("products");
  });

  it("shares identical Kroger queries within a batch while reporting each item", async () => {
    const get = vi.fn<SearchGet>(async () => ({
      data: { data: [{ upc: "0001111041700" }] },
      response: new Response(null, { status: 200 }),
    }));

    const input = [
      { requestId: "a", term: "whole milk" },
      { requestId: "b", term: "whole  milk" },
    ];

    const progress: SearchProgress[] = [];

    const batch = searchProductsForTerms(
      productClient(get),
      input,
      { limitPerTerm: 5 },
      (done, total) =>
        Effect.sync(() => {
          progress.push([done, total]);
        }),
    );

    expect(await Effect.runPromise(batch)).toEqual([
      { ...input[0], status: "success", products: [{ upc: "0001111041700" }] },
      { ...input[1], status: "success", products: [{ upc: "0001111041700" }] },
    ]);
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(get).toHaveBeenCalledTimes(1);
    await Effect.runPromise(batch);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("passes each request's term and preserves completion progress", async () => {
    const get = vi.fn<SearchGet>(async () => ({
      data: { data: [] },
      response: new Response(null, { status: 200 }),
    }));

    const progress: Array<SearchProgress> = [];

    await Effect.runPromise(
      searchProductsForTerms(
        productClient(get),
        requests,
        { limitPerTerm: 3, locationId: "70500847" },
        (completed, total) =>
          Effect.sync(() => {
            progress.push([completed, total]);
          }),
      ),
    );

    expect(get).toHaveBeenCalledTimes(2);
    expect(progress).toHaveLength(2);
    expect(progress.map((entry) => entry[1])).toEqual([2, 2]);

    for (const [, options] of get.mock.calls) {
      expect(options.params.query).toMatchObject({
        "filter.locationId": "70500847",
        "filter.fulfillment": "ais",
        "filter.limit": 3,
      });
    }
  });

  it("applies Kroger's term limits: under 3 characters fails alone, over 8 words is trimmed", async () => {
    const get = vi.fn<SearchGet>(async () => ({
      data: { data: [] },
      response: new Response(null, { status: 200 }),
    }));

    const results = await Effect.runPromise(
      searchProductsForTerms(
        productClient(get),
        [
          { requestId: "a", term: "ox" },
          {
            requestId: "b",
            term: "one two three four five six seven eight nine ten",
          },
        ],
        { limitPerTerm: 5 },
      ),
    );

    expect(results[0]).toMatchObject({
      status: "failed",
      // SAFETY: Vitest consumes this asymmetric matcher; unknown avoids leaking its any return into the expected payload.
      error: expect.objectContaining({ _tag: "ValidationError" }) as unknown,
    });
    expect(results[1]).toMatchObject({ status: "success" });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][1].params.query?.["filter.term"]).toBe(
      "one two three four five six seven eight",
    );
  });
});

describe("text search workload budget", () => {
  it("rejects more than ten requests without contacting the provider", async () => {
    const get = vi.fn<SearchGet>(async () => ({
      data: { data: [] },
      response: new Response(null, { status: 200 }),
    }));

    const input = Array.from({ length: 11 }, (_, index) => ({
      requestId: String(index),
      term: `item ${index}`,
    }));

    const results = await Effect.runPromise(
      searchProductsForTerms(productClient(get), input, {
        limitPerTerm: 5,
      }),
    );

    expect(results).toHaveLength(11);
    expect(
      results.every(
        (result) => result.status === "failed" && result.error._tag === "ValidationError",
      ),
    ).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });

  it("limits simultaneous searches to five and keeps input identities", async () => {
    let active = 0;
    let peak = 0;

    const get = vi.fn<SearchGet>(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
      active--;

      return {
        data: { data: [] },
        response: new Response(null, { status: 200 }),
      };
    });

    const input = Array.from({ length: 10 }, (_, index) => ({
      requestId: String(index),
      term: `item ${index}`,
    }));

    const results = await Effect.runPromise(
      searchProductsForTerms(productClient(get), input, {
        limitPerTerm: 20,
      }),
    );

    expect(results.map((result) => result.requestId)).toEqual(
      input.map((request) => request.requestId),
    );
    expect(get).toHaveBeenCalledTimes(10);
    expect(peak).toBe(5);
  });
});

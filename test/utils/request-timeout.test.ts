import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { NetworkError } from "@/errors.js";
import { createKrogerClients } from "@/services/kroger/client.js";

const token = () => ({ accessToken: "test-token", tokenExpiresAt: Infinity });

type ProductClient = ReturnType<typeof createKrogerClients>["productClient"];

function searchMilk(client: ProductClient) {
  return Effect.runPromise(
    Effect.result(
      client.GET("/v1/products", { params: { query: { "filter.term": "milk" } } }, "search milk"),
    ),
  );
}

describe("request deadlines", () => {
  it("aborts a stalled request and creates an independent deadline for the next request", async () => {
    const signals: AbortSignal[] = [];

    const { productClient: client } = createKrogerClients(token, null, undefined, undefined, {
      timeoutMs: 10,
      fetch: async (request) => {
        signals.push(request.signal);

        if (signals.length > 1) {
          return Response.json({ data: [] });
        }

        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(request.signal.reason), {
            once: true,
          });
        });
      },
    });

    const stalled = Result.getOrThrow(Result.flip(await searchMilk(client)));

    expect(stalled).toBeInstanceOf(NetworkError);
    expect(stalled).toMatchObject({ cause: { name: "TimeoutError" } });
    expect(Result.getOrThrow(await searchMilk(client))).toEqual({ data: [] });
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it("preserves caller cancellation", async () => {
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    controller.abort(reason);

    const { productClient: client } = createKrogerClients(
      token,
      null,
      controller.signal,
      undefined,
      {
        fetch: async (request) => {
          request.signal.throwIfAborted();

          return Response.json({ data: [] });
        },
      },
    );

    const cancelled = Result.getOrThrow(Result.flip(await searchMilk(client)));

    expect(cancelled).toBeInstanceOf(NetworkError);
    expect(cancelled).toMatchObject({ cause: reason });
  });
});

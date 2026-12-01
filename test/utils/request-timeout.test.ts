import { describe, expect, it } from "vitest";
import { createKrogerClients } from "@/services/kroger/client.js";

const token = () => ({ accessToken: "test-token", tokenExpiresAt: Infinity });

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

    await expect(
      client.GET("/v1/products", {
        params: { query: { "filter.term": "milk" } },
      }),
    ).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await expect(
      client.GET("/v1/products", {
        params: { query: { "filter.term": "milk" } },
      }),
    ).resolves.toMatchObject({
      data: { data: [] },
    });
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

    await expect(
      client.GET("/v1/products", {
        params: { query: { "filter.term": "milk" } },
      }),
    ).rejects.toThrow("caller cancelled");
  });
});

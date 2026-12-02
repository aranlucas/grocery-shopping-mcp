import { Effect } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { describe, expect, it, vi } from "vitest";
import { abortWith, provideFetch, withReadRetry, type WebFetch } from "@/utils/fetch.js";

/** Send one request through a retrying Effect HTTP client over `transport`. */
function send(request: Request, transport: WebFetch) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const client = withReadRetry(yield* HttpClient.HttpClient);

      return yield* client.execute(HttpClientRequest.fromWeb(request));
    }).pipe(abortWith(request.signal), provideFetch(transport)),
  );
}

describe("selective read retry", () => {
  it("retries a transient read once", async () => {
    const transport = vi
      .fn<WebFetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ items: [] }));

    const response = await send(new Request("https://gateway.example/pantry"), transport);

    expect(response.status).toBe(200);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "never repeats %s on upstream failure",
    async (method) => {
      const transport = vi.fn<WebFetch>().mockResolvedValue(new Response(null, { status: 503 }));

      const response = await send(
        new Request("https://gateway.example/cart", { method }),
        transport,
      );

      expect(response.status).toBe(503);
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );

  it("does not override Retry-After", async () => {
    const transport = vi
      .fn<WebFetch>()
      .mockResolvedValue(new Response(null, { status: 503, headers: { "retry-after": "60" } }));

    await send(new Request("https://gateway.example/pantry"), transport);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("cancels before a delayed retry", async () => {
    const controller = new AbortController();

    const transport = vi.fn<WebFetch>().mockImplementation(async () => {
      controller.abort(new Error("request cancelled"));

      return new Response(null, { status: 503 });
    });

    await expect(
      send(new Request("https://gateway.example/pantry", { signal: controller.signal }), transport),
    ).rejects.toThrow("request cancelled");
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

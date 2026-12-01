import { Effect, Option } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

type WebFetch = (request: Request) => Promise<Response>;

/** Run a Web Request through Effect HTTP while honoring both the fiber and caller signals. */
export function fetchWebResponse(
  request: Request,
  transport: WebFetch = (outgoing) => fetch(outgoing),
) {
  const fetcher: typeof globalThis.fetch = (input, init) => {
    const outgoing = new Request(input, init);
    const signal = AbortSignal.any([request.signal, outgoing.signal]);

    return transport(new Request(outgoing, { signal }));
  };

  return HttpClient.execute(HttpClientRequest.fromWeb(request)).pipe(
    Effect.map((response) => Option.getOrThrow(HttpClientResponse.toWeb(response))),
    Effect.mapError((error) => error.reason.cause ?? error),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, fetcher),
  );
}

/** Retry one transient GET failure within the original request deadline. */
export async function fetchWithReadRetry(request: Request): Promise<Response> {
  const response = await fetch(request);

  // Leave explicit Retry-After policies to the caller; never repeat mutations.
  if (
    request.method !== "GET" ||
    ![502, 503, 504].includes(response.status) ||
    response.headers.has("retry-after")
  ) {
    return response;
  }

  await response.body?.cancel();
  await scheduler.wait(200, { signal: request.signal });

  return fetch(request);
}

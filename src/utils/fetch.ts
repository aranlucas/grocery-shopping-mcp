import { Duration, Effect } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

export type WebFetch = (request: Request) => Promise<Response>;

const TRANSIENT_READ_STATUSES = new Set([502, 503, 504]);

const READ_RETRY_DELAY = Duration.millis(200);

/** Run an Effect HTTP program over a Web fetch, resolved at call time so test stubs apply. */
export function provideFetch(transport: WebFetch = (outgoing) => fetch(outgoing)) {
  return <A, E, R>(
    program: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, Exclude<R, HttpClient.HttpClient>> =>
    program.pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
        transport(new Request(input, init)),
      ),
    );
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;

  return reason instanceof Error ? reason : new Error(String(reason), { cause: reason });
}

/**
 * Fail with the signal's reason when it aborts. Interrupting the program aborts
 * any in-flight fetch, and a pending retry delay never starts another attempt.
 */
export function abortWith(signal: AbortSignal | undefined) {
  return <A, E, R>(program: Effect.Effect<A, E, R>): Effect.Effect<A, E | Error, R> => {
    if (!signal) {
      return program;
    }

    const aborted = Effect.callback<never, Error>((resume) => {
      const onAbort = () => resume(Effect.fail(abortReason(signal)));

      if (signal.aborted) {
        onAbort();

        return;
      }

      signal.addEventListener("abort", onAbort, { once: true });

      return Effect.sync(() => signal.removeEventListener("abort", onAbort));
    });

    return Effect.raceFirst(program, aborted);
  };
}

/**
 * Retry one transient GET failure (502/503/504). Mutations are never repeated,
 * and an explicit Retry-After policy is left to the caller.
 */
export function withReadRetry<E, R>(
  client: HttpClient.HttpClient.With<E, R>,
): HttpClient.HttpClient.With<E, R> {
  return HttpClient.transform(client, (attempt, request) =>
    Effect.flatMap(attempt, (response) =>
      request.method === "GET" &&
      TRANSIENT_READ_STATUSES.has(response.status) &&
      response.headers["retry-after"] === undefined
        ? Effect.ignore(response.arrayBuffer).pipe(
            Effect.andThen(Effect.sleep(READ_RETRY_DELAY)),
            Effect.andThen(attempt),
          )
        : Effect.succeed(response),
    ),
  );
}

/**
 * Run a Web Request through Effect HTTP and read its body. The request's signal
 * covers both, so a body that stalls after its headers still meets the deadline.
 */
export function fetchWebText(
  request: Request,
  transport: WebFetch = (outgoing) => fetch(outgoing),
) {
  return HttpClient.execute(HttpClientRequest.fromWeb(request)).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, (text) => ({ status: response.status, text })),
    ),
    Effect.mapError((error) => error.reason.cause ?? error),
    abortWith(request.signal),
    provideFetch((outgoing) =>
      transport(
        new Request(outgoing, { signal: AbortSignal.any([outgoing.signal, request.signal]) }),
      ),
    ),
  );
}

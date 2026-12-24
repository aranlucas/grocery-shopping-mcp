import { Effect, Result, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

import type { KvLike } from "../../utils/kv.js";
import type { operations as CartOperations } from "./cart.js";
import type { paths as LocationPaths } from "./location.js";
import type { paths as ProductPaths } from "./product.js";

import {
  type AppError,
  apiError,
  authError,
  invalidResponseError,
  isAppError,
  networkError,
} from "../../errors.js";
import { abortWith, provideFetch, withReadRetry, type WebFetch } from "../../utils/fetch.js";
import { safeJsonParse, safeJsonParseWithSchema } from "../../utils/json.js";
import { REQUEST_TIMEOUT_MS } from "../../utils/request-timeout.js";
import type { KrogerApi, KrogerRequestLimiter } from "./request-limit.js";

export interface KrogerTokenInfo {
  accessToken: string;
  tokenExpiresAt: number;
}

const REAUTH_MSG = "Please sign in to your MCP client again to reconnect Kroger.";

/**
 * The bearer token for this request. Auth's per-user broker serializes token
 * reads and refreshes before returning credentials, so shopping API calls only
 * use the access token obtained for the current request.
 */
export function krogerBearerToken(getTokenInfo: () => KrogerTokenInfo | null) {
  return Effect.suspend(() => {
    const tokenInfo = getTokenInfo();

    if (!tokenInfo) {
      return Effect.fail(authError(`No Kroger token available. ${REAUTH_MSG}`));
    }

    // Allow one minute of clock skew.
    if (Date.now() - 60_000 >= tokenInfo.tokenExpiresAt) {
      return Effect.fail(authError(`Kroger access token has expired. ${REAUTH_MSG}`));
    }

    return Effect.succeed(tokenInfo.accessToken);
  });
}

const KROGER_CACHE_TTL_SECONDS = 600;

type KrogerCacheEntry = { status: number; body: string };

const krogerCacheEntrySchema = Schema.Struct({
  status: Schema.Finite,
  body: Schema.String,
});

/** Sort query parameters so equivalent searches share one cache entry. */
function krogerCacheKeyFor(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.sort();

  return `kroger-cache|v1|${parsed.href}`;
}

/** Defers background work past the response, like `ExecutionContext.waitUntil`. */
export type WaitUntil = (promise: Promise<unknown>) => void;

type CacheRequest = Pick<Request, "method" | "url">;

type CacheLookup = { request: CacheRequest };

type CachedExchange = CacheLookup & { response: Response };

/**
 * KV cache for Kroger GET responses. Only GET requests are ever read from or
 * written to cache; only 2xx responses are cached. KV read/write failures
 * are non-fatal — a read failure falls through to a live request, a write
 * failure is logged and swallowed. With `waitUntil`, the write runs after the
 * response is returned instead of delaying the tool call.
 */
export function createKrogerCacheMiddleware(
  kv: KvLike | null,
  ttlSeconds: number,
  waitUntil?: WaitUntil,
) {
  return {
    onRequest(this: void, { request }: CacheLookup): Effect.Effect<Response | null> {
      if (!kv || request.method !== "GET") {
        return Effect.succeed(null);
      }

      const key = krogerCacheKeyFor(request.url);

      return Effect.tryPromise(() => kv.get(key)).pipe(
        Effect.map((raw) => {
          if (!raw) {
            return null;
          }

          const entry = safeJsonParseWithSchema(raw, krogerCacheEntrySchema);

          if (Result.isFailure(entry)) {
            return null;
          }

          return new Response(entry.success.body, {
            status: entry.success.status,
            headers: { "content-type": "application/json" },
          });
        }),
        Effect.orElseSucceed(() => null),
      );
    },

    onResponse(this: void, { request, response }: CachedExchange) {
      if (!kv || request.method !== "GET" || !response.ok) {
        return Effect.void;
      }

      const key = krogerCacheKeyFor(request.url);
      const copy = response.clone();
      const { status } = response;

      const write = Effect.tryPromise(async () => {
        const entry: KrogerCacheEntry = { status, body: await copy.text() };

        await kv.put(key, JSON.stringify(entry), { expirationTtl: ttlSeconds });
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() =>
            console.warn("Kroger response cache write failed (non-fatal):", error.cause),
          ),
        ),
      );

      if (waitUntil) {
        return Effect.sync(() => waitUntil(Effect.runPromise(write)));
      }

      return write;
    },
  };
}

type SupportedReads = Pick<LocationPaths, "/v1/locations" | "/v1/locations/{locationId}"> &
  Pick<ProductPaths, "/v1/products" | "/v1/products/{id}">;

type ReadPath = keyof SupportedReads;

type ReadOperation<P extends ReadPath> = SupportedReads[P]["get"];

type Payload<P extends ReadPath> =
  ReadOperation<P>["responses"][200]["content"]["application/json"];

type AddBody = NonNullable<
  CartOperations["putCarts"]["requestBody"]
>["content"]["application/json"];

type KrogerReadOptions<P extends ReadPath> = {
  params: ReadOperation<P>["parameters"];
};

type RequestOptions = {
  params?: {
    query?: Record<string, string | number | undefined>;
    path?: Record<string, string>;
  };
  body?: AddBody;
  headers?: Record<string, string>;
};

type KrogerClientOptions = {
  baseUrl?: string;
  fetch?: WebFetch;
  timeoutMs?: number;
  /** Asked before every request sent to Kroger, retries included. Cached answers are free. */
  limiter?: KrogerRequestLimiter;
};

type KrogerReply = { status: number; text: string };

/** Map a Kroger reply to its JSON payload, or to the typed failure the model should see. */
function decodeReply<T>(
  { status, text }: KrogerReply,
  operation: string,
): Effect.Effect<T, AppError> {
  const ok = status >= 200 && status < 300;

  if (!ok) {
    const detail = text ? Result.getOrElse(safeJsonParse(text), () => text) : undefined;

    return Effect.fail(apiError(`Failed to ${operation}`, detail, status));
  }

  if (!text) {
    // SAFETY: The generated SDK includes undefined in T for no-content endpoints.
    return Effect.succeed(undefined as T);
  }

  return Effect.try({
    // SAFETY: The selected Kroger OpenAPI operation defines the expected JSON response.
    try: () => JSON.parse(text) as T,
    catch: (cause) =>
      invalidResponseError(`${operation}: upstream returned malformed JSON.`, cause),
  });
}

/**
 * Kroger API clients. Each call names its operation for model-facing errors and
 * returns the typed payload, failing with an `AppError`:
 * - `AuthError` for a missing, expired or rejected token;
 * - `ApiError` for a non-2xx reply, with the provider body as `detail`, or for a shopper
 *   over the daily request limit;
 * - `InvalidResponseError` for malformed JSON;
 * - `NetworkError` for transport failures, the request deadline and caller cancellation.
 */
export function createKrogerClients(
  getTokenInfo: () => KrogerTokenInfo | null,
  kv: KvLike | null = null,
  signal?: AbortSignal,
  waitUntil?: WaitUntil,
  options: KrogerClientOptions = {},
) {
  const cache = createKrogerCacheMiddleware(kv, KROGER_CACHE_TTL_SECONDS, waitUntil);
  const timeout = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  const limiter = options.limiter ?? (() => Effect.void);

  const request = <T>(
    api: KrogerApi,
    method: "GET" | "PUT",
    path: string,
    args: RequestOptions,
    operation: string,
    cacheable: boolean,
  ): Effect.Effect<T, AppError> => {
    const url = new URL(
      path.replaceAll(/\{([^}]+)\}/g, (_, key: string) =>
        encodeURIComponent(args.params?.path?.[key] ?? ""),
      ),
      options.baseUrl ?? "https://api.kroger.com",
    );

    for (const [key, value] of Object.entries(args.params?.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }

    const cacheKey = { method, url: url.href };

    const live = (token: string) =>
      Effect.gen(function* () {
        const counted = HttpClient.transform(yield* HttpClient.HttpClient, (send) =>
          Effect.andThen(limiter(api), send),
        );

        const client = withReadRetry(counted);

        let outgoing = HttpClientRequest.make(method)(url).pipe(
          HttpClientRequest.setHeaders(args.headers ?? {}),
          HttpClientRequest.bearerToken(token),
        );

        if (args.body !== undefined) {
          outgoing = HttpClientRequest.bodyJsonUnsafe(outgoing, args.body);
        }

        const response = yield* client.execute(outgoing);

        if (response.status === 401) {
          return yield* Effect.fail(authError(`Kroger rejected the access token. ${REAUTH_MSG}`));
        }

        const text = response.status === 204 ? "" : yield* response.text;

        const payload = yield* decodeReply<T>({ status: response.status, text }, operation);

        if (cacheable && kv && text) {
          yield* cache.onResponse({
            request: cacheKey,
            response: new Response(text, { status: response.status }),
          });
        }

        return payload;
      }).pipe(
        Effect.timeout(timeout),
        abortWith(signal),
        Effect.mapError((error) => {
          const cause = HttpClientError.isHttpClientError(error)
            ? (error.reason.cause ?? error)
            : error;

          // A typed failure from the transport keeps its recovery contract.
          return isAppError(cause)
            ? cause
            : networkError(`Could not reach Kroger to ${operation}. Retry shortly.`, cause);
        }),
        provideFetch(options.fetch),
      );

    return Effect.gen(function* () {
      const token = yield* krogerBearerToken(getTokenInfo);
      const cached = cacheable ? yield* cache.onRequest({ request: cacheKey }) : null;

      if (!cached) {
        return yield* live(token);
      }

      const text = yield* Effect.promise(() => cached.text());

      return yield* decodeReply<T>({ status: cached.status, text }, operation);
    });
  };

  const catalogRead =
    <Allowed extends ReadPath>(api: KrogerApi) =>
    <P extends Allowed>(path: P, args: KrogerReadOptions<NoInfer<P>>, operation: string) =>
      request<Payload<P>>(api, "GET", path, args, operation, true);

  return {
    cartClient: {
      PUT: (
        path: "/v1/cart/add",
        args: Pick<RequestOptions, "body" | "headers">,
        operation: string,
      ) => request<undefined>("cart", "PUT", path, args, operation, false),
    },
    locationClient: {
      GET: catalogRead<"/v1/locations" | "/v1/locations/{locationId}">("locations"),
    },
    productClient: { GET: catalogRead<"/v1/products" | "/v1/products/{id}">("products") },
  };
}

export type KrogerClients = ReturnType<typeof createKrogerClients>;

import { Effect, Result, Schema } from "effect";
import { withRequestDeadline } from "../../utils/request-timeout.js";
import { fetchWebResponse, fetchWithReadRetry } from "../../utils/fetch.js";

import type { KvLike } from "../../utils/kv.js";
import type { operations as CartOperations, paths as CartPaths } from "./cart.js";
import type { paths as IdentityPaths } from "./identity.js";
import type { paths as LocationPaths } from "./location.js";
import type { paths as ProductPaths } from "./product.js";

import { safeJsonParse, safeJsonParseWithSchema } from "../../utils/json.js";
import { safeStorage } from "../../utils/result.js";

export interface KrogerTokenInfo {
  accessToken: string;
  tokenExpiresAt: number;
}

export class KrogerTokenExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KrogerTokenExpiredError";
  }
}

const REAUTH_MSG = "Please sign in to your MCP client again to reconnect Kroger.";

type KrogerRequest = { request: Request };

type KrogerResponse = KrogerRequest & { response: Response };

/**
 * Middleware that adds Kroger Bearer tokens to requests.
 * Auth's per-user broker serializes token reads and refreshes before returning credentials.
 * Shopping API calls only use the access token obtained for the current request.
 */
export function createKrogerAuthMiddleware(getTokenInfo: () => KrogerTokenInfo | null) {
  return {
    async onRequest(this: void, { request }: KrogerRequest): Promise<Request> {
      const tokenInfo = getTokenInfo();

      if (!tokenInfo) {
        throw new KrogerTokenExpiredError(`No Kroger token available. ${REAUTH_MSG}`);
      }

      // Allow one minute of clock skew.
      if (Date.now() - 60_000 >= tokenInfo.tokenExpiresAt) {
        throw new KrogerTokenExpiredError(`Kroger access token has expired. ${REAUTH_MSG}`);
      }

      request.headers.set("Authorization", `Bearer ${tokenInfo.accessToken}`);

      return request;
    },

    async onResponse(this: void, { response }: KrogerResponse) {
      if (response.status === 401) {
        throw new KrogerTokenExpiredError(`Kroger rejected the access token. ${REAUTH_MSG}`);
      }

      return response;
    },
  };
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

/**
 * Generic KV-cache middleware for Kroger GET responses, structured like
 * `createKrogerAuthMiddleware`. Only GET requests are ever read from or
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
    async onRequest(this: void, { request }: KrogerRequest): Promise<Response | undefined> {
      if (!kv || request.method !== "GET") {
        return undefined;
      }

      const key = krogerCacheKeyFor(request.url);

      const cacheResult = await safeStorage(() => kv.get(key), "read Kroger response cache");

      const raw = Result.isSuccess(cacheResult) ? cacheResult.success : null;

      if (!raw) {
        return undefined;
      }

      const parseResult = safeJsonParseWithSchema(raw, krogerCacheEntrySchema);

      const entry: KrogerCacheEntry | null = Result.isSuccess(parseResult)
        ? parseResult.success
        : null;

      if (!entry) {
        return undefined;
      }

      return new Response(entry.body, {
        status: entry.status,
        headers: { "content-type": "application/json" },
      });
    },

    async onResponse(this: void, { request, response }: KrogerResponse) {
      if (!kv || request.method !== "GET" || !response.ok) {
        return;
      }

      const key = krogerCacheKeyFor(request.url);
      const copy = response.clone();
      const { status } = response;

      const write = safeStorage(async () => {
        const entry: KrogerCacheEntry = { status, body: await copy.text() };
        await kv.put(key, JSON.stringify(entry), {
          expirationTtl: ttlSeconds,
        });
      }, "write Kroger response cache").then(
        Result.mapError((error) => {
          console.warn("Kroger response cache write failed (non-fatal):", error.message);

          return error;
        }),
      );

      if (waitUntil) {
        waitUntil(Promise.resolve(write));
      } else {
        await write;
      }
    },
  };
}

type SupportedReads = Pick<CartPaths, "/v1/carts/{id}"> &
  Pick<IdentityPaths, "/v1/identity/profile"> &
  Pick<LocationPaths, "/v1/locations" | "/v1/locations/{locationId}"> &
  Pick<ProductPaths, "/v1/products" | "/v1/products/{id}">;

type ReadPath = keyof SupportedReads;

type ReadOperation<P extends ReadPath> = SupportedReads[P]["get"];

type Payload<P extends ReadPath> =
  ReadOperation<P>["responses"][200]["content"]["application/json"];

type AddBody = NonNullable<
  CartOperations["putCarts"]["requestBody"]
>["content"]["application/json"];

export type KrogerReadOptions<P extends ReadPath> = {
  params: ReadOperation<P>["parameters"];
  signal?: AbortSignal;
};

type RequestOptions = {
  params?: {
    query?: Record<string, string | number | undefined>;
    path?: Record<string, string>;
  };
  body?: AddBody;
  headers?: HeadersInit;
  signal?: AbortSignal;
};

type ApiResponse<T> = { data?: T; error?: unknown; response: Response };

type KrogerClientOptions = {
  baseUrl?: string;
  fetch?: (request: Request) => Promise<Response>;
  timeoutMs?: number;
};

export function createKrogerClients(
  getTokenInfo: () => KrogerTokenInfo | null,
  kv: KvLike | null = null,
  signal?: AbortSignal,
  waitUntil?: WaitUntil,
  options: KrogerClientOptions = {},
) {
  const auth = createKrogerAuthMiddleware(getTokenInfo);
  const cache = createKrogerCacheMiddleware(kv, KROGER_CACHE_TTL_SECONDS, waitUntil);
  const transport = options.fetch ?? fetchWithReadRetry;

  const request = <T>(
    method: "GET" | "PUT",
    path: string,
    args: RequestOptions,
    cacheable: boolean,
  ) => {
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

    const headers = new Headers(args.headers);
    const body = args.body === undefined ? undefined : JSON.stringify(args.body);

    if (body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const outgoing = withRequestDeadline(
      new Request(
        url,
        method === "PUT"
          ? { method, headers, body, signal: args.signal }
          : { method, headers, signal: args.signal },
      ),
      signal,
      options.timeoutMs,
    );

    const execute = Effect.gen(function* () {
      const authorized = yield* Effect.promise(() => auth.onRequest({ request: outgoing }));

      const cached = cacheable
        ? yield* Effect.promise(() => cache.onRequest({ request: authorized }))
        : undefined;

      let webResponse = cached;

      if (!webResponse) {
        const liveResponse = yield* fetchWebResponse(authorized, transport);
        webResponse = liveResponse;

        yield* Effect.promise(() =>
          auth.onResponse({ request: authorized, response: liveResponse }),
        );

        if (cacheable) {
          yield* Effect.promise(() =>
            cache.onResponse({ request: authorized, response: liveResponse }),
          );
        }
      }

      const text =
        webResponse.status === 204 ? "" : yield* Effect.promise(() => webResponse.text());

      if (!text) {
        return { response: webResponse } satisfies ApiResponse<T>;
      }

      if (!webResponse.ok) {
        const parsed = safeJsonParse(text);

        return { response: webResponse, error: Result.getOrElse(parsed, () => text) };
      }

      // SAFETY: The selected Kroger OpenAPI operation defines the expected JSON response.
      return { response: webResponse, data: JSON.parse(text) as T };
    });

    return Effect.runPromise(execute);
  };

  const read =
    <Allowed extends ReadPath>(cacheable: boolean) =>
    <P extends Allowed>(path: P, args: KrogerReadOptions<NoInfer<P>>) =>
      request<Payload<P>>("GET", path, args, cacheable);

  return {
    cartClient: {
      GET: read<"/v1/carts/{id}">(false),
      PUT: (path: "/v1/cart/add", args: Pick<RequestOptions, "body" | "headers" | "signal">) =>
        request<undefined>("PUT", path, args, false),
    },
    identityClient: { GET: read<"/v1/identity/profile">(false) },
    locationClient: { GET: read<"/v1/locations" | "/v1/locations/{locationId}">(true) },
    productClient: { GET: read<"/v1/products" | "/v1/products/{id}">(true) },
  };
}

export type KrogerClients = ReturnType<typeof createKrogerClients>;

import * as Sentry from "@sentry/cloudflare";
import { createMcpProtectedRequestHandler } from "@better-auth/mcp";
import { createResourceServerChallenge, metadataResponse } from "@better-auth/oauth-provider";
import { parseAccessTokenAuthorization } from "better-auth/oauth2";
import { APIError } from "better-call";
import { Cause, Context, Effect, ErrorReporter, Layer } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import type { AppEnv } from "./env.js";
import { buildServer, SERVER_INFO, SERVER_OPTIONS, type ShoppingRequest } from "./composition.js";
import { krogerToken } from "./services/kroger-token.js";
import {
  authSettings,
  accessTokenOptions,
  shoppingIdentity,
  mcpSettings,
} from "./services/better-auth.js";

class WorkerBindings extends Context.Service<WorkerBindings, AppEnv>()("shopping/WorkerBindings") {}

type BackgroundTask = (promise: Promise<unknown>) => void;

const WaitUntil = Context.Reference<BackgroundTask | null>("shopping/WaitUntil", {
  defaultValue: () => null,
});

const INVALID_ACCESS_TOKEN = "The MCP access token is invalid or expired.";
const RECONNECT_KROGER = "Sign in again to reconnect Kroger.";

function withInvalidTokenChallenge(response: Response, description: string): Response {
  const challenge = response.headers.get("WWW-Authenticate");

  if (
    response.status === 401 &&
    challenge?.startsWith("Bearer ") &&
    !challenge.includes('error="')
  ) {
    response.headers.set(
      "WWW-Authenticate",
      `${challenge}, error="invalid_token", error_description="${description}"`,
    );
  }

  return response;
}

function unauthorized(resource: string, message: string) {
  const challenge = createResourceServerChallenge(
    new APIError("UNAUTHORIZED", { message }),
    resource,
    { challengeScopes: ["mcp:tools"] },
  );

  if (!challenge) {
    throw new Error("Unable to build authentication challenge");
  }

  return withInvalidTokenChallenge(
    Response.json(
      {
        jsonrpc: "2.0",
        error: { code: -32000, message: challenge.message },
        id: null,
      },
      { status: challenge.statusCode, headers: challenge.headers },
    ),
    message,
  );
}

const landing = HttpRouter.add(
  "GET",
  "/",
  HttpServerResponse.text(
    "Shopping MCP: connect your AI client to /mcp and sign in to link Kroger.",
  ),
);

const discovery = Effect.gen(function* () {
  const env = yield* WorkerBindings;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const headers = { "Access-Control-Allow-Origin": "*" };

  if (request.method === "OPTIONS") {
    return HttpServerResponse.empty({
      status: 204,
      headers: { ...headers, "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS" },
    });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return HttpServerResponse.empty({ status: 404 });
  }

  const settings = authSettings(env);

  const response = metadataResponse({
    resource: mcpSettings(env).resource,
    authorization_servers: [settings.issuer],
    scopes_supported: ["mcp:tools"],
    bearer_methods_supported: ["header"],
  });

  response.headers.set("Access-Control-Allow-Origin", "*");

  return HttpServerResponse.fromWeb(response);
});

async function authorize(env: AppEnv, request: Request): Promise<ShoppingRequest | Response> {
  const resource = env.MCP_RESOURCE_URL;
  const options = accessTokenOptions(env, resource);
  const authorization = parseAccessTokenAuthorization(request.headers.get("Authorization"));
  let shopper: ShoppingRequest | undefined;

  const verify = createMcpProtectedRequestHandler(
    {
      issuer: options.verifyOptions.issuer,
      audience: options.verifyOptions.audience,
      jwksUrl: options.jwksUrl,
      jwtVerifyOptions: options.verifyOptions,
      requiredScopes: options.requiredScopes,
    },
    async (verifiedRequest, claims) => {
      const identity = shoppingIdentity(options.verifyOptions.issuer, claims);

      if (!identity || !authorization?.token) {
        return unauthorized(resource, INVALID_ACCESS_TOKEN);
      }

      const token = await krogerToken(env, identity.props.subject);

      if (!token) {
        return unauthorized(resource, RECONNECT_KROGER);
      }

      shopper = {
        props: { id: identity.props.id, ...token },
        clientId: identity.clientId,
        signal: verifiedRequest.signal,
      };

      return new Response(null, { status: 204 });
    },
  );

  const response = await verify(request);

  return (
    shopper ??
    (authorization?.scheme === "Bearer" && authorization.token
      ? withInvalidTokenChallenge(response, INVALID_ACCESS_TOKEN)
      : response)
  );
}

const mcp = Effect.gen(function* () {
  const env = yield* WorkerBindings;
  const incoming = yield* HttpServerRequest.HttpServerRequest;
  const settings = mcpSettings(env);
  const origin = incoming.headers.origin;
  const resource = new URL(settings.resource);
  const request = yield* HttpServerRequest.toWeb(incoming);

  if (origin !== undefined && !settings.allowedOrigins.includes(origin)) {
    return HttpServerResponse.text("Origin not allowed", { status: 403 });
  }

  if ((incoming.headers.host ?? new URL(request.url).host) !== resource.host) {
    return HttpServerResponse.text("Host not allowed", { status: 403 });
  }

  const headers: Record<string, string> =
    origin === undefined
      ? {}
      : {
          "Access-Control-Allow-Origin": origin,
          Vary: "Origin",
        };

  if (incoming.method === "OPTIONS") {
    const requestedHeaders = incoming.headers["access-control-request-headers"];

    const preflight = new Headers(headers);
    preflight.set("Access-Control-Allow-Methods", "POST,OPTIONS");

    if (requestedHeaders) {
      preflight.set("Access-Control-Allow-Headers", requestedHeaders);
      preflight.append("Vary", "Access-Control-Request-Headers");
    }

    return HttpServerResponse.empty({ status: 204, headers: preflight });
  }

  const corsHeaders = { ...headers, "Access-Control-Expose-Headers": "WWW-Authenticate" };

  if (incoming.method !== "POST") {
    return HttpServerResponse.empty({ status: 404, headers: corsHeaders });
  }

  const shopper = yield* Effect.promise(() => authorize(env, request));

  if (shopper instanceof Response) {
    return HttpServerResponse.setHeaders(HttpServerResponse.fromWeb(shopper), corsHeaders);
  }

  const waitUntil = yield* WaitUntil;
  const registrations = yield* buildServer(env, shopper, waitUntil ?? undefined);
  const router = yield* HttpRouter.make;
  yield* Layer.build(
    McpServer.layerHttpRequestScoped({
      ...SERVER_INFO,
      ...SERVER_OPTIONS,
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
      allowedOrigins: settings.allowedOrigins,
      registrations: registrations.layer(),
    }).pipe(Layer.provide(Layer.succeed(HttpRouter.HttpRouter, router))),
  );

  return HttpServerResponse.setHeaders(yield* router.asHttpEffect(), corsHeaders);
});

const reportFailure = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.catchCause(program, (cause) =>
    Effect.sync(() => {
      console.error("Shopping request failed", Cause.pretty(cause));

      Sentry.captureException(Cause.squash(cause));

      return HttpServerResponse.jsonUnsafe({ error: "service_unavailable" }, { status: 503 });
    }),
  );

const mcpReporter = ErrorReporter.layer([
  ErrorReporter.make(({ error }) => {
    console.error("MCP handler failed", error);
    Sentry.captureException(error);
  }),
]);

const handle = HttpRouter.toWebHandler(
  Layer.mergeAll(
    landing,
    HttpRouter.add("*", "/.well-known/oauth-protected-resource", reportFailure(discovery)),
    HttpRouter.add("*", "/.well-known/oauth-protected-resource/mcp", reportFailure(discovery)),
    HttpRouter.add("*", "/mcp", reportFailure(mcp)),
  ).pipe(Layer.provideMerge(mcpReporter)),
  { disableLogger: true, routerConfig: { ignoreTrailingSlash: false, caseSensitive: true } },
).handler;

export const app = {
  request(path: string, init: RequestInit | undefined, env: AppEnv) {
    return fetch(new Request(new URL(path, env.MCP_RESOURCE_URL), init), env);
  },
};

function fetch(request: Request, env: AppEnv, execution?: ExecutionContext) {
  const services = Context.make(WorkerBindings, env).pipe(
    Context.add(WaitUntil, execution ? (promise) => execution.waitUntil(promise) : null),
  );

  return handle(request, services);
}

export default Sentry.withSentry(
  (env: AppEnv) => ({ dsn: env.SENTRY_DSN, enabled: Boolean(env.SENTRY_DSN) }),
  { fetch } satisfies ExportedHandler<AppEnv>,
);

import { Effect, type Result } from "effect";
import {
  type AppError,
  AppErrorException,
  apiError,
  authError,
  networkError,
  storageError,
  invalidResponseError,
} from "../errors.js";

type ApiResponse<T> = { data?: T; error?: unknown; response: Response };

/**
 * Wraps a Kroger HTTP response into an Effect Result.
 *
 * Uses `response.ok` to determine success, so 204 No Content responses are
 * handled correctly without any extra flags — `T` is inferred as `undefined`
 * for endpoints that return no body.
 */
export function fromApiResponse<T>(
  promise: Promise<ApiResponse<T>> | (() => Promise<ApiResponse<T>>),
  context: string,
): Promise<Result.Result<T, AppError>> {
  const mapFailure = (cause: unknown): AppError => {
    if (cause instanceof AppErrorException) {
      return cause.appError;
    }

    if (cause instanceof SyntaxError) {
      return invalidResponseError(`${context}: upstream returned malformed JSON.`, cause);
    }

    if (cause instanceof Error && cause.name === "KrogerTokenExpiredError") {
      return authError(cause.message);
    }

    return networkError(`Could not reach Kroger to ${context}. Retry shortly.`, cause);
  };

  const request = Effect.tryPromise({
    try: () => (typeof promise === "function" ? promise() : promise),
    catch: mapFailure,
  });

  return runResult(
    Effect.flatMap(request, ({ data, error, response }): Effect.Effect<T, AppError> => {
      if (response.status === 401) {
        return Effect.fail(authError("Authentication expired. Reconnect the MCP server."));
      }

      if (error !== undefined || !response.ok) {
        return Effect.fail(apiError(`Failed to ${context}`, error, response.status));
      }

      // SAFETY: The generated SDK includes undefined in T for no-content endpoints.
      return Effect.succeed(data as T);
    }),
  );
}

export function safeStorage<T>(
  operation: () => Promise<T>,
  context: string,
): Promise<Result.Result<T, AppError>> {
  return runResult(
    Effect.tryPromise({
      try: operation,
      catch: (cause) =>
        cause instanceof AppErrorException
          ? cause.appError
          : storageError(`Could not ${context}. Retry shortly.`, cause),
    }),
  );
}

export function runResult<T>(
  program: Effect.Effect<T, AppError>,
): Promise<Result.Result<T, AppError>> {
  return Effect.runPromise(Effect.result(program));
}

/** Resume a promise-based adapter result in the calling Effect. */
export function fromResult<T>(
  operation: () => PromiseLike<Result.Result<T, AppError>>,
): Effect.Effect<T, AppError> {
  return Effect.flatMap(Effect.promise(operation), Effect.fromResult);
}

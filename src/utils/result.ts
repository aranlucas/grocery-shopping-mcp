import { Cause, Effect } from "effect";
import { type AppError, isAppError, storageError } from "../errors.js";

/**
 * Give an adapter call the model-facing failure contract: typed failures pass
 * through, and any other failure or defect becomes `fallback(cause)`.
 * Interruption is never converted.
 */
export function orAppError(fallback: (cause: unknown) => AppError) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, AppError, R> =>
    Effect.catchCause(effect, (cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }

      const error = Cause.squash(cause);

      return Effect.fail(isAppError(error) ? error : fallback(error));
    });
}

/** `orAppError` for storage: an unexpected failure becomes a retryable `StorageError`. */
export function storage(operation: string) {
  return orAppError((cause) => storageError(`Could not ${operation}. Retry shortly.`, cause));
}

/** Run a Promise-based storage call (KV, Durable Object RPC) under `storage`. */
export function tryStorage<A>(
  operation: string,
  run: () => PromiseLike<A>,
): Effect.Effect<A, AppError> {
  return Effect.tryPromise({ try: run, catch: (cause) => cause }).pipe(storage(operation));
}

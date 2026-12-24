import { Data, Result, Schema } from "effect";

/** Narrowed cause type for error context — captures Error instances, strings, or structured data */
// Error context intentionally retains opaque upstream objects and their identity; it is never trusted as domain data.
export type ErrorCause = Error | string | Record<string, unknown> | undefined;

type ErrorFields = { readonly message: string };

type CausedErrorFields = ErrorFields & { readonly cause?: ErrorCause };

type ApiErrorFields = ErrorFields & { readonly status?: number; readonly detail?: ErrorCause };

/** API call to Kroger or external service failed */
export class ApiError extends Data.TaggedError("ApiError")<ApiErrorFields> {}

/** User is not authenticated or token is invalid */
export class AuthError extends Data.TaggedError("AuthError")<ErrorFields> {}

/** Requested resource was not found */
export class NotFoundError extends Data.TaggedError("NotFoundError")<ErrorFields> {}

/** Input validation failed (beyond Effect Schema validation) */
export class ValidationError extends Data.TaggedError("ValidationError")<ErrorFields> {}

/** D1, KV, Durable Object or other storage operation failed */
export class StorageError extends Data.TaggedError("StorageError")<CausedErrorFields> {}

/** Network/fetch failure */
export class NetworkError extends Data.TaggedError("NetworkError")<CausedErrorFields> {}

/** Upstream returned a body this server cannot parse */
export class InvalidResponseError extends Data.TaggedError(
  "InvalidResponseError",
)<CausedErrorFields> {}

/** A remote mutation may have committed. Repeating it is unsafe. */
export class MutationOutcomeUnknownError extends Data.TaggedError(
  "MutationOutcomeUnknownError",
)<CausedErrorFields> {}

/** A retry key already belongs to a different request; repeating the call cannot succeed. */
export class ConflictError extends Data.TaggedError("ConflictError")<ErrorFields> {}

/** The saved record changed after the caller read it; nothing was written. */
export class VersionConflictError extends Data.TaggedError("VersionConflictError")<ErrorFields> {}

/** The caller may see this record but needs another member's permission to do this. */
export class ForbiddenError extends Data.TaggedError("ForbiddenError")<ErrorFields> {}

export type AppError =
  | ApiError
  | AuthError
  | NotFoundError
  | ValidationError
  | StorageError
  | NetworkError
  | InvalidResponseError
  | MutationOutcomeUnknownError
  | ConflictError
  | VersionConflictError
  | ForbiddenError;

/** Stable wire codes reported to MCP clients in `structuredContent.error.code`. */
const ERROR_CODES = {
  ApiError: "API_ERROR",
  AuthError: "AUTH_ERROR",
  NotFoundError: "NOT_FOUND",
  ValidationError: "VALIDATION_ERROR",
  StorageError: "STORAGE_ERROR",
  NetworkError: "NETWORK_ERROR",
  InvalidResponseError: "INVALID_RESPONSE",
  MutationOutcomeUnknownError: "MUTATION_OUTCOME_UNKNOWN",
  ConflictError: "CONFLICT",
  VersionConflictError: "VERSION_CONFLICT",
  ForbiddenError: "FORBIDDEN",
} as const satisfies Record<AppError["_tag"], string>;

export type AppErrorCode = (typeof ERROR_CODES)[AppError["_tag"]];

export function errorCode(error: AppError): AppErrorCode {
  return ERROR_CODES[error._tag];
}

const APP_ERRORS = [
  ApiError,
  AuthError,
  NotFoundError,
  ValidationError,
  StorageError,
  NetworkError,
  InvalidResponseError,
  MutationOutcomeUnknownError,
  ConflictError,
  VersionConflictError,
  ForbiddenError,
];

/** True for any typed failure, including one thrown through a Promise-based adapter. */
export function isAppError(value: unknown): value is AppError {
  return APP_ERRORS.some((AppErrorClass) => value instanceof AppErrorClass);
}

// --- Error constructors ---

function toErrorCause(cause: unknown): ErrorCause {
  if (cause === undefined || cause === null) {
    return undefined;
  }

  if (cause instanceof Error) {
    return cause;
  }

  // Opaque error retention distinguishes primitives without interpreting or cloning third-party objects.
  if (typeof cause === "string") {
    return cause;
  }

  // Preserve arbitrary non-null error objects, including arrays, without inspecting their contents.
  if (typeof cause === "object") {
    // SAFETY: the non-null object above is retained opaquely; the dictionary contract permits only unknown property values.
    // Preserve the exported opaque ErrorCause contract, including object identity.
    return cause as Record<string, unknown>;
  }

  if (typeof cause === "function") {
    return String(cause);
  }

  if (
    typeof cause === "number" ||
    typeof cause === "boolean" ||
    typeof cause === "bigint" ||
    typeof cause === "symbol"
  ) {
    return String(cause);
  }

  return undefined;
}

export const apiError = (message: string, cause?: unknown, status?: number): ApiError =>
  new ApiError({ message, detail: toErrorCause(cause), status });

export const authError = (message: string): AuthError => new AuthError({ message });

export const notFoundError = (message: string): NotFoundError => new NotFoundError({ message });

export const validationError = (message: string): ValidationError =>
  new ValidationError({ message });

export const storageError = (message: string, cause?: unknown): StorageError =>
  new StorageError({ message, cause: toErrorCause(cause) });

export const networkError = (message: string, cause?: unknown): NetworkError =>
  new NetworkError({ message, cause: toErrorCause(cause) });

export const invalidResponseError = (message: string, cause?: unknown): InvalidResponseError =>
  new InvalidResponseError({ message, cause: toErrorCause(cause) });

export const mutationOutcomeUnknown = (
  message: string,
  cause?: unknown,
): MutationOutcomeUnknownError =>
  new MutationOutcomeUnknownError({ message, cause: toErrorCause(cause) });

export const conflictError = (message: string): ConflictError => new ConflictError({ message });

export const versionConflictError = (message: string): VersionConflictError =>
  new VersionConflictError({ message });

export const forbiddenError = (message: string): ForbiddenError => new ForbiddenError({ message });

/** Actionable recovery metadata for MCP consumers, without upstream details. */
export function errorRecovery(
  error: AppError,
):
  | "reconnect"
  | "retry_later"
  | "check_cart"
  | "reload"
  | "ask_owner"
  | "correct_input"
  | "contact_support" {
  switch (error._tag) {
    case "AuthError":
      return "reconnect";
    case "MutationOutcomeUnknownError":
    case "ConflictError":
      return "check_cart";
    case "VersionConflictError":
      return "reload";
    case "ForbiddenError":
      return "ask_owner";
    case "ValidationError":
    case "NotFoundError":
      return "correct_input";
    case "ApiError":
      return error.status === 429 || (error.status ?? 0) >= 500 ? "retry_later" : "correct_input";
    case "NetworkError":
    case "StorageError":
      return "retry_later";
    case "InvalidResponseError":
      return "contact_support";
    default: {
      const unexpected: never = error;
      throw new Error(`Unknown error kind: ${JSON.stringify(unexpected)}`);
    }
  }
}

const MAX_UPSTREAM_REASON_CHARS = 200;

/** Provider reason fields: Kroger's `errors.reason`, then OAuth and generic shapes. */
const upstreamReasonSchema = Schema.Union([
  Schema.Struct({ errors: Schema.Struct({ reason: Schema.String }) }),
  Schema.Struct({ error_description: Schema.String }),
  Schema.Struct({ reason: Schema.String }),
  Schema.Struct({ message: Schema.String }),
]);

function reasonOf(body: typeof upstreamReasonSchema.Type): string {
  if ("errors" in body) {
    return body.errors.reason;
  }

  if ("error_description" in body) {
    return body.error_description;
  }

  return "reason" in body ? body.reason : body.message;
}

/** The provider's human-readable reason; never the raw payload. */
function upstreamReason(detail: ErrorCause): string | undefined {
  if (typeof detail !== "object" || detail instanceof Error) {
    return undefined;
  }

  const parsed = Schema.decodeUnknownResult(upstreamReasonSchema)(detail);

  const reason = Result.isSuccess(parsed)
    ? reasonOf(parsed.success).trim().slice(0, MAX_UPSTREAM_REASON_CHARS)
    : "";

  return reason.length > 0 ? reason : undefined;
}

/**
 * Text shown to the model. Causes and raw upstream payloads stay server-side;
 * only a client error's provider reason is shown because it tells the model
 * what to correct.
 */
export function formatAppError(error: AppError): string {
  if (error._tag === "ApiError" && error.status !== undefined && error.status < 500) {
    const reason = error.detail === undefined ? undefined : upstreamReason(error.detail);

    if (reason) {
      return `${error.message}: ${reason}`;
    }
  }

  return error.message;
}

/** Server-side diagnostics retained by an error, if any. */
export function errorDiagnostics(error: AppError): ErrorCause {
  switch (error._tag) {
    case "ApiError":
      return error.detail;
    case "StorageError":
    case "NetworkError":
    case "InvalidResponseError":
    case "MutationOutcomeUnknownError":
      return error.cause;
    case "AuthError":
    case "NotFoundError":
    case "ValidationError":
    case "ConflictError":
    case "VersionConflictError":
    case "ForbiddenError":
      return undefined;
  }
}

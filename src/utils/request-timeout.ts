export const REQUEST_TIMEOUT_MS = 10_000;

/** A fresh deadline for each request, combined with caller cancellation. */
export function withRequestDeadline(
  request: Request,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Request {
  return new Request(request, {
    signal: AbortSignal.any([
      request.signal,
      AbortSignal.timeout(timeoutMs),
      ...(signal ? [signal] : []),
    ]),
  });
}

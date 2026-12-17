/**
 * Safe abort-signal helpers for Server-Sent Events (SSE) API routes.
 *
 * Under Bun + Nitro + SolidStart v2, `event.request.signal` can be `undefined`
 * on wrapped/proxied request objects. Always guard signal access with these
 * helpers and pair them with `ReadableStream.cancel()` for leak-free cleanup.
 */

export function getRequestAbortSignal(
  request: Request | undefined | null
): AbortSignal | null {
  const sig = (request as any)?.signal;
  if (sig && typeof sig === "object" && typeof sig.addEventListener === "function") {
    return sig as AbortSignal;
  }
  return null;
}

/**
 * Attaches a one-shot `abort` listener when a valid `AbortSignal` is present on `request`.
 * Returns `true` if the signal was already aborted (after calling `onAbort`), and `false`
 * otherwise — never throwing when `request` or `request.signal` is undefined.
 */
export function attachAbortListener(
  request: Request | undefined | null,
  onAbort: () => void
): boolean {
  const signal = getRequestAbortSignal(request);
  if (!signal) return false;
  if (signal.aborted) {
    onAbort();
    return true;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return false;
}

export const SSE_RESPONSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

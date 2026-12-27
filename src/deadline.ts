export function checkTimeout(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)
    throw new RangeError("Invalid timeout");
  return ms;
}

/** Keep the process alive while waiting, then release the timer on completion. */
export async function withDeadline<T>(
  ms: number,
  caller: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  caller?.throwIfAborted();
  const deadline = new AbortController();
  const signal = caller
    ? AbortSignal.any([caller, deadline.signal])
    : deadline.signal;
  const timer = setTimeout(
    () => deadline.abort(new DOMException("Request timed out", "TimeoutError")),
    ms,
  );
  try {
    return await run(signal);
  } catch (error) {
    // Node HTTP reports different errors before and after response headers.
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

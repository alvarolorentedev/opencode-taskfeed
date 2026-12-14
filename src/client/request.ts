function abortedError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  return new DOMException("Taskfeed request was cancelled", "AbortError")
}

function timeoutError(): Error {
  const error = new Error("Taskfeed request timed out")
  error.name = "TimeoutError"
  return error
}

/**
 * Bounds one native client request, propagates owner disposal to its abort signal, and rejects with a
 * TimeoutError even when the underlying RPC ignores that signal.
 */
export async function withRequestTimeout<T>(
  parent: AbortSignal,
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parent.aborted) throw abortedError(parent)
  const timeout = new AbortController()
  const signal = AbortSignal.any([parent, timeout.signal])
  const interruption = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(abortedError(signal)), { once: true })
  })
  const timer = setTimeout(() => timeout.abort(timeoutError()), timeoutMs)
  try {
    return await Promise.race([request(signal), interruption])
  } finally {
    clearTimeout(timer)
  }
}

function abortedError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  return new DOMException("Taskfeed request was cancelled", "AbortError")
}

/** Bounds one native client request and propagates owner disposal to its fetch signal. */
export async function withRequestTimeout<T>(
  parent: AbortSignal,
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parent.aborted) throw abortedError(parent)
  const controller = new AbortController()
  let rejectInterruption!: (error: Error) => void
  const interruption = new Promise<never>((_resolve, reject) => {
    rejectInterruption = reject
  })
  const abort = () => {
    controller.abort(parent.reason)
    rejectInterruption(abortedError(parent))
  }
  parent.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(() => {
    const error = new Error("Taskfeed request timed out")
    error.name = "TimeoutError"
    controller.abort(error)
    rejectInterruption(error)
  }, timeoutMs)
  try {
    return await Promise.race([request(controller.signal), interruption])
  } finally {
    clearTimeout(timer)
    parent.removeEventListener("abort", abort)
  }
}

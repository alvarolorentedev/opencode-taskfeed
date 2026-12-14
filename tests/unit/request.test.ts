import { describe, expect, it, vi } from "vitest"
import { withRequestTimeout } from "../../src/client/request.js"

describe("withRequestTimeout", () => {
  it("propagates owner cancellation to the request signal and rejects with its reason", async () => {
    const owner = new AbortController()
    const request = vi.fn(
      (signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason))
        }),
    )
    const pending = withRequestTimeout(owner.signal, 10_000, request)
    owner.abort(new Error("left the view"))
    await expect(pending).rejects.toThrow("left the view")
    expect(request).toHaveBeenCalledOnce()
  })

  it("rejects with TimeoutError even when the request ignores its signal", async () => {
    const request = vi.fn(() => new Promise<void>(() => undefined))
    await expect(withRequestTimeout(new AbortController().signal, 10, request)).rejects.toMatchObject({
      name: "TimeoutError",
      message: "Taskfeed request timed out",
    })
  })

  it("returns the result and passes request failures through", async () => {
    const signal = new AbortController().signal
    await expect(withRequestTimeout(signal, 1_000, async () => 42)).resolves.toBe(42)
    await expect(
      withRequestTimeout(signal, 1_000, async () => {
        throw new Error("rpc failed")
      }),
    ).rejects.toThrow("rpc failed")
  })

  it("does not start a request when the owner is already cancelled", async () => {
    const owner = new AbortController()
    owner.abort(new Error("already gone"))
    const request = vi.fn(async () => 1)
    await expect(withRequestTimeout(owner.signal, 1_000, request)).rejects.toThrow("already gone")
    expect(request).not.toHaveBeenCalled()
  })
})

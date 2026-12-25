import { describe, expect, it, vi } from "vitest"
import type { RateLimitStore } from "@xonava/core/rate-limit"
import { requestIo } from "../requestIo"
import { idempotentConfig, makeWrite, scriptedPort } from "./writeHandlerHarness"

describe("requestIo", () => {
  it("carries the request's signal and a valid RFC 3339 deadline as an io context", () => {
    const signal = new AbortController().signal
    const io = requestIo({ signal, deadline: "2030-01-01T00:00:00.000Z" })
    expect(io.signal).toBe(signal)
    expect(io.deadline?.expiresAt).toEqual(new Date("2030-01-01T00:00:00.000Z"))
    expect(Object.isFrozen(io)).toBe(true)
  })

  it("has no deadline when the request has none or carries one that is not an instant", () => {
    const signal = new AbortController().signal
    expect(requestIo({ signal })).toEqual({ signal })
    expect(requestIo({ signal, deadline: "not a date" })).toEqual({ signal })
  })
})

describe("HTTP write handler io", () => {
  const send = (h: ReturnType<typeof makeWrite>, signal: AbortSignal) => h.handler(new Request("https://example.test/things", { method: "POST", headers: { "Idempotency-Key": "key-1" }, signal }))

  it("hands the request's signal to the idempotency reservation", async () => {
    const h = makeWrite(idempotentConfig())
    const controller = new AbortController()
    expect((await send(h, controller.signal)).status).toBe(200)
    expect(h.port.acquire).toHaveBeenCalledTimes(1)
    const io = (h.port.acquire.mock.calls[0] as unknown as [unknown, { signal?: AbortSignal }])[1]
    expect(io.signal).toBeInstanceOf(AbortSignal)
    expect(io.signal!.aborted).toBe(false)
    controller.abort()
    expect(io.signal!.aborted).toBe(true)
  })

  it("takes no reservation for a request that is already cancelled, and never runs the mutation", async () => {
    const h = makeWrite(idempotentConfig())
    const controller = new AbortController()
    controller.abort()
    const response = await send(h, controller.signal)
    expect(response.ok).toBe(false)
    expect(h.port.acquire).not.toHaveBeenCalled()
    expect(h.execute).not.toHaveBeenCalled()
  })

  it("still completes a reservation it holds after the request is cancelled mid-flight", async () => {
    const controller = new AbortController()
    const port = scriptedPort()
    const h = makeWrite(idempotentConfig(), { port, execute: async () => { controller.abort(); return { id: "created" } } })
    await send(h, controller.signal)
    expect(port.acquire).toHaveBeenCalledTimes(1)
    // The guard gates taking new work only; outcome recording is never refused.
    expect(port.complete.mock.calls.length + port.abandon.mock.calls.length).toBeGreaterThan(0)
  })

  it("hands the request's signal to the rate-limit store", async () => {
    const increment = vi.fn(async () => ({ count: 1, resetAt: Date.now() + 1000 }))
    const store: RateLimitStore & { incrementAtomically: typeof increment } = { increment, incrementAtomically: increment }
    const h = makeWrite({ rateLimit: { config: { max: 5, timeWindow: "1 minute" }, consistency: "atomic" } }, { deps: { getRateLimitStore: async () => store } })
    const controller = new AbortController()
    expect((await h.handler(new Request("https://example.test/things", { method: "POST", signal: controller.signal }))).status).toBe(200)
    expect(increment).toHaveBeenCalledTimes(1)
    expect((increment.mock.calls[0] as unknown as [string, number, { signal?: AbortSignal }])[2].signal).toBeInstanceOf(AbortSignal)
  })
})

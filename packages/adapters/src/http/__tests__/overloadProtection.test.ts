import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createFetchHandler } from "../../fetch"
import { createOverloadProtection, DEFAULT_HEALTH_PATHS, type OverloadProtectionOptions } from "../overloadProtection"

const request = (path = "/items", init?: RequestInit) => new Request(`https://example.test${path}`, init)
const ok = () => new Response("ok")

/** Occupies `count` slots until the returned function is called. */
async function occupy(overload: ReturnType<typeof createOverloadProtection>, count: number, path = "/items") {
  const gate = Promise.withResolvers<void>()
  const held = Array.from({ length: count }, () => overload.handle(request(path), async () => { await gate.promise; return new Response(null) }))
  await Promise.resolve()
  return async () => { gate.resolve(); await Promise.all(held) }
}

const streamed = (cancel = vi.fn()) => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode("first")) },
  cancel,
}), { status: 201, headers: { "x-kept": "yes" } })

describe("admission", () => {
  it("refuses with 503 and Retry-After past the limit, without calling the handler or touching the body", async () => {
    const overload = createOverloadProtection({ maxInFlight: 2, retryAfterSeconds: 5 })
    const release = await occupy(overload, 2)
    const pulled = vi.fn()
    const body = new ReadableStream({ pull: () => { pulled() } }, { highWaterMark: 0 })
    const work = vi.fn(ok)
    const response = await overload.handle(request("/items", { method: "POST", body, duplex: "half" } as RequestInit), work)
    expect(response.status).toBe(503)
    expect(response.headers.get("retry-after")).toBe("5")
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toEqual({ error: "Service temporarily unavailable", code: "SERVICE_UNAVAILABLE" })
    expect(work).not.toHaveBeenCalled()
    expect(pulled).not.toHaveBeenCalled()
    expect(overload.stats()).toEqual({ inFlight: 2, essentialInFlight: 0, refused: { in_flight: 1, database_wait: 0 } })
    await release()
    expect(overload.stats().inFlight).toBe(0)
    expect(await (await overload.handle(request(), ok)).text()).toBe("ok")
    expect(overload.stats().inFlight).toBe(0)
  })

  it("keeps the reserve for essential routes, which may still use every slot", async () => {
    const overload = createOverloadProtection({ maxInFlight: 3, essentialReserve: 1, isEssential: (r) => new URL(r.url).pathname.startsWith("/pay") })
    const releaseNormal = await occupy(overload, 2)
    expect((await overload.handle(request(), ok)).status).toBe(503)
    const releaseEssential = await occupy(overload, 1, "/pay")
    expect(overload.stats()).toMatchObject({ inFlight: 3, essentialInFlight: 1 })
    expect((await overload.handle(request("/pay"), ok)).status).toBe(503)
    await releaseEssential()
    await releaseNormal()
    expect(overload.stats()).toMatchObject({ inFlight: 0, essentialInFlight: 0 })
    const essentialOnly = await occupy(overload, 3, "/pay")
    expect(overload.stats()).toMatchObject({ inFlight: 3, essentialInFlight: 3 })
    // Every slot is taken by essential work: a normal request is refused, not an error.
    expect((await overload.handle(request(), ok)).status).toBe(503)
    await essentialOnly()
  })

  it("does not count essential requests against the share normal requests may use", async () => {
    const overload = createOverloadProtection({ maxInFlight: 3, essentialReserve: 1, isEssential: (r) => r.url.endsWith("/pay") })
    const release = await occupy(overload, 1, "/pay")
    const normal = await occupy(overload, 2)
    expect(overload.stats().inFlight).toBe(3)
    await normal()
    await release()
  })

  it("treats a failing essential test as not essential", async () => {
    const overload = createOverloadProtection({ maxInFlight: 2, essentialReserve: 1, isEssential: () => { throw new Error("boom") } })
    const release = await occupy(overload, 1)
    expect((await overload.handle(request(), ok)).status).toBe(503)
    await release()
  })

  it.each(DEFAULT_HEALTH_PATHS)("never refuses or counts %s", async (path) => {
    const overload = createOverloadProtection({ maxInFlight: 1, databaseWaiting: () => 9, maxDatabaseWaiting: 0, isEssential: () => true })
    const release = await occupy(overload, 1)
    expect((await overload.handle(request(`${path}?verbose=1`), ok)).status).toBe(200)
    expect(overload.stats().inFlight).toBe(1)
    await release()
  })

  it("matches health paths exactly, and lets the application replace them", async () => {
    const overload = createOverloadProtection({ maxInFlight: 1, healthPaths: ["/status"] })
    const release = await occupy(overload, 1)
    expect((await overload.handle(request("/status"), ok)).status).toBe(200)
    for (const path of ["/health", "/items/status", "/status/x"]) expect((await overload.handle(request(path), ok)).status).toBe(503)
    await release()
  })

  it.each([
    ["more callers than allowed", () => 3, 503],
    ["as many as allowed", () => 2, 200],
    ["nobody waiting", () => 0, 200],
    ["a probe that throws", () => { throw new Error("pool closed") }, 503],
    ["a probe that answers nonsense", () => Number.NaN, 503],
    ["a negative answer", () => -1, 503],
  ])("decides on database waits: %s", async (_name, databaseWaiting: () => number, status) => {
    const overload = createOverloadProtection({ maxInFlight: 5, databaseWaiting, maxDatabaseWaiting: 2 })
    expect((await overload.handle(request(), ok)).status).toBe(status)
    expect(overload.stats().refused.database_wait).toBe(status === 503 ? 1 : 0)
  })

  it("admits an essential request while the database is waited on", async () => {
    const overload = createOverloadProtection({ maxInFlight: 5, databaseWaiting: () => 9, maxDatabaseWaiting: 0, isEssential: () => true })
    expect((await overload.handle(request(), ok)).status).toBe(200)
  })

  it("labels the refusal of an essential request", async () => {
    const emit = vi.fn()
    const overload = createOverloadProtection({ maxInFlight: 1, isEssential: () => true, telemetry: { emit } })
    const release = await occupy(overload, 1)
    await overload.handle(request(), ok)
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attributes: { reason: "in_flight", priority: "essential", inFlight: 1 } }))
    await release()
  })

  it("reports each refusal with bounded attributes", async () => {
    const emit = vi.fn()
    const overload = createOverloadProtection({ maxInFlight: 1, telemetry: { emit } })
    const release = await occupy(overload, 1)
    await overload.handle(request("/items/secret-free-id"), ok)
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "overload.refused", severity: "warn", attributes: { reason: "in_flight", priority: "normal", inFlight: 1 } }))
    await release()
  })
})

describe("release", () => {
  const one = () => createOverloadProtection({ maxInFlight: 1 })

  it.each([
    ["throws", () => { throw new Error("boom") }],
    ["rejects", async () => { throw new Error("boom") }],
  ])("frees the slot when the handler %s", async (_name, work: () => Promise<Response>) => {
    const overload = one()
    await expect(overload.handle(request(), work)).rejects.toThrow("boom")
    expect(overload.stats().inFlight).toBe(0)
  })

  it("frees the slot when a handler times out", async () => {
    const overload = one()
    const signal = AbortSignal.timeout(5)
    const work = () => new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error)))
    await expect(overload.handle(request("/items", { signal }), work)).rejects.toThrow()
    expect(overload.stats().inFlight).toBe(0)
  })

  it("holds the slot while a response streams, then frees it at the end", async () => {
    const overload = one()
    let finish = () => {}
    const response = await overload.handle(request(), () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("a")); finish = () => controller.close() } })))
    expect(overload.stats().inFlight).toBe(1)
    const text = response.text()
    expect((await overload.handle(request(), ok)).status).toBe(503)
    finish()
    expect(await text).toBe("a")
    expect(overload.stats().inFlight).toBe(0)
  })

  it("keeps status and headers of a streamed response", async () => {
    const overload = one()
    const response = await overload.handle(request(), () => streamed())
    expect([response.status, response.headers.get("x-kept")]).toEqual([201, "yes"])
    await response.body!.cancel()
  })

  it("frees the slot when the response stream fails", async () => {
    const overload = one()
    const response = await overload.handle(request(), () => new Response(new ReadableStream({ pull(controller) { controller.error(new Error("stream broke")) } })))
    await expect(response.text()).rejects.toThrow("stream broke")
    expect(overload.stats().inFlight).toBe(0)
  })

  it("frees the slot when the reader cancels, and cancels the source", async () => {
    const overload = one()
    const cancel = vi.fn()
    const response = await overload.handle(request(), () => streamed(cancel))
    await response.body!.cancel("enough")
    expect(cancel).toHaveBeenCalledWith("enough")
    expect(overload.stats().inFlight).toBe(0)
  })

  it("frees the slot when the client disconnects from a streamed response", async () => {
    const overload = one()
    const client = new AbortController()
    const cancel = vi.fn()
    const response = await overload.handle(request("/items", { signal: client.signal }), () => streamed(cancel))
    client.abort()
    expect(overload.stats().inFlight).toBe(0)
    expect(cancel).toHaveBeenCalledOnce()
    await expect(response.text()).rejects.toThrow("Response was abandoned")
  })

  it("frees the slot for a response returned after the client had gone", async () => {
    const overload = one()
    const client = new AbortController()
    await overload.handle(request("/items", { signal: client.signal }), () => { client.abort(); return streamed() })
    expect(overload.stats().inFlight).toBe(0)
  })

  it("holds the slot while the handler still works for a client that has gone", async () => {
    const overload = one()
    const client = new AbortController()
    const gate = Promise.withResolvers<Response>()
    const running = overload.handle(request("/items", { signal: client.signal }), () => gate.promise)
    client.abort()
    expect(overload.stats().inFlight).toBe(1)
    gate.resolve(new Response(null))
    await running
    expect(overload.stats().inFlight).toBe(0)
  })

  /** A source that produces one chunk each time `send` is called, like an event stream. */
  function events() {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const cancel = vi.fn()
    const response = new Response(new ReadableStream<Uint8Array>({ start(c) { controller = c }, cancel }))
    return { response, cancel, send: (text: string) => controller.enqueue(new TextEncoder().encode(text)), end: () => controller.close() }
  }

  async function withStream(options: Partial<OverloadProtectionOptions>, run: (stream: ReturnType<typeof events>, overload: ReturnType<typeof createOverloadProtection>, response: Response) => Promise<void>) {
    vi.useFakeTimers()
    try {
      const overload = createOverloadProtection({ maxInFlight: 1, streamIdleTimeoutMs: 1000, ...options })
      const stream = events()
      await run(stream, overload, await overload.handle(request(), () => stream.response))
    } finally {
      vi.useRealTimers()
    }
  }

  it("lets a stream longer than the idle limit complete intact while the client keeps taking chunks", async () => {
    await withStream({}, async (stream, overload, response) => {
      const reader = response.body!.getReader()
      let text = ""
      for (let index = 0; index < 10; index++) {
        const next = reader.read()
        await vi.advanceTimersByTimeAsync(900)
        stream.send(String(index))
        text += new TextDecoder().decode((await next).value)
      }
      stream.end()
      expect((await reader.read()).done).toBe(true)
      expect(text).toBe("0123456789")
      expect(stream.cancel).not.toHaveBeenCalled()
      expect(overload.stats().inFlight).toBe(0)
    })
  })

  it.each([
    ["nobody reads", false],
    ["the client stops reading", true],
  ])("cancels a stalled stream and frees its slot: %s", async (_name, readFirst) => {
    await withStream({}, async (stream, overload, response) => {
      const reader = response.body!.getReader()
      stream.send("a")
      stream.send("b")
      if (readFirst) await reader.read()
      await vi.advanceTimersByTimeAsync(999)
      expect(overload.stats().inFlight).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(overload.stats().inFlight).toBe(0)
      expect(stream.cancel).toHaveBeenCalledOnce()
      await expect(reader.read()).rejects.toThrow("Response was abandoned")
    })
  })

  it("cancels an event stream that stays quiet past the idle limit, which a heartbeat prevents", async () => {
    await withStream({}, async (stream, overload, response) => {
      const read = expect(response.text()).rejects.toThrow("Response was abandoned")
      for (let beat = 0; beat < 3; beat++) {
        await vi.advanceTimersByTimeAsync(800)
        stream.send(": heartbeat\n\n")
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(overload.stats().inFlight).toBe(1)
      await vi.advanceTimersByTimeAsync(1000)
      await read
      expect(overload.stats().inFlight).toBe(0)
    })
  })

  it("cancels a trickling reader after the total limit, when one is set", async () => {
    await withStream({ streamTotalTimeoutMs: 2000 }, async (stream, overload, response) => {
      const reader = response.body!.getReader()
      for (let index = 0; index < 2; index++) {
        const next = reader.read()
        await vi.advanceTimersByTimeAsync(900)
        stream.send("x")
        await next
      }
      expect(overload.stats().inFlight).toBe(1)
      await vi.advanceTimersByTimeAsync(200)
      expect(overload.stats().inFlight).toBe(0)
      expect(stream.cancel).toHaveBeenCalledOnce()
    })
  })

  it("leaves no timer behind once a stream ends", async () => {
    await withStream({ streamTotalTimeoutMs: 5000 }, async (stream, _overload, response) => {
      stream.send("a")
      stream.end()
      await response.text()
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it("releases each slot once", async () => {
    const overload = createOverloadProtection({ maxInFlight: 2 })
    const client = new AbortController()
    const release = await occupy(overload, 1)
    const response = await overload.handle(request("/items", { signal: client.signal }), () => streamed())
    await response.body!.cancel()
    client.abort()
    expect(overload.stats().inFlight).toBe(1)
    await release()
  })
})

describe("wiring and settings", () => {
  it("wraps any Fetch-style handler", async () => {
    const overload = createOverloadProtection({ maxInFlight: 1 })
    const handler = overload.protect((r: Request, name: string) => new Response(`${name} ${r.method}`))
    expect(await (await handler(request(), "hello")).text()).toBe("hello GET")
    expect(overload.stats().inFlight).toBe(0)
  })

  it("is applied by the adapters only when configured", async () => {
    const overload = createOverloadProtection({ maxInFlight: 1 })
    const release = await occupy(overload, 1)
    expect((await createFetchHandler(ok, { overload })(request())).status).toBe(503)
    expect((await createFetchHandler(ok)(request())).status).toBe(200)
    await release()
  })

  it.each<[string, OverloadProtectionOptions]>([
    ["maxInFlight 0", { maxInFlight: 0 }],
    ["a fractional maxInFlight", { maxInFlight: 1.5 }],
    ["a reserve that leaves nothing", { maxInFlight: 2, essentialReserve: 2 }],
    ["a negative reserve", { maxInFlight: 2, essentialReserve: -1 }],
    ["a negative Retry-After", { maxInFlight: 1, retryAfterSeconds: -1 }],
    ["a zero idle stream timeout", { maxInFlight: 1, streamIdleTimeoutMs: 0 }],
    ["a zero total stream timeout", { maxInFlight: 1, streamTotalTimeoutMs: 0 }],
    ["a probe without a limit", { maxInFlight: 1, databaseWaiting: () => 0 }],
    ["a limit without a probe", { maxInFlight: 1, maxDatabaseWaiting: 1 }],
    ["a negative waiting limit", { maxInFlight: 1, databaseWaiting: () => 0, maxDatabaseWaiting: -1 }],
  ])("refuses %s", (_name, options) => {
    expect(() => createOverloadProtection(options)).toThrow(ConfigurationError)
    expect(() => createOverloadProtection(options)).toThrow(/^Overload protection \w+.*Fix: /)
  })
})

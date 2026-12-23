import { inspect } from "node:util"
import { describe, expect, it } from "vitest"
import { CancelledError, ConfigurationError, NotFoundError, TimeoutError, UnavailableError, ValidationError } from "@xonava/core/domain"
import { secretReference, type SecretProvider, type SecretReference, type SecretValue } from "@xonava/core/secrets"
import { createCachingSecretProvider, type CachingSecretProviderOptions } from "../cache"
import { createSecretValue } from "../secretValue"
import { MARKER } from "./fakes"

interface Call { readonly reference: SecretReference; readonly signal: AbortSignal; resolve(value: string | Uint8Array, extra?: { expiresAt?: Date; version?: string }): SecretValue; reject(error: unknown): void }

/** A provider whose every read is settled by hand. */
function manual() {
  const calls: Call[] = []
  const provider: SecretProvider = {
    resolve: (reference, options) => new Promise((resolve, reject) => {
      calls.push({
        reference,
        signal: options!.signal!,
        resolve: (value, extra = {}) => { const result = createSecretValue({ value, ...extra }); resolve(result); return result },
        reject,
      })
    }),
  }
  return { provider, calls }
}

function setup(options: CachingSecretProviderOptions = {}) {
  const inner = manual()
  let time = 1_000_000
  const cache = createCachingSecretProvider(inner.provider, { ttlMs: 100, now: () => time, ...options })
  return { ...inner, cache, advance: (ms: number) => { time += ms }, time: () => time }
}
const ref = (key = "a", version?: string) => secretReference("p", key, version)
const tick = () => new Promise((resolve) => setImmediate(resolve))
const text = async (work: Promise<SecretValue>) => (await work).value

/** Resolves `reference`, answering the store read it causes with `value`. */
async function load(t: ReturnType<typeof setup>, value: string, reference = ref(), extra: { expiresAt?: Date; version?: string } = {}) {
  const before = t.calls.length
  const result = t.cache.resolve(reference)
  expect(t.calls).toHaveLength(before + 1)
  t.calls[before]!.resolve(value, extra)
  return result
}
/** A resolve that must be answered without a store read. */
async function cached(t: ReturnType<typeof setup>, reference = ref()) {
  const before = t.calls.length
  const result = await t.cache.resolve(reference)
  expect(t.calls).toHaveLength(before)
  return result.value
}

describe("caching secret provider", () => {
  it("reuses a value until the ttl, then reads again", async () => {
    const t = setup()
    await load(t, "wf-1")
    t.advance(99)
    expect(await cached(t)).toBe("wf-1")
    t.advance(1)
    expect((await load(t, "wf-2")).value).toBe("wf-2")
  })

  it("keeps versions apart and passes the version and expiry through", async () => {
    const t = setup()
    const expiresAt = new Date(t.time() + 1_000)
    const one = await load(t, "wf-1", ref("a", "1"), { version: "1", expiresAt })
    expect([one.version, one.expiresAt]).toEqual(["1", expiresAt])
    await load(t, "wf-2", ref("a", "2"))
    await load(t, "wf-3", ref("a"))
    await load(t, "wf-4", secretReference("q", "a"))
    expect(await cached(t, ref("a", "1"))).toBe("wf-1")
    expect(await cached(t, ref("a", "2"))).toBe("wf-2")
    expect(await cached(t)).toBe("wf-3")
  })

  it("never returns an expired value", async () => {
    const t = setup({ ttlMs: 1_000, staleIfUnavailableMs: 1_000 })
    await load(t, "wf-1", ref(), { expiresAt: new Date(t.time() + 50) })
    t.advance(49)
    expect(await cached(t)).toBe("wf-1")
    t.advance(1)
    const next = t.cache.resolve(ref())
    t.calls[1]!.reject(new UnavailableError())
    await expect(next).rejects.toBeInstanceOf(UnavailableError)
    const already = t.cache.resolve(ref())
    t.calls[2]!.resolve("wf-2", { expiresAt: new Date(t.time()) })
    await expect(already).rejects.toThrow("expired")
  })

  it("reads once for concurrent callers, giving each its own copy", async () => {
    const t = setup()
    const first = t.cache.resolve(ref())
    const second = t.cache.resolve(ref())
    expect(t.calls).toHaveLength(1)
    const source = t.calls[0]!.resolve(new Uint8Array([1, 2]))
    const [one, two] = await Promise.all([first, second])
    expect(() => source.value).toThrow(ValidationError)
    ;(one.value as Uint8Array)[0] = 9
    one.dispose!()
    expect(Array.from(two.value as Uint8Array)).toEqual([1, 2])
    expect(Array.from((await t.cache.resolve(ref())).value as Uint8Array)).toEqual([1, 2])
  })

  it("does not cache a failure", async () => {
    const t = setup()
    const first = t.cache.resolve(ref())
    t.calls[0]!.reject(new NotFoundError())
    await expect(first).rejects.toBeInstanceOf(NotFoundError)
    expect((await load(t, "wf-1")).value).toBe("wf-1")
  })

  it("replaces a foreign error, which may hold a value", async () => {
    const t = setup()
    const first = t.cache.resolve(ref())
    t.calls[0]!.reject(new Error(MARKER))
    const error = await first.catch((e: unknown) => e as Error)
    expect(error).toBeInstanceOf(UnavailableError)
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(MARKER)
  })

  it("holds at most maxEntries, dropping the least recently used", async () => {
    const t = setup({ maxEntries: 2 })
    await load(t, "wf-a", ref("a"))
    await load(t, "wf-b", ref("b"))
    await cached(t, ref("a"))
    await load(t, "wf-c", ref("c"))
    expect(await cached(t, ref("a"))).toBe("wf-a")
    expect(await cached(t, ref("c"))).toBe("wf-c")
    await load(t, "wf-b2", ref("b"))
  })

  it("lets one caller give up without failing the others, and cancels the read when all have", async () => {
    const t = setup()
    const controller = new AbortController()
    const leaving = t.cache.resolve(ref(), { signal: controller.signal })
    const staying = t.cache.resolve(ref())
    controller.abort()
    await expect(leaving).rejects.toBeInstanceOf(CancelledError)
    expect(t.calls[0]!.signal.aborted).toBe(false)
    t.calls[0]!.resolve("wf-1")
    expect(await text(staying)).toBe("wf-1")

    const alone = new AbortController()
    const only = t.cache.resolve(ref("b"), { signal: alone.signal })
    alone.abort()
    await expect(only).rejects.toBeInstanceOf(CancelledError)
    expect(t.calls[1]!.signal.aborted).toBe(true)
    await tick()
    expect((await load(t, "wf-2", ref("b"))).value).toBe("wf-2")
  })

  it("keeps a read alive for a caller who arrives as the only waiter leaves", async () => {
    const t = setup()
    const alone = new AbortController()
    const only = t.cache.resolve(ref(), { signal: alone.signal }).catch((e: unknown) => e)
    alone.abort()
    const next = t.cache.resolve(ref())
    expect(await only).toBeInstanceOf(CancelledError)
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]!.signal.aborted).toBe(false)
    t.calls[0]!.resolve("wf-1")
    expect(await text(next)).toBe("wf-1")
  })

  it("honours each caller's deadline and its own load limit", async () => {
    const inner = manual()
    const cache = createCachingSecretProvider(inner.provider, { loadTimeoutMs: 30 })
    await expect(cache.resolve(ref(), { deadline: Date.now() - 1 })).rejects.toBeInstanceOf(TimeoutError)
    expect(inner.calls).toHaveLength(0)
    await expect(cache.resolve(ref(), { deadline: Date.now() + 10 })).rejects.toBeInstanceOf(TimeoutError)
    await expect(cache.resolve(ref("b"))).rejects.toBeInstanceOf(TimeoutError)
    expect(inner.calls[1]!.signal.aborted).toBe(true)
  })

  it("leaves no unhandled rejection when the deadline passes between starting the read and waiting for it", async () => {
    const unhandled: unknown[] = []
    const listener = (reason: unknown): void => { unhandled.push(reason) }
    process.on("unhandledRejection", listener)
    try {
      let clock = 0
      const cache = createCachingSecretProvider({
        resolve: (_reference, options) => {
          clock = 200
          return new Promise((_, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("aborted"))))
        },
      }, { now: () => clock })
      await expect(cache.resolve(ref(), { deadline: 100 })).rejects.toBeInstanceOf(TimeoutError)
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", listener)
    }
  })

  it("checks the request and reference before answering from the cache", async () => {
    const t = setup()
    await load(t, "wf-1")
    const controller = new AbortController()
    controller.abort()
    await expect(t.cache.resolve(ref(), { signal: controller.signal })).rejects.toBeInstanceOf(CancelledError)
    await expect(t.cache.resolve(ref(), { deadline: t.time() })).rejects.toBeInstanceOf(TimeoutError)
    for (const call of [() => t.cache.resolve({ ...ref(), value: "x" } as never), () => t.cache.refresh(null as never)]) await expect(call()).rejects.toBeInstanceOf(ValidationError)
    await expect(t.cache.refresh(ref(), { signal: controller.signal })).rejects.toBeInstanceOf(CancelledError)
    expect(() => t.cache.invalidate({} as never)).toThrow(ValidationError)
    expect(t.calls).toHaveLength(1)
  })

  describe("rotation", () => {
    it("refresh reads now and later callers get the new value", async () => {
      const t = setup()
      await load(t, "wf-1")
      const refreshed = t.cache.refresh(ref())
      t.calls[1]!.resolve("wf-2")
      expect(await text(refreshed)).toBe("wf-2")
      expect(await cached(t)).toBe("wf-2")
    })

    it("a failed refresh is reported and leaves the cached value", async () => {
      const t = setup({ staleIfUnavailableMs: 1_000 })
      await load(t, "wf-1")
      const refreshed = t.cache.refresh(ref())
      t.calls[1]!.reject(new UnavailableError())
      await expect(refreshed).rejects.toBeInstanceOf(UnavailableError)
      expect(await cached(t)).toBe("wf-1")
    })

    it("a refresh that finds the secret gone or refused drops the value", async () => {
      for (const error of [new NotFoundError(), new ConfigurationError(), new ValidationError()]) {
        const t = setup()
        await load(t, "wf-1")
        const refreshed = t.cache.refresh(ref())
        t.calls[1]!.reject(error)
        await expect(refreshed).rejects.toBe(error)
        expect((await load(t, "wf-2")).value).toBe("wf-2")
      }
    })

    it("does not trust a read that began before the refresh, and still reads once at a time", async () => {
      const t = setup()
      const early = t.cache.resolve(ref())
      const first = t.cache.refresh(ref())
      const second = t.cache.refresh(ref())
      const later = t.cache.resolve(ref())
      expect(t.calls).toHaveLength(1)
      t.calls[0]!.resolve("wf-old")
      expect(await text(early)).toBe("wf-old")
      await tick()
      expect(t.calls).toHaveLength(2)
      t.calls[1]!.resolve("wf-new")
      expect(await Promise.all([text(first), text(second), text(later)])).toEqual(["wf-new", "wf-new", "wf-new"])
      expect(await cached(t)).toBe("wf-new")
    })

    it("a superseded read that fails does not drop the value", async () => {
      const t = setup()
      await load(t, "wf-1")
      t.advance(100)
      const early = t.cache.resolve(ref())
      const refreshed = t.cache.refresh(ref())
      t.calls[1]!.reject(new NotFoundError())
      await expect(early).rejects.toBeInstanceOf(NotFoundError)
      await tick()
      t.calls[2]!.resolve("wf-2")
      expect(await text(refreshed)).toBe("wf-2")
    })

    it("invalidate forgets one secret or all, including reads under way", async () => {
      const t = setup()
      await load(t, "wf-a", ref("a"))
      await load(t, "wf-b", ref("b"))
      t.cache.invalidate(ref("a"))
      expect(await cached(t, ref("b"))).toBe("wf-b")
      await load(t, "wf-a2", ref("a"))
      t.cache.invalidate()
      await load(t, "wf-b2", ref("b"))
      const pending = t.cache.resolve(ref("c"))
      t.cache.invalidate()
      t.calls.at(-1)!.resolve("wf-c")
      expect(await text(pending)).toBe("wf-c")
      await load(t, "wf-c2", ref("c"))
    })
  })

  describe("stale values during an outage", () => {
    const fail = async (t: ReturnType<typeof setup>, error: unknown, options = {}) => {
      const result = t.cache.resolve(ref(), options)
      t.calls.at(-1)!.reject(error)
      return result
    }

    it("are not served unless opted in", async () => {
      const t = setup()
      await load(t, "wf-1")
      t.advance(100)
      await expect(fail(t, new UnavailableError())).rejects.toBeInstanceOf(UnavailableError)
    })

    it("are served only for an outage, only within the limit, and are announced", async () => {
      const events: unknown[] = []
      const t = setup({ staleIfUnavailableMs: 50, onStale: (event) => { events.push(event); throw new Error("observer") } })
      await load(t, "wf-1", ref(), { version: "4" })
      t.advance(120)
      for (const error of [new UnavailableError(), new TimeoutError(), new Error(MARKER)]) {
        const stale = await fail(t, error)
        expect([stale.value, stale.version]).toEqual(["wf-1", "4"])
      }
      expect(events[0]).toEqual({ reference: ref(), staleForMs: 20 })
      t.advance(29)
      expect((await fail(t, new UnavailableError())).value).toBe("wf-1")
      t.advance(1)
      await expect(fail(t, new UnavailableError())).rejects.toBeInstanceOf(UnavailableError)
    })

    it("end when the store says the secret is gone or refused", async () => {
      for (const error of [new NotFoundError(), new ConfigurationError()]) {
        const t = setup({ staleIfUnavailableMs: 1_000 })
        await load(t, "wf-1")
        t.advance(100)
        await expect(fail(t, error)).rejects.toBe(error)
        await expect(fail(t, new UnavailableError())).rejects.toBeInstanceOf(UnavailableError)
      }
    })

    it("are not given to a caller who gave up, or after an invalidate", async () => {
      const t = setup({ staleIfUnavailableMs: 1_000 })
      await load(t, "wf-1")
      t.advance(100)
      const controller = new AbortController()
      const cancelled = t.cache.resolve(ref(), { signal: controller.signal })
      controller.abort()
      await expect(cancelled).rejects.toBeInstanceOf(CancelledError)
      await tick()
      const pending = t.cache.resolve(ref())
      await tick()
      t.cache.invalidate(ref())
      t.calls.at(-1)!.reject(new UnavailableError())
      await expect(pending).rejects.toBeInstanceOf(UnavailableError)
    })

    it("keep binary values intact", async () => {
      const t = setup({ staleIfUnavailableMs: 1_000 })
      const first = t.cache.resolve(ref())
      t.calls[0]!.resolve(new Uint8Array([7, 8]))
      await first
      t.advance(100)
      expect(Array.from((await fail(t, new UnavailableError())).value as Uint8Array)).toEqual([7, 8])
      expect(Array.from((await fail(t, new UnavailableError())).value as Uint8Array)).toEqual([7, 8])
    })
  })

  it("shows no value in any rendering of the cache", async () => {
    const t = setup()
    await load(t, MARKER)
    expect(inspect(t.cache, { depth: 10, showHidden: true })).not.toContain(MARKER)
    expect(JSON.stringify(t.cache)).toBe("{}")
  })

  it("refuses bad options", () => {
    const { provider } = manual()
    for (const options of [{ ttlMs: 0 }, { maxEntries: 0 }, { loadTimeoutMs: 0 }, { staleIfUnavailableMs: -1 }, { ttlMs: 1.5 }]) expect(() => createCachingSecretProvider(provider, options)).toThrow(ConfigurationError)
    expect(() => createCachingSecretProvider(undefined as never)).toThrow(ConfigurationError)
    expect(() => createCachingSecretProvider({} as never)).toThrow(ConfigurationError)
    expect(() => createCachingSecretProvider(provider, { staleIfUnavailableMs: 0 })).not.toThrow()
  })
})

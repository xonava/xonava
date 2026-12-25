import { afterEach, describe, expect, it, vi } from "vitest"
import {
  CancelledError, ConfigurationError, ConflictError, ForbiddenError, PersistenceError, RateLimitError, RuntimeCapabilityError, TimeoutError, UnavailableError, ValidationError,
} from "../../domain/errors"
import { createExecutionDeadline } from "../../operation/deadline"
import { BEST_EFFORT_WAIT_MS } from "../../resilience/bestEffort"
import { createInMemoryQuotaStore, createQuota, QuotaExceededError, type QuotaPort } from "../index"

const subject = { scope: { kind: "tenant", tenantId: "t1" } } as const
const DAY = 86_400_000
const NOW = 10 * DAY + 5_000
const setup = (options: Partial<Parameters<typeof createQuota>[0]> = {}) => createQuota({
  port: createInMemoryQuotaStore({ now: () => NOW }), quotas: { exports: { limit: 3, windowMs: DAY }, imports: { limit: 1, windowMs: 1000 } }, now: () => NOW, ...options,
} as never) as ReturnType<typeof createQuota<"exports" | "imports">>
const failing = (error: unknown): QuotaPort => ({ consume: () => Promise.reject(error), inspect: () => Promise.reject(error), release: () => Promise.reject(error) })

afterEach(() => { vi.useRealTimers() })

describe("createQuota", () => {
  it("counts by name and throws when the next unit does not fit", async () => {
    const quota = setup()
    expect(await quota.consume("exports", subject)).toEqual({ allowed: true, used: 1, remaining: 2, resetAt: 11 * DAY, counted: true })
    expect(await quota.consume("exports", subject, { amount: 2 })).toMatchObject({ used: 3, remaining: 0 })
    const error = await quota.consume("exports", subject, { amount: 2 }).catch((reason: unknown) => reason) as QuotaExceededError
    expect(error).toBeInstanceOf(QuotaExceededError)
    expect(error).toBeInstanceOf(RateLimitError)
    expect(error).toMatchObject({ name: "QuotaExceededError", message: "Quota exceeded", code: "RATE_LIMIT_EXCEEDED", publicCode: "RATE_LIMIT_EXCEEDED", quota: "exports", amount: 2, limit: 3, used: 3, resetAt: 11 * DAY, retryAfterMs: DAY - 5_000 })
    expect(error.safeMetadata).toEqual({ retryAfterMs: DAY - 5_000 })
    expect(await quota.consume("imports", subject)).toMatchObject({ used: 1 })
  })

  it("says which names are declared, and not what every object has", () => {
    const quota = setup()
    expect([quota.has("exports"), quota.has("other"), quota.has("toString"), quota.has("")]).toEqual([true, false, false, false])
  })

  it("answers instead of throwing with tryConsume", async () => {
    const quota = setup()
    expect(await quota.tryConsume("exports", subject, { amount: 4 })).toEqual({ allowed: false, used: 0, remaining: 3, resetAt: 11 * DAY, counted: true })
  })

  it("takes the limit of the call before the declared one", async () => {
    const quota = setup()
    expect(await quota.consume("exports", subject, { amount: 5, limit: 6 })).toMatchObject({ used: 5, remaining: 1 })
    await expect(quota.consume("exports", subject, { limit: 5 })).rejects.toMatchObject({ limit: 5, amount: 1, used: 5 })
    expect(await quota.inspect("exports", subject)).toEqual({ allowed: false, used: 5, remaining: 0, resetAt: 11 * DAY })
    expect(await quota.inspect("exports", subject, { limit: 9 })).toMatchObject({ allowed: true, remaining: 4 })
    await expect(quota.consume("exports", subject, { limit: 0 })).rejects.toBeInstanceOf(ValidationError)
  })

  it("counts a key once and gives it back once", async () => {
    const quota = setup()
    const first = await quota.consume("exports", subject, { amount: 2, idempotencyKey: "k1" })
    expect(await quota.consume("exports", subject, { amount: 2, idempotencyKey: "k1" })).toEqual(first)
    expect(await quota.release("exports", subject, { idempotencyKey: "k1" })).toEqual({ released: true })
    expect(await quota.release("exports", subject, { idempotencyKey: "k1" })).toEqual({ released: false })
    expect(await quota.inspect("exports", subject)).toMatchObject({ used: 0 })
    await expect(quota.release("exports", subject, {} as never)).rejects.toThrow(/idempotency key/)
  })

  it("never reports a wait below zero, and rounds it up", () => {
    const base = { quota: "q", amount: 1, limit: 1, used: 1 }
    expect(new QuotaExceededError({ ...base, resetAt: 5, nowMs: 10 }).retryAfterMs).toBe(0)
    expect(new QuotaExceededError({ ...base, resetAt: 10, nowMs: 5.5 }).retryAfterMs).toBe(5)
    expect(new QuotaExceededError({ ...base, resetAt: Date.now() + 60_000 }).retryAfterMs).toBeGreaterThan(50_000)
  })

  it.each<[string, unknown, RegExp]>([
    ["no options", null, /must be an object/],
    ["an unknown setting", { extra: 1 }, /unknown setting.*port, quotas, failureMode, now/],
    ["a port without consume", { port: {} }, /consume method/],
    ["no port", { port: undefined }, /consume method/],
    ["a clock that is no function", { now: 5 }, /epoch milliseconds/],
    ["no quotas", { quotas: {} }, /at least one named quota/],
    ["null quotas", { quotas: null }, /at least one named quota/],
    ["quotas that are no object", { quotas: "exports" }, /at least one named quota/],
    ["a blank name", { quotas: { " ": { limit: 1, windowMs: 1 } } }, /1 to 200 characters/],
    ["a long name", { quotas: { ["x".repeat(201)]: { limit: 1, windowMs: 1 } } }, /1 to 200 characters/],
    ["a null definition", { quotas: { a: null } }, /"a" must be an object/],
    ["a definition that is no object", { quotas: { a: 5 } }, /"a" must be an object/],
    ["an unknown quota setting", { quotas: { a: { limit: 1, windowMs: 1, window: 1 } } }, /"a" has an unknown setting.*limit, windowMs, failureMode/],
    ["a zero limit", { quotas: { a: { limit: 0, windowMs: 1 } } }, /"a" limit must be an integer from 1 to 9007199254740991/],
    ["a fractional window", { quotas: { a: { limit: 1, windowMs: 1.5 } } }, /"a" windowMs must be an integer from 1/],
    ["an unknown failure mode", { failureMode: "open" }, /fail-closed or fail-open/],
    ["an unknown failure mode of a quota", { quotas: { a: { limit: 1, windowMs: 1, failureMode: "open" } } }, /fail-closed or fail-open/],
  ])("refuses %s at startup", (_name, patch, message) => {
    const build = () => createQuota((patch === null ? null : { port: failing(new Error("unused")), quotas: { a: { limit: 1, windowMs: 1 } }, ...(patch as object) }) as never)
    expect(build).toThrow(ConfigurationError)
    expect(build).toThrow(message)
  })

  it("refuses a name that was not declared, also one every object has", async () => {
    const quota = setup()
    for (const name of ["other", "toString", "__proto__"]) await expect(quota.consume(name as never, subject)).rejects.toBeInstanceOf(ConfigurationError)
  })

  it("does not follow later changes of the declaration", async () => {
    const quotas = { exports: { limit: 1, windowMs: DAY } }
    const quota = createQuota({ port: createInMemoryQuotaStore({ now: () => NOW }), quotas })
    quotas.exports.limit = 100
    expect(await quota.tryConsume("exports", subject, { amount: 2 })).toMatchObject({ allowed: false })
  })

  describe("when the store cannot answer", () => {
    it("refuses the work by default", async () => {
      const cause = new Error("connection refused")
      const error = await setup({ port: failing(cause) }).consume("exports", subject).catch((reason: unknown) => reason) as UnavailableError
      expect(error).toBeInstanceOf(UnavailableError)
      expect(error.cause).toBe(cause)
      expect(error.message).toMatch(/not checked/)
      const own = new PersistenceError("down")
      await expect(setup({ port: failing(own) }).consume("exports", subject)).rejects.toBe(own)
    })

    it("turns a port that throws at once into the same failure", async () => {
      await expect(setup({ port: { consume: () => { throw new Error("boom") } } }).consume("exports", subject)).rejects.toBeInstanceOf(UnavailableError)
    })

    it("lets the work through uncounted when that is declared, for all quotas or for one", async () => {
      const answer = { allowed: true, used: 0, remaining: 3, resetAt: 11 * DAY, counted: false }
      expect(await setup({ port: failing(new Error("down")), failureMode: "fail-open" }).consume("exports", subject)).toEqual(answer)
      const mixed = createQuota({ port: failing(new UnavailableError()), now: () => NOW, failureMode: "fail-open", quotas: { exports: { limit: 3, windowMs: DAY }, strict: { limit: 3, windowMs: DAY, failureMode: "fail-closed" } } })
      expect(await mixed.consume("exports", subject)).toEqual(answer)
      await expect(mixed.consume("strict", subject)).rejects.toBeInstanceOf(UnavailableError)
    })

    it("does not wait for a store that hangs when it may fail open", async () => {
      vi.useFakeTimers()
      const pending = setup({ port: { consume: () => new Promise(() => undefined) }, failureMode: "fail-open" }).consume("exports", subject)
      await vi.advanceTimersByTimeAsync(BEST_EFFORT_WAIT_MS)
      expect(await pending).toMatchObject({ counted: false })
    })

    it.each([new ValidationError("x"), new ConflictError("x"), new ConfigurationError("x"), new RuntimeCapabilityError("x"), new CancelledError("x"), new ForbiddenError("x")])("passes on a refusal of the request itself even when it may fail open: %o", async (error) => {
      await expect(setup({ port: failing(error), failureMode: "fail-open" }).consume("exports", subject)).rejects.toBe(error)
    })

    it("treats a malformed answer as an outage and never as an allowance", async () => {
      const port: QuotaPort = {
        consume: async () => ({ allowed: true, used: 9, remaining: 9, resetAt: 1 }), inspect: async () => ({ allowed: true, used: 9, remaining: 0, resetAt: 1 }), release: async () => ({ released: "yes" }) as never,
      }
      const quota = setup({ port })
      await expect(quota.consume("exports", subject)).rejects.toThrow(/invalid answer/)
      await expect(quota.consume("exports", subject)).rejects.toBeInstanceOf(UnavailableError)
      await expect(quota.inspect("exports", subject)).rejects.toBeInstanceOf(UnavailableError)
      await expect(quota.release("exports", subject, { idempotencyKey: "k" })).rejects.toBeInstanceOf(UnavailableError)
      await expect(setup({ port: { consume: async () => ({}) as never, release: async () => undefined as never } }).release("exports", subject, { idempotencyKey: "k" })).rejects.toBeInstanceOf(UnavailableError)
      expect(await setup({ port, failureMode: "fail-open" }).consume("exports", subject)).toMatchObject({ counted: false })
    })

    it("never guesses what is left or what was given back", async () => {
      const quota = setup({ port: failing(new Error("down")), failureMode: "fail-open" })
      await expect(quota.inspect("exports", subject)).rejects.toBeInstanceOf(UnavailableError)
      await expect(quota.release("exports", subject, { idempotencyKey: "k" })).rejects.toBeInstanceOf(UnavailableError)
    })
  })

  it("names a method the store does not have", async () => {
    const quota = setup({ port: { consume: async () => ({}) as never } })
    await expect(quota.inspect("exports", subject)).rejects.toMatchObject({ code: "RUNTIME_CAPABILITY_REQUIRED", details: { capability: "quotaInspect" } })
    await expect(quota.release("exports", subject, { idempotencyKey: "k" })).rejects.toMatchObject({ code: "RUNTIME_CAPABILITY_REQUIRED", details: { capability: "quotaRelease" } })
  })

  it("hands the caller's deadline to the store, and fails an expired or cancelled call before the store is touched", async () => {
    const port = { consume: vi.fn(async () => ({ allowed: true, used: 1, remaining: 2, resetAt: 1 })), inspect: vi.fn(async () => ({ allowed: true, used: 0, remaining: 3, resetAt: 1 })), release: vi.fn(async () => ({ released: true })) }
    const quota = setup({ port, failureMode: "fail-open" })
    const io = { deadline: createExecutionDeadline(new Date(NOW + 1)) }
    await quota.consume("exports", subject, { io })
    await quota.inspect("exports", subject, { io })
    await quota.release("exports", subject, { idempotencyKey: "k", io })
    expect(port.consume).toHaveBeenCalledWith({ quotaKey: "exports", subject, amount: 1, limit: 3, windowMs: DAY }, io)
    expect(port.inspect).toHaveBeenCalledWith({ quotaKey: "exports", subject, limit: 3, windowMs: DAY }, io)
    expect(port.release).toHaveBeenCalledWith({ quotaKey: "exports", subject, idempotencyKey: "k" }, io)
    vi.clearAllMocks()
    const late = { deadline: createExecutionDeadline(new Date(NOW - 1)) }
    const stopped = { signal: AbortSignal.abort() }
    await expect(quota.consume("exports", subject, { io: late })).rejects.toBeInstanceOf(TimeoutError)
    await expect(quota.consume("exports", subject, { io: stopped })).rejects.toBeInstanceOf(CancelledError)
    await expect(quota.inspect("exports", subject, { io: late })).rejects.toBeInstanceOf(TimeoutError)
    await expect(quota.release("exports", subject, { idempotencyKey: "k", io: late })).rejects.toBeInstanceOf(TimeoutError)
    for (const method of Object.values(port)) expect(method).not.toHaveBeenCalled()
  })

  it("does not wave a caller through that gave up while the store was working", async () => {
    const controller = new AbortController()
    const quota = setup({ port: { consume: async () => { controller.abort(); throw new Error("socket closed") } }, failureMode: "fail-open" })
    await expect(quota.consume("exports", subject, { io: { signal: controller.signal } })).rejects.toBeInstanceOf(CancelledError)
  })
})

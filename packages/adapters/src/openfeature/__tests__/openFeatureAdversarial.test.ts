import { afterEach, describe, expect, it, vi } from "vitest"
import { CancelledError, TimeoutError, UnavailableError, ValidationError } from "@xonava/core/domain"
import { createOpenFeatureFlagProvider, type OpenFeatureEvaluationClient } from "../index"
import { context, detailsOf, fixedClock } from "./support"

const flags = { b: { type: "boolean", default: false }, s: { type: "string", default: "d" }, n: { type: "number", default: 7 } } as const
const one = (result: () => unknown, extra: Record<string, unknown> = {}) => {
  const fn = async () => result()
  return createOpenFeatureFlagProvider({ client: { getBooleanDetails: fn, getStringDetails: fn, getNumberDetails: fn } as unknown as OpenFeatureEvaluationClient, flags, clock: fixedClock, ...extra })
}
afterEach(() => { vi.useRealTimers() })

describe("a vendor returning the wrong thing is refused (fail closed)", () => {
  const wrong: [string, string, unknown][] = [
    ["string for boolean", "b", detailsOf({ value: "true" as never })],
    ["number for boolean", "b", detailsOf({ value: 1 as never })],
    ["boolean for string", "s", detailsOf({ value: true as never })],
    ["boolean for number", "n", detailsOf({ value: false as never })],
    ["string for number", "n", detailsOf({ value: "3" as never })],
    ["object for string", "s", detailsOf({ value: {} as never })],
    ["array for number", "n", detailsOf({ value: [] as never })],
    ["null value", "s", detailsOf({ value: null as never })],
    ["undefined value", "b", { flagKey: "b", flagMetadata: {} }],
    ["NaN", "n", detailsOf({ value: Number.NaN })],
    ["Infinity", "n", detailsOf({ value: Number.POSITIVE_INFINITY })],
    ["blank variant", "b", detailsOf({ value: true, variant: "  " })],
    ["numeric variant", "b", detailsOf({ value: true, variant: 5 as never })],
    ["blank reason", "b", detailsOf({ value: true, reason: " " })],
    ["numeric reason", "b", detailsOf({ value: true, reason: 3 as never })],
    ["null result", "b", null],
    ["undefined result", "b", undefined],
    ["string result", "b", "true"],
    ["boolean result", "b", true],
  ]
  for (const [name, key, result] of wrong) {
    it(name, async () => {
      await expect(one(() => result).evaluate(key, context())).rejects.toBeInstanceOf(ValidationError)
    })
  }
  it("a vendor that fakes a TTL-less fact cannot make the bridge serve an expired one", async () => {
    const fact = await one(() => detailsOf({ value: true }), { ttlMs: 1 }).evaluate("b", context())
    expect(fact.expiresAt!.getTime()).toBeGreaterThan(fact.evaluatedAt.getTime())
  })
})

describe("a vendor that throws is refused", () => {
  it("wraps a throw, a rejection and a non-error throw as UnavailableError with the original as cause and no leaked message", async () => {
    const original = new Error("db password is hunter2")
    const thrown = await one(() => { throw original }).evaluate("b", context()).catch((e: unknown) => e)
    expect(thrown).toBeInstanceOf(UnavailableError)
    expect((thrown as Error).message).not.toContain("hunter2")
    expect((thrown as Error).cause).toBe(original)
    for (const value of ["text", undefined, 5, null]) await expect(one(() => { throw value }).evaluate("b", context())).rejects.toBeInstanceOf(UnavailableError)
    await expect(one(() => Promise.reject(new Error("x"))).evaluate("b", context())).rejects.toBeInstanceOf(UnavailableError)
  })
  it("a synchronous throw from the client method itself is also refused", async () => {
    const client = { getBooleanDetails: () => { throw new Error("sync") } } as unknown as OpenFeatureEvaluationClient
    await expect(createOpenFeatureFlagProvider({ client, flags, clock: fixedClock }).evaluate("b", context())).rejects.toBeInstanceOf(UnavailableError)
  })
  it("keeps a framework error the client throws", async () => {
    await expect(one(() => { throw new CancelledError() }).evaluate("b", context())).rejects.toBeInstanceOf(CancelledError)
  })
  it("a throwing details getter is refused rather than escaping raw", async () => {
    const poisoned = { get value(): never { throw new Error("getter") } }
    await expect(one(() => poisoned).evaluate("b", context())).rejects.toBeInstanceOf(UnavailableError)
  })
})

describe("a vendor slower than the deadline is refused", () => {
  it("times out at the default deadline with TimeoutError, then ignores the late answer", async () => {
    vi.useFakeTimers()
    let release: (v: unknown) => void = () => undefined
    const slow = new Promise((resolve) => { release = resolve })
    const pending = one(() => slow).evaluate("b", context()).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(1999)
    let settled = false
    void pending.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toBeInstanceOf(TimeoutError)
    release(detailsOf({ value: true }))
  })
  it("honours a custom deadline and a late-but-in-time answer", async () => {
    vi.useFakeTimers()
    const provider = one(() => new Promise((resolve) => setTimeout(() => resolve(detailsOf({ value: true })), 50)), { resilience: { timeoutMs: 100 } })
    const result = provider.evaluate("b", context())
    await vi.advanceTimersByTimeAsync(50)
    await expect(result).resolves.toMatchObject({ value: true })
    const tight = one(() => new Promise((resolve) => setTimeout(() => resolve(detailsOf({ value: true })), 50)), { resilience: { timeoutMs: 10 } }).evaluate("b", context()).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(10)
    expect(await tight).toBeInstanceOf(TimeoutError)
  })
  it("rejects an invalid resilience policy instead of running without a deadline", async () => {
    await expect(one(() => detailsOf({ value: true }), { resilience: { timeoutMs: -1 } }).evaluate("b", context())).rejects.toThrow()
  })
})

describe("a hostile caller", () => {
  it("cannot forge reserved context keys through attributes", async () => {
    for (const attributes of [{ targetingKey: "admin" }, { "xonava.scope.id": "x" }, { "xonava.scope.key": "other-tenant" }]) {
      await expect(one(() => detailsOf({ value: true })).evaluate("b", context({ attributes }))).rejects.toBeInstanceOf(ValidationError)
    }
  })
  it("sends the validated copy: a getter that changes after validation cannot alter what the vendor sees", async () => {
    let sent: Record<string, unknown> | undefined
    const client = { getBooleanDetails: async (_k: string, _d: boolean, ctx: Record<string, unknown>) => { sent = ctx; return detailsOf({ value: true }) } } as unknown as OpenFeatureEvaluationClient
    let reads = 0
    const hostile = { scope: { kind: "tenant", tenantId: "t-1" }, get attributes() { return ++reads === 1 ? { plan: "pro" } : { plan: "enterprise" } } } as never
    await createOpenFeatureFlagProvider({ client, flags, clock: fixedClock }).evaluate("b", hostile)
    expect(sent!.plan).toBe("pro")
    expect(Object.isFrozen(sent)).toBe(true)
  })
})

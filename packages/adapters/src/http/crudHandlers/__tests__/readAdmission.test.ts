import { beforeEach, describe, expect, it, vi } from "vitest"
import { ConfigurationError, ForbiddenError } from "@xonava/core/domain"
import { resolveRequestMetadata } from "../../requestBody"
import { createReadAdmission } from "../readAdmission"
import { MODULE_KEY, baseOptions } from "./crudUnitHarness"

const spy = vi.hoisted(() => ({ rate: [] as Array<Record<string, unknown>> }))
vi.mock("@xonava/core/rate-limit", async (original) => ({
  ...await original<object>(),
  enforceRateLimit: (args: Record<string, unknown>) => { spy.rate.push(args); return Promise.resolve() },
}))
beforeEach(() => { spy.rate.length = 0 })

const atomic = { max: 5, timeWindow: "1 minute", consistency: "atomic", failureMode: "fail-open" }
const admit = (route: "list" | "detail", over: Record<string, unknown> = {}, deps: Record<string, unknown> = {}) => {
  const request = new Request("https://example.test/")
  const options = baseOptions({ ...over, adapterDeps: { ...baseOptions().adapterDeps, ...deps } })
  return createReadAdmission(options)(route, { request, metadata: resolveRequestMetadata(request, deps.resolveClientIp as never), publicRoute: false, ...(route === "detail" ? { pathParameters: { id: "w1" } } : {}) })
}

describe("admission of the generated reads", () => {
  it("limits each route by its own setting, per scope, caller and address", async () => {
    const store = {}
    const rateLimit = { list: atomic, detail: { ...atomic, max: 9 } }
    const deps = { getRateLimitStore: async () => store, resolveClientIp: () => "8.8.8.8" }
    const { context, publicAccess, cacheAdapter } = await admit("list", { rateLimit }, deps)
    await admit("detail", { rateLimit }, deps)
    expect(spy.rate[0]).toEqual({
      store, key: `${context.scopeId}:${MODULE_KEY}:crud:list:human:actor-1:8.8.8.8`, config: { max: 5, timeWindow: "1 minute" }, consistency: "atomic", failureMode: "fail-open", io: { signal: expect.any(AbortSignal) },
    })
    expect(spy.rate[1]).toMatchObject({ key: `${context.scopeId}:${MODULE_KEY}:crud:detail:human:actor-1:8.8.8.8`, config: { max: 9 } })
    expect([publicAccess, cacheAdapter]).toEqual([undefined, null])
  })

  it("asks for no store without a setting, and only for the cache with a best-effort one", async () => {
    const getCacheAdapter = vi.fn(async () => ({}) as never)
    const getRateLimitStore = vi.fn(async () => ({}) as never)
    await admit("detail", { getCacheAdapter }, { getRateLimitStore })
    expect([spy.rate.length, getCacheAdapter.mock.calls.length]).toEqual([0, 0])
    await admit("detail", { getCacheAdapter, rateLimit: { detail: { ...atomic, consistency: "best-effort" } } }, { getRateLimitStore })
    expect(getCacheAdapter).toHaveBeenCalledOnce()
    expect(getRateLimitStore).not.toHaveBeenCalled()
    expect((spy.rate[0]?.store as object).constructor.name).toBe("CacheBackedRateLimitStore")
  })

  it("refuses an atomic limit that nothing can count, and a caller without a bundle", async () => {
    await expect(admit("list", { rateLimit: { list: atomic } })).rejects.toEqual(new ConfigurationError(`Atomic rate limit for "${MODULE_KEY}" requires an atomic rate-limit store`))
    await expect(admit("list", {}, { resolveAbacBundle: async () => null })).rejects.toEqual(new ForbiddenError("ABAC authorization bundle unavailable"))
  })
})

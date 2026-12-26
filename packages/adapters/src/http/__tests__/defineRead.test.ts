import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { contractSchema as s } from "../../openapi/contractSchema"
import { defineRouteContract } from "../../openapi/routeContract"
import { createReadHandler } from "../createReadHandler"
import { defineRead, isDefinedRead } from "../defineRead"
import { orderContract, orderReadDeclaration, orderRead, orderRecord, withRoute } from "./customReadFixture"
import { liveWorld, orderEntity, orderInput } from "./liveQueryFixture"

const uncached = defineEntity({ ...orderInput, cache: false } as never)
const audited = defineEntity({ ...orderInput, audit: { resource: "orders", readAudit: true } } as never)
const platformEntity = defineEntity({ ...orderInput, entity: { name: "Plan", primaryKey: "id", versionField: "version", fields: orderInput.entity.fields }, entityScope: { kind: "platform", acknowledged: true } } as never)
const consistencyQuery = { title: s.string().optional(), consistency: s.string().optional(), maxLagMs: s.integer().optional() }

/** What `defineRead` says about the declaration with one part replaced. */
function refusal(over: Record<string, unknown>): string {
  try { orderRead(over) } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError)
    return (error as Error).message
  }
  return "accepted"
}

describe("defineRead", () => {
  it("accepts a complete declaration, freezes it and keeps what the caller passed unchanged", () => {
    const given = { ...orderReadDeclaration(), rateLimit: { max: 2, timeWindow: "1 minute", consistency: "atomic" as const }, contract: orderContract({ rateLimited: true }), audit: { resource: "orders" } }
    const read = defineRead(given as never)
    expect(isDefinedRead(read)).toBe(true)
    for (const part of [read, read.returns, read.cache, read.cache!.reads, read.rateLimit, read.audit]) expect(Object.isFrozen(part)).toBe(true)
    expect(Object.isFrozen(given.cache.reads)).toBe(false)
    given.cache.reads.length = 0
    expect(read.cache!.reads).toEqual([orderEntity])
  })

  it("freezes the consistency policy", () => {
    const read = orderRead({ cache: undefined, contract: orderContract({ query: consistencyQuery }), consistency: { allow: ["strong", "bounded-stale"], minLagMs: 100 } })
    expect(Object.isFrozen(read.consistency)).toBe(true)
    expect(Object.isFrozen(read.consistency!.allow)).toBe(true)
  })

  const cases: readonly (readonly [string, Record<string, unknown>, RegExp])[] = [
    ["a contract that was copied", { contract: { ...orderContract() } }, /needs a contract made by defineRouteContract/],
    ["no contract", { contract: undefined }, /needs a contract made by defineRouteContract/],
    ["an unknown setting", { ttl: 5 }, /unknown setting "ttl"/],
    ["a write contract", { contract: orderContract({ method: "POST", query: {}, body: s.object({}), idempotency: "forbidden" }) }, /has a POST contract/],
    ["a public contract", { contract: orderContract({ exposure: "public" }) }, /public contract.*publicRead/],
    ["a text answer", { contract: orderContract({ output: s.text({ mediaTypes: ["text/csv"], maxBytes: 10 }) }) }, /answers with text content/],
    ["response headers", { contract: orderContract({ responseHeaders: { "x-total": s.integer() } }) }, /declares responseHeaders/],
    ["the key of a binding, which the contract names", { routeKey: "titled" }, /unknown setting "routeKey"/],
    ["a flag the contract hides", { flag: { key: "reports" } }, /answers 404 while its flag is off/],
    ["an invalid flag", { flag: { key: "" } }, /Read "titledOrders": flag.key/],
    ["a quota the contract hides", { quota: { name: "reads" } }, /disagree about whether requests are limited/],
    ["an invalid quota", { contract: orderContract({ rateLimited: true }), quota: { name: "reads", amount: 0 } }, /Read "titledOrders": quota.amount/],
    ["a blank module", { moduleKey: " " }, /has no moduleKey/],
    ["an action that is not text", { action: 1 }, /has no action/],
    ["no word on capabilities", { skipCapabilityCheck: undefined }, /whether it needs a capability/],
    ["both capability settings", { customCapabilityKey: "orders.read" }, /whether it needs a capability/],
    ["an empty capability", { skipCapabilityCheck: undefined, customCapabilityKey: "" }, /whether it needs a capability/],
    ["no load", { load: undefined }, /no load function/],
    ["a row limit of 0", { maxRows: 0 }, /maxRows must be a whole number from 1 to 10000 .*Fix:/],
    ["a row limit above the ceiling", { maxRows: 10_001 }, /maxRows must be a whole number from 1 to 10000/],
    ["a fraction as row limit", { maxRows: 1.5 }, /maxRows must be a whole number from 1 to 10000/],
    ["no returns", { returns: undefined }, /does not say what it returns/],
    ["another word for returns", { returns: "none" }, /does not say what it returns/],
    ["a list as returns", { returns: [] }, /does not say what it returns/],
    ["an unknown setting of returns", { returns: { entity: orderEntity, at: "items", mode: 1 } }, /unknown setting "mode"/],
    ["a copy of the entity", { returns: { entity: { ...orderEntity }, at: "items" } }, /made by defineEntity\(\)/],
    ["an entity from JSON", { returns: { entity: JSON.parse(JSON.stringify(orderEntity)), at: "items" } }, /made by defineEntity\(\)/],
    ["no place for the records", { returns: { entity: orderEntity } }, /returns.at is missing/],
    ["a place the output does not have", { returns: { entity: orderEntity, at: "rows" } }, /returns.at is "rows"/],
    ["an inherited name as the place", { returns: { entity: orderEntity, at: "constructor" } }, /returns.at is "constructor"/],
    ["a place that holds a number", { returns: { entity: orderEntity, at: "count" } }, /returns.at is "count"/],
    ["a record field the entity does not have", { contract: orderContract({ output: s.object({ items: s.array(s.object({ id: s.string(), profit: s.integer() })) }) }) }, /declares "profit"/],
    ["a rate limit the contract hides", { rateLimit: { max: 1, timeWindow: 1000, consistency: "atomic" } }, /disagree about whether requests are limited/],
    ["a contract with a rate limit the read lacks", { contract: orderContract({ rateLimited: true }) }, /disagree about whether requests are limited/],
    ["an invalid rate limit", { contract: orderContract({ rateLimited: true }), rateLimit: { max: 0, timeWindow: 1000, consistency: "atomic" } }, /Read "titledOrders" rate limit for titledOrders has an invalid max/],
    ["an unknown rate-limit setting", { contract: orderContract({ rateLimited: true }), rateLimit: { max: 1, timeWindow: 1000, consistency: "atomic", burst: 2 } }, /unknown setting "burst"/],
    ["a fixed rate-limit key", { contract: orderContract({ rateLimited: true }), rateLimit: { max: 1, timeWindow: 1000, consistency: "atomic", key: "all" } }, /rateLimit.key must be a function/],
    ["an audit without a resource", { audit: {} }, /audit names no resource/],
    ["an audit that is only on", { audit: true }, /audit names no resource/],
    ["an unknown audit setting", { audit: { resource: "orders", level: 1 } }, /unknown setting "level"/],
    ["an audited entity read without audit", { returns: { entity: audited, at: "items" }, cache: undefined }, /reads are audited, but declares no audit/],
    ["a cache that is only on", { cache: true }, /cache must be an object/],
    ["an unknown cache setting", { cache: { reads: [orderEntity], ttl: 5 } }, /unknown setting "ttl"/],
    ["a ttl of 0", { cache: { reads: [orderEntity], ttlMs: 0 } }, /cache.ttlMs must be a whole number.*got 0/],
    ["a negative entry size", { cache: { reads: [orderEntity], maxEntryBytes: -1 } }, /cache.maxEntryBytes must be a whole number.*got -1/],
    ["sharing as text", { cache: { reads: [orderEntity], shareAcrossCallers: "yes" } }, /shareAcrossCallers must be true or false/],
    ["a cache that names no entity", { cache: { reads: [] } }, /cache.reads names no entity/],
    ["a cache without reads", { cache: {} }, /cache.reads names no entity/],
    ["a copied entity in cache.reads", { cache: { reads: [{ ...orderEntity }] } }, /made by defineEntity\(\)/],
    ["an entity whose cache is off", { cache: { reads: [orderEntity, uncached] } }, /whose cache is off/],
    ["a cache that leaves out the returned entity", { cache: { reads: [platformEntity] } }, /cache.reads does not name it/],
    ["a consistency parameter without a policy", { contract: orderContract({ query: consistencyQuery }) }, /declares the query parameter "consistency"/],
    ["a policy without its parameter", { consistency: { allow: ["strong"] } }, /no optional query parameter "consistency"/],
    ["a required consistency parameter", { contract: orderContract({ query: { consistency: s.string() } }), consistency: { allow: ["strong"] } }, /no optional query parameter "consistency"/],
    ["bounded-stale without maxLagMs", { contract: orderContract({ query: { consistency: s.string().optional() } }), consistency: { allow: ["bounded-stale"], minLagMs: 100 } }, /no optional query parameter "maxLagMs"/],
    ["an unknown consistency class", { contract: orderContract({ query: consistencyQuery }), consistency: { allow: ["fresh"] } }, /Read "titledOrders" consistency/],
  ]
  for (const [name, over, message] of cases) {
    it(`refuses ${name}`, () => {
      const said = refusal(over)
      expect(said).toMatch(message)
    })
  }

  it("refuses something that is not an object", () => {
    expect(() => defineRead(undefined as never)).toThrow(/needs a declaration object/)
    expect(() => defineRead([] as never)).toThrow(/needs a declaration object/)
  })

  it("accepts the limits themselves, a plain answer, a single record and a whole answer", () => {
    expect(orderRead({ maxRows: 1 }).maxRows).toBe(1)
    expect(orderRead({ maxRows: 10_000 }).maxRows).toBe(10_000)
    expect(orderRead({ returns: "plain" }).returns).toBe("plain")
    expect(refusal({ returns: { entity: orderEntity, at: "$" }, contract: orderContract({ output: orderRecord }) })).toBe("accepted")
    expect(refusal({ returns: { entity: orderEntity, at: "$" }, contract: orderContract({ output: s.array(orderRecord) }) })).toBe("accepted")
    expect(refusal({ returns: { entity: orderEntity, at: "order" }, contract: orderContract({ output: s.object({ order: orderRecord }) }) })).toBe("accepted")
    expect(refusal({ skipCapabilityCheck: undefined, customCapabilityKey: "orders.read" })).toBe("accepted")
    expect(refusal({ flag: { key: "reports", offStatus: 403 } })).toBe("accepted")
    expect(refusal({ flag: { key: "reports" }, contract: orderContract({ errors: { 404: ["NOT_FOUND"] } }) })).toBe("accepted")
    expect(refusal({ quota: { name: "reads" }, contract: orderContract({ rateLimited: true }) })).toBe("accepted")
  })
})

describe("createReadHandler refuses what cannot work, when it is built", () => {
  const runtime = liveWorld().apps.t1!.runtime
  const routed = withRoute(runtime, orderContract())

  it("takes only what defineRead returned", () => {
    const read = orderRead()
    for (const forged of [{ ...read }, JSON.parse(JSON.stringify(read)), Object.create(read), undefined, null]) {
      expect(() => createReadHandler(routed, forged as never)).toThrow(/made by defineRead\(\)/)
    }
    expect(createReadHandler(routed, read)).toBeTypeOf("function")
  })

  const limited = { contract: orderContract({ rateLimited: true }) }
  const consistent = { contract: orderContract({ query: consistencyQuery }), consistency: { allow: ["strong"] } }
  const cases: readonly (readonly [string, Record<string, unknown>, unknown, RegExp])[] = [
    ["no route binding", {}, runtime, /has no route binding "titledOrders"/],
    ["an inherited name as operation id", { contract: orderContract({ operationId: "constructor" }) }, routed, /has no route binding "constructor"/],
    ["a binding with another method", {}, withRoute(runtime, orderContract(), { method: "POST" }), /uses POST/],
    ["a binding with another path", {}, withRoute(runtime, orderContract(), { pathTemplate: "/other" }), /serves "\/other"/],
    ["a public binding", {}, withRoute(runtime, orderContract(), { exposure: "public" }), /is public/],
    ["a binding in the scope of another kind", {}, withRoute(runtime, orderContract(), { scopeResolution: { kind: "fixed", scope: { kind: "platform", platformKey: "p" } } } as never), /returns names the entity "Order", which is tenant-scoped/],
    ["a cached entity of another scope", { returns: "plain", cache: { reads: [platformEntity] } }, routed, /cache.reads names the entity "Plan", which is platform-scoped/],
    ["a binding that may resolve to two scopes", {}, withRoute(runtime, orderContract(), { scopeResolution: { kind: "resolver", resolverKey: "r", allowedTargetKinds: ["tenant", "platform"] } } as never), /tenant or platform scope/],
    ["a cache without an adapter", {}, { ...routed, getCacheAdapter: undefined }, /no getCacheAdapter/],
    ["an audit without a sink", { audit: { resource: "orders" } }, routed, /no auditSinkFactory/],
    ["consistency without routing", consistent, routed, /no resolveReadPersistence/],
    ["an atomic limit without a store", { ...limited, rateLimit: { max: 1, timeWindow: 1000, consistency: "atomic" } }, routed, /no rate-limit store/],
  ]
  for (const [name, over, given, message] of cases) {
    it(`refuses ${name}`, () => { expect(() => createReadHandler(given as never, orderRead(over))).toThrow(message) })
  }

  it("accepts a best-effort limit without a rate-limit store", () => {
    expect(createReadHandler(routed, orderRead({ ...limited, rateLimit: { max: 1, timeWindow: 1000, consistency: "best-effort" } }))).toBeTypeOf("function")
  })

  it("names the read and ends every refusal with the change that fixes it", () => {
    expect(() => createReadHandler(runtime, orderRead())).toThrow(/^Read "titledOrders" .* Fix: .*\.$/)
  })
})
// The type of `input` follows the contract.
defineRead({
  ...orderReadDeclaration(), returns: "plain",
  contract: defineRouteContract({ operationId: "typed", method: "GET", path: "/custom/typed/{id}", params: { id: s.integer() }, query: { q: s.string().optional() }, output: s.object({}) }),
  load: async ({ input }) => { const id: number = input.params.id; const q: string | undefined = input.query.q; return { id, q } },
})

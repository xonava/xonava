import { describe, expect, it } from "vitest"
import { encodeExecutionScopeId, type ExecutionScope } from "../../domain"
import { ValidationError } from "../../domain/errors"
import { FEATURE_FLAG_CONTEXT_KEYS, MAX_FEATURE_FLAG_ATTRIBUTES, featureFlagContextFromOperation, fromFlatFeatureFlagContext, toFlatFeatureFlagContext, validateFeatureFlagContext } from "../evaluationContext"
import type { FeatureFlagContext } from "../featureFlags"

const tenant: ExecutionScope = { kind: "tenant", tenantId: "t-1" }
const principal = { id: "u-1", kind: "human" as const }
const ctx = (o: Record<string, unknown> = {}): FeatureFlagContext => ({ scope: tenant, principal, attributes: { plan: "pro", seats: 5, beta: true }, ...o }) as FeatureFlagContext
const refuses = (fn: () => unknown): void => {
  try { fn() } catch (e) { expect(e).toBeInstanceOf(ValidationError); expect((e as Error).message).toMatch(/^Feature flag context is invalid: /); return }
  throw new Error("expected ValidationError")
}

describe("validateFeatureFlagContext", () => {
  it("returns a frozen copy with only the contract's fields", () => {
    const source = { ...ctx(), extra: "x" } as FeatureFlagContext
    const valid = validateFeatureFlagContext(source)
    expect(valid).toEqual(ctx())
    expect(Object.keys(valid).sort()).toEqual(["attributes", "principal", "scope"])
    expect(Object.isFrozen(valid) && Object.isFrozen(valid.scope) && Object.isFrozen(valid.principal) && Object.isFrozen(valid.attributes)).toBe(true)
    expect(valid.scope).not.toBe(tenant)
  })
  it("accepts a context without principal and attributes", () => {
    expect(validateFeatureFlagContext({ scope: tenant })).toEqual({ scope: tenant })
  })
  it("refuses a non-object, a missing or malformed scope", () => {
    for (const bad of [null, undefined, "x", 5]) refuses(() => validateFeatureFlagContext(bad as never))
    for (const scope of [undefined, null, {}, { kind: "tenant" }, { kind: "tenant", tenantId: " " }, { kind: "other" }, { kind: "tenant", tenantId: "t", extra: 1 }]) refuses(() => validateFeatureFlagContext({ scope } as never))
  })
  it("refuses a malformed principal", () => {
    for (const p of [null, "u", {}, { id: "", kind: "human" }, { id: " ", kind: "human" }, { id: "u", kind: "root" }, { id: 5, kind: "human" }, { id: "u" }, { id: "x".repeat(1025), kind: "human" }]) refuses(() => validateFeatureFlagContext({ scope: tenant, principal: p } as never))
  })
  it("refuses unsafe attributes", () => {
    for (const attributes of [null, "a", [], { a: null }, { a: undefined }, { a: {} }, { a: [] }, { a: Number.NaN }, { a: Infinity }, { a: 1n }, { a: new Date() }, { " ": 1 }, { ["k".repeat(257)]: 1 }, { a: "x".repeat(1025) }, { targetingKey: "x" }, { "xonava.scope.id": "x" }, { "xonava.anything": 1 }]) refuses(() => validateFeatureFlagContext({ scope: tenant, attributes } as never))
  })
  it("bounds the attribute count and counts multi-byte strings in bytes", () => {
    const many = Object.fromEntries(Array.from({ length: MAX_FEATURE_FLAG_ATTRIBUTES }, (_, i) => [`a${i}`, i]))
    expect(Object.keys(validateFeatureFlagContext({ scope: tenant, attributes: many }).attributes!)).toHaveLength(MAX_FEATURE_FLAG_ATTRIBUTES)
    refuses(() => validateFeatureFlagContext({ scope: tenant, attributes: { ...many, extra: 1 } }))
    expect(validateFeatureFlagContext({ scope: tenant, attributes: { a: "x".repeat(1024) } }).attributes!.a).toHaveLength(1024)
    refuses(() => validateFeatureFlagContext({ scope: tenant, attributes: { a: "é".repeat(513) } }))
  })
  it("keeps a __proto__ attribute as data and does not pollute", () => {
    const attributes = JSON.parse('{"__proto__": "p"}') as Record<string, string>
    const valid = validateFeatureFlagContext({ scope: tenant, attributes })
    expect(Object.getPrototypeOf(valid.attributes)).toBe(Object.prototype)
    expect(Object.hasOwn(valid.attributes!, "__proto__")).toBe(true)
    expect(({} as Record<string, unknown>).p).toBeUndefined()
  })
  it("is not fooled by a JSON round trip, a spread copy or a cast", () => {
    expect(validateFeatureFlagContext(JSON.parse(JSON.stringify(ctx())))).toEqual(ctx())
    expect(validateFeatureFlagContext({ ...ctx() })).toEqual(ctx())
    refuses(() => validateFeatureFlagContext({ scope: { kind: "tenant", tenantId: "t", __proto__: { admin: true } }, principal: { id: "u", kind: "human", role: "admin" } as never, attributes: { "xonava.scope.id": "forged" } } as never))
  })
})

describe("featureFlagContextFromOperation", () => {
  const request = { scope: tenant, identity: { actor: { id: "svc", kind: "service" as const }, subject: { id: "u-9", kind: "human" as const } } } as never
  it("maps the request scope and the identity's subject, never the actor", () => {
    expect(featureFlagContextFromOperation({ request }, { plan: "pro" })).toEqual({ scope: tenant, principal: { id: "u-9", kind: "human" }, attributes: { plan: "pro" } })
    expect(featureFlagContextFromOperation({ request }).attributes).toBeUndefined()
  })
  it("fails closed without a request or with reserved attributes", () => {
    refuses(() => featureFlagContextFromOperation({}))
    refuses(() => featureFlagContextFromOperation({ request }, { targetingKey: "evil" }))
  })
})

describe("flat mapping", () => {
  it("documents every key", () => {
    expect(toFlatFeatureFlagContext(ctx())).toEqual({
      plan: "pro", seats: 5, beta: true,
      targetingKey: "u-1",
      "xonava.principal.kind": "human",
      "xonava.scope.id": encodeExecutionScopeId(tenant),
      "xonava.scope.kind": "tenant",
      "xonava.scope.key": "t-1",
    })
    expect(Object.values(FEATURE_FLAG_CONTEXT_KEYS)).toHaveLength(5)
  })
  it("names the scope key for every scope kind and omits principal keys without a principal", () => {
    const cases: [ExecutionScope, string][] = [[{ kind: "application", applicationKey: "a" }, "a"], [tenant, "t-1"], [{ kind: "platform", platformKey: "p" }, "p"], [{ kind: "system", systemKey: "s" }, "s"]]
    for (const [scope, key] of cases) {
      const flat = toFlatFeatureFlagContext({ scope })
      expect(flat["xonava.scope.key"]).toBe(key)
      expect(flat["xonava.scope.kind"]).toBe(scope.kind)
      expect(Object.hasOwn(flat, "targetingKey")).toBe(false)
      expect(Object.hasOwn(flat, "xonava.principal.kind")).toBe(false)
    }
  })
  it("is frozen and refuses an invalid context", () => {
    expect(Object.isFrozen(toFlatFeatureFlagContext(ctx()))).toBe(true)
    refuses(() => toFlatFeatureFlagContext({ scope: tenant, attributes: { targetingKey: "x" } }))
  })
  it("round trips every shape", () => {
    for (const c of [ctx(), { scope: tenant }, { scope: { kind: "system", systemKey: "s" }, principal: { id: "p", kind: "anonymous" } }, ctx({ attributes: {} })] as FeatureFlagContext[]) {
      const back = fromFlatFeatureFlagContext(toFlatFeatureFlagContext(c))
      expect(back.scope).toEqual(c.scope)
      expect(back.principal).toEqual(c.principal)
      expect(back.attributes ?? {}).toEqual(c.attributes ?? {})
    }
  })
  it("refuses a flat context that is missing, forged or inconsistent", () => {
    const good = toFlatFeatureFlagContext(ctx())
    for (const bad of [null, [], "x", {}, { ...good, "xonava.scope.id": 5 }, { ...good, "xonava.scope.id": "nope" }, { ...good, "xonava.scope.id": `${String(good["xonava.scope.id"])}A` }]) refuses(() => fromFlatFeatureFlagContext(bad as never))
    refuses(() => fromFlatFeatureFlagContext({ ...good, "xonava.scope.kind": "system" }))
    refuses(() => fromFlatFeatureFlagContext({ ...good, "xonava.scope.key": "t-2" }))
    const { targetingKey, ...noTarget } = good as Record<string, unknown>
    void targetingKey
    refuses(() => fromFlatFeatureFlagContext(noTarget))
    const { "xonava.principal.kind": kind, ...noKind } = good as Record<string, unknown>
    void kind
    refuses(() => fromFlatFeatureFlagContext(noKind))
    refuses(() => fromFlatFeatureFlagContext({ ...good, "xonava.principal.kind": "root" }))
    refuses(() => fromFlatFeatureFlagContext({ ...good, "xonava.unknown": 1 }))
    refuses(() => fromFlatFeatureFlagContext({ ...good, obj: {} }))
    refuses(() => fromFlatFeatureFlagContext({ ...good, when: new Date() }))
  })
  it("reads only own properties, so an inherited scope id is ignored", () => {
    const inherited = Object.create({ "xonava.scope.id": encodeExecutionScopeId(tenant) }) as Record<string, unknown>
    refuses(() => fromFlatFeatureFlagContext(inherited))
  })
  it("ignores undefined values (OpenFeature merges optional keys)", () => {
    const flat = { ...toFlatFeatureFlagContext(ctx()), maybe: undefined }
    expect(fromFlatFeatureFlagContext(flat).attributes).toEqual({ plan: "pro", seats: 5, beta: true })
  })
})

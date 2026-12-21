import { describe, expect, it } from "vitest"
import { encodeTenantCacheTag } from "@xonava/core/persistence"
import { buildCrudInvalidationTags, buildCrudReadTags, resolveCacheInvalidation } from "../shared"

const tenant = (id: string) => ({ scope: { kind: "tenant", tenantId: id }, scopeId: `tenant:${id}` }) as never
const platform = { scope: { kind: "platform" }, scopeId: "platform" } as never
const t = (ctx: never, tag: string) => encodeTenantCacheTag(((ctx as { scope: { tenantId: string } }).scope).tenantId, tag)

describe("per-entity and per-row cache tags", () => {
  it("a row write retires its own detail and the lists, and no other row's detail", () => {
    const ctx = tenant("t1")
    const written = new Set(buildCrudInvalidationTags("people", ctx, "entity", "r1"))
    const detailOf = (id: string) => buildCrudReadTags("people", ctx, "entity", id)
    expect(detailOf("r1").some((tag) => written.has(tag))).toBe(true)
    expect(detailOf("r2").some((tag) => written.has(tag))).toBe(false)
    expect(buildCrudReadTags("people", ctx, "entity").some((tag) => written.has(tag))).toBe(true)
  })

  it("a create retires lists but no detail", () => {
    const ctx = tenant("t1")
    const written = new Set(buildCrudInvalidationTags("people", ctx, "entity"))
    expect(buildCrudReadTags("people", ctx, "entity").some((tag) => written.has(tag))).toBe(true)
    expect(buildCrudReadTags("people", ctx, "entity", "r1").some((tag) => written.has(tag))).toBe(false)
  })

  it("writes of another entity or tenant retire nothing here", () => {
    const written = new Set(buildCrudInvalidationTags("orders", tenant("t1"), "entity", "r1"))
    expect(buildCrudReadTags("people", tenant("t1"), "entity", "r1").some((tag) => written.has(tag))).toBe(false)
    const other = new Set(buildCrudInvalidationTags("people", tenant("t2"), "entity", "r1"))
    expect(buildCrudReadTags("people", tenant("t1"), "entity", "r1").some((tag) => other.has(tag))).toBe(false)
  })

  it("the entity tag, which other writers advance, still retires every read", () => {
    const ctx = tenant("t1")
    expect(buildCrudReadTags("people", ctx, "entity")).toContain(t(ctx, "people"))
    expect(buildCrudReadTags("people", ctx, "entity", "r1")).toContain(t(ctx, "people"))
  })

  it("a row id without its own tag fails closed to the entity-wide tags on both sides", () => {
    const ctx = tenant("t1")
    const longId = "x".repeat(200)
    expect(buildCrudInvalidationTags("people", ctx, "entity", longId)).toContain(t(ctx, "people"))
    expect(buildCrudInvalidationTags("people", ctx, "entity", { id: 1 })).toContain(t(ctx, "people"))
    expect(buildCrudReadTags("people", ctx, "entity", longId)).toContain(t(ctx, "people"))
  })

  it("numeric and string ids name the same row", () => {
    expect(buildCrudInvalidationTags("people", tenant("t1"), "entity", 7)).toEqual(buildCrudInvalidationTags("people", tenant("t1"), "entity", "7"))
  })

  it("entity+scope is the coarse set on both sides", () => {
    const ctx = tenant("t1")
    expect(buildCrudInvalidationTags("people", ctx, "entity+scope", "r1")).toEqual([t(ctx, "people"), t(ctx, "scope")])
    // A coarse read also carries the finer tag, so a write that proved the narrow mode still retires it.
    expect(buildCrudReadTags("people", ctx, "entity+scope", "r1")).toEqual([t(ctx, "people"), t(ctx, "scope"), t(ctx, "people#row:r1")])
    const narrowWrite = new Set(buildCrudInvalidationTags("people", ctx, "entity", "r1"))
    expect(buildCrudReadTags("people", ctx, "entity+scope", "r1").some((tag) => narrowWrite.has(tag))).toBe(true)
    expect(buildCrudReadTags("people", ctx, "entity+scope").some((tag) => narrowWrite.has(tag))).toBe(true)
  })

  it("platform scope keeps the bare module tag in reads", () => {
    expect(buildCrudReadTags("people", platform, "entity", "r1")).toEqual(["people:platform", "people", "people#row:r1:platform"])
    expect(buildCrudInvalidationTags("people", platform, "entity", "r1")).toEqual(["people#list:platform", "people#row:r1:platform"])
  })
})

describe("resolveCacheInvalidation: narrow only when provably self-contained", () => {
  const base = { cache: { enabled: true, tag: "people", keyPrefix: "p" }, moduleKey: "m", entity: { name: "people", fields: { id: {}, name: {} } }, crud: undefined, includes: undefined } as never
  const withOpts = (extra: Record<string, unknown>) => ({ ...(base as object), ...extra }) as never
  const bundleOf = (conditions: unknown[]) => ({ policies: conditions.map((compiledConditions) => ({ compiledConditions })) }) as never
  const own = { kind: "condition", field: "name", operator: "eq", value: "a" }

  it("an entity with no dependencies gets narrow invalidation, with or without a self-contained bundle", () => {
    expect(resolveCacheInvalidation(base, undefined)).toBe("entity")
    expect(resolveCacheInvalidation(base, null)).toBe("entity")
    expect(resolveCacheInvalidation(base, bundleOf([own, { kind: "and", filters: [own, { kind: "literal", value: true }] }]))).toBe("entity")
  })

  it("keeps the tenant-wide scope tag for everything it cannot prove", () => {
    expect(resolveCacheInvalidation(withOpts({ includes: { nodes: [] } }), undefined)).toBe("entity+scope")
    expect(resolveCacheInvalidation(withOpts({ crud: { list: { projectResult: () => undefined } } }), undefined)).toBe("entity+scope")
    expect(resolveCacheInvalidation(withOpts({ crud: { detail: { projectResult: () => undefined } } }), undefined)).toBe("entity+scope")
    expect(resolveCacheInvalidation(withOpts({ entity: { name: "people", fields: { id: {}, name: {} }, searchStrategy: { kind: "fullText" } } }), undefined)).toBe("entity+scope")
    expect(resolveCacheInvalidation(base, bundleOf([{ kind: "condition", field: "ghost", operator: "eq", value: 1 }]))).toBe("entity+scope")
    expect(resolveCacheInvalidation(base, bundleOf([{ kind: "mystery" }]))).toBe("entity+scope")
    expect(resolveCacheInvalidation(base, bundleOf([undefined]))).toBe("entity+scope")
    const hostile = { policies: [{ get compiledConditions(): never { throw new Error("boom") } }] } as never
    expect(resolveCacheInvalidation(base, hostile)).toBe("entity+scope")
  })

  it("an explicit setting wins in both directions", () => {
    expect(resolveCacheInvalidation(withOpts({ cache: { enabled: true, tag: "p", keyPrefix: "p", invalidation: "entity" }, includes: {} }), undefined)).toBe("entity")
    expect(resolveCacheInvalidation(withOpts({ cache: { enabled: true, tag: "p", keyPrefix: "p", invalidation: "entity+scope" } }), undefined)).toBe("entity+scope")
  })

  it("a verdict is memoized per bundle and entity columns, not shared between entities", () => {
    const bundle = bundleOf([own])
    expect(resolveCacheInvalidation(base, bundle)).toBe("entity")
    expect(resolveCacheInvalidation(withOpts({ entity: { name: "other", fields: { id: {} } } }), bundle)).toBe("entity+scope")
    expect(resolveCacheInvalidation(base, bundle)).toBe("entity")
  })
})

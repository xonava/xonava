import { describe, expect, it } from "vitest"
import { encodeTenantCacheTag } from "@xonava/core/persistence"
import { buildCrudInvalidationTags, buildCrudReadTags } from "../shared"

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
    expect(buildCrudReadTags("people", ctx, "entity+scope", "r1")).toEqual([t(ctx, "people"), t(ctx, "scope")])
  })

  it("platform scope keeps the bare module tag in reads", () => {
    expect(buildCrudReadTags("people", platform, "entity", "r1")).toEqual(["people:platform", "people", "people#row:r1:platform"])
    expect(buildCrudInvalidationTags("people", platform, "entity", "r1")).toEqual(["people#list:platform", "people#row:r1:platform"])
  })
})

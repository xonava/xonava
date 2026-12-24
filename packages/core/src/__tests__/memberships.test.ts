import { describe, expect, it } from "vitest"
import { createAbacAuthorizer, createAbacBundle, defineAbacModule, Predicate, evaluatePredicateTruth, findUnsupportedPredicateCombination, policyClauseToPredicate, coercePolicyValue } from "../domain/index"
import { predicateTruth } from "../domain/compiledPredicate"
import { findUnsupportedPredicateCombination as find } from "../domain/predicate"
import { assertEntityMemberships, attachMemberships, carryMemberships, defineEntity, membershipNames, predicateUsesMembership } from "../entity/index"
import { stripWidenedFields } from "../persistence/index"
import type { EntityDescriptor } from "../persistence/index"

const link: EntityDescriptor<any> = { name: "link", tenantField: "tenantId", fields: { tenantId: { type: "string" }, rowId: { type: "string" }, who: { type: "string" } } }
const entity = (membership: Record<string, unknown> = {}, over: object = {}): EntityDescriptor<any> => ({
  name: "row", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" } },
  memberships: { people: { link, rowField: "rowId", memberField: "who", ...membership } }, ...over,
})
const catalog = { people: { key: "people", type: "membership" as const, operators: ["includes" as const] }, title: { key: "title", type: "string" as const, operators: ["equals" as const] } }
const context = { userId: "u-1" }
const clause = (extra: object, effect: "allow" | "deny" = "allow") => policyClauseToPredicate({ clause: { field: "people", operator: "includes", ...extra } as never, context, fieldCatalog: catalog, effect })

describe("membership declaration", () => {
  it("accepts a well-formed one and lists its names", () => {
    expect(() => assertEntityMemberships(entity())).not.toThrow()
    expect(membershipNames(entity())).toEqual(["people"])
    expect(membershipNames({ name: "x", fields: {} })).toEqual([])
    expect(() => assertEntityMemberships({ name: "x", fields: {} })).not.toThrow()
    expect(() => assertEntityMemberships(entity({ link: { ...link, tenantField: undefined } }, { tenantField: undefined }))).not.toThrow()
  })
  it.each([
    ["a field name", { name: "row", fields: { id: { type: "string" } }, memberships: { id: { link, rowField: "rowId", memberField: "who" } } }, "name of a field"],
    ["no link", entity({ link: undefined }), "no link descriptor"],
    ["a link without fields", entity({ link: { name: "l" } }), "no link descriptor"],
    ["a self link", entity({ link: { ...link, name: "row" } }), "the entity itself"],
    ["a missing row field", entity({ rowField: "nope" }), "rowField or memberField"],
    ["a missing member field", entity({ memberField: "nope" }), "rowField or memberField"],
    ["an unscoped link", entity({ link: { ...link, tenantField: undefined } }), "tenant scoped"],
  ])("refuses %s", (_label, descriptor, message) => {
    const run = () => assertEntityMemberships(descriptor as EntityDescriptor<any>)
    expect(run).toThrow(message)
    expect(run).toThrow(/Fix: change the declaration: [a-z]/)
  })
  it("refuses a read cache in defineEntity", () => {
    const define = (cache: false | object) => defineEntity<any, never, never>({ moduleKey: "m.rows", entity: entity(), entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, routes: { create: false, update: false, delete: false }, cache } as never)
    expect(() => define({})).toThrow("memberships and a read cache")
    expect(() => define(false)).not.toThrow()
  })
})

describe("membership declaration edges", () => {
  it("treats the same name in another namespace as a different entity, and the same object as itself", () => {
    expect(() => assertEntityMemberships(entity({ link: { ...link, name: "row", namespace: "other" } }))).not.toThrow()
    const self = entity()
    self.memberships = { people: { link: self, rowField: "id", memberField: "tenantId" } }
    expect(() => assertEntityMemberships(self)).toThrow("the entity itself")
  })
  it("replaces attached members, and ignores a source that has none or is not a row", () => {
    const row = {}
    attachMemberships(row, { people: ["a"] })
    attachMemberships(row, { people: ["b"] })
    expect((row as { people: string[] }).people).toEqual(["b"])
    expect(Object.isFrozen((row as { people: string[] }).people)).toBe(true)
    expect(carryMemberships("x" as unknown, { id: 1 })).toEqual({ id: 1 })
    expect(carryMemberships(row, "x" as unknown)).toBe("x")
  })
})

describe("application scope", () => {
  it("refuses memberships, which cannot tie a link to the application", () => {
    const define = () => defineEntity<any, never, never>({ moduleKey: "m.rows", entity: entity({}, { tenantField: undefined }), entityScope: { kind: "application" }, policy: { skipCapabilityCheck: true }, routes: { create: false, update: false, delete: false }, cache: false } as never)
    expect(define).toThrow("application scope")
  })
})

describe("membership in policies", () => {
  it("compiles includes with a user attribute or a value", () => {
    expect(clause({ userAttr: "user.id" })).toEqual({ success: true, predicate: Predicate.memberIncludes("people", "u-1") })
    expect(clause({ value: "u-2" })).toEqual({ success: true, predicate: Predicate.memberIncludes("people", "u-2") })
  })
  it("fails closed for an unresolved user attribute", () => {
    expect(clause({ userAttr: "user.branchId" })).toEqual({ success: true, predicate: Predicate.alwaysFalse() })
    expect(clause({ userAttr: "user.branchId" }, "deny")).toEqual({ success: true, predicate: Predicate.alwaysTrue() })
  })
  it("refuses any other shape", () => {
    expect(clause({ values: ["a"] }).success).toBe(false)
    expect(clause({ value: 3 }).success).toBe(false)
    expect(clause({ operator: "equals", value: "a" }).success).toBe(false)
    expect(policyClauseToPredicate({ clause: { field: "title", operator: "includes", value: "a" } as never, context, fieldCatalog: catalog }).success).toBe(false)
    expect(() => coercePolicyValue({ type: "membership", value: 1 })).toThrow("string member id")
    expect(coercePolicyValue({ type: "membership", value: "a" })).toBe("a")
  })
  it("allows only memberIncludes with a string on a membership field", () => {
    expect(find(Predicate.memberIncludes("people", "a"), catalog)).toBeUndefined()
    expect(find(Predicate.eq("people", "a"), catalog)).toBeDefined()
    expect(find(Predicate.memberIncludes("title", "a"), catalog)).toBeDefined()
    expect(find({ kind: "condition", field: "people", op: "memberIncludes", value: 1 }, catalog)).toBeDefined()
    expect(findUnsupportedPredicateCombination).toBe(find)
  })
})

describe("membership values on records", () => {
  const condition = Predicate.memberIncludes("people", "a")
  it("is UNKNOWN when absent, never empty", () => {
    expect(evaluatePredicateTruth({}, condition)).toBeNull()
    expect(evaluatePredicateTruth({ people: "a" }, condition)).toBeNull()
    const attached = (people: string[]) => { const row = {}; attachMemberships(row, { people }); return row }
    expect(evaluatePredicateTruth(attached([]), condition)).toBe(false)
    expect(evaluatePredicateTruth(attached(["A", "a "]), condition)).toBe(false)
    expect(evaluatePredicateTruth(attached(["a"]), condition)).toBe(true)
  })
  it("attaches hidden members that only the framework's own copies keep", () => {
    const row = { id: "1" }
    attachMemberships(row, { people: ["a"] })
    expect(evaluatePredicateTruth(row, condition)).toBe(true)
    expect(JSON.stringify(row)).toBe("{\"id\":\"1\"}")
    expect(Object.keys(row)).toEqual(["id"])
    expect(evaluatePredicateTruth({ ...row }, condition)).toBeNull()
    expect(evaluatePredicateTruth(carryMemberships(row, { ...row }), condition)).toBe(true)
    expect(evaluatePredicateTruth(stripWidenedFields({ ...row }, new Set(["id"])), condition)).toBeNull()
    expect(evaluatePredicateTruth(stripWidenedFields(row, new Set(["id"])) as never, condition)).toBe(true)
    expect(carryMemberships(row, row)).toBe(row)
    expect(carryMemberships(null, row)).toBe(row)
    expect(carryMemberships(row, null)).toBeNull()
    expect(carryMemberships({}, { id: "2" })).toEqual({ id: "2" })
    const frozen = Object.freeze({ id: "3" })
    expect(carryMemberships(row, frozen)).toBe(frozen)
  })
  it("finds a membership anywhere in a tree", () => {
    for (const tree of [condition, Predicate.not(condition), Predicate.and(Predicate.eq("id", "1"), Predicate.or(condition))]) expect(predicateUsesMembership(tree)).toBe(true)
    for (const tree of [Predicate.eq("id", "1"), Predicate.literal(true), Predicate.not(Predicate.eq("id", "1")), Predicate.and()]) expect(predicateUsesMembership(tree)).toBe(false)
  })
})

describe("forged members", () => {
  const condition = Predicate.memberIncludes("people", "a")
  const real = { id: "1" }
  attachMemberships(real, { people: ["a"] })
  const genuine = (real as unknown as { people: string[] }).people
  const forgeries: [string, object][] = [
    ["a literal array", { people: ["a"] }],
    ["an empty literal array", { people: [] }],
    ["a copied array", { people: [...genuine] }],
    ["a sliced array", { people: genuine.slice() }],
    ["a cloned row", structuredClone({ people: genuine })],
    ["a JSON round trip", JSON.parse(JSON.stringify({ people: genuine })) as object],
    ["a cast object", { people: Object.assign(Object.create(Array.prototype) as object, { 0: "a", length: 1 }) }],
    ["a proxy of the genuine array", { people: new Proxy(genuine, {}) }],
  ]
  it.each(forgeries)("does not believe %s", (_label, record) => {
    expect(evaluatePredicateTruth(record as never, condition)).toBeNull()
    for (let i = 0; i < 50; i += 1) expect(predicateTruth(holder, record as never, condition)).toBeNull()
  })
  const holder = {}
  it("is refused under allow and still denied under deny by the record decision", async () => {
    const catalogModule = defineAbacModule({ moduleKey: "m", actions: ["create"], capabilities: [], fields: { people: catalog.people } })
    const authorizer = async (effect: "allow" | "deny") => createAbacAuthorizer(await createAbacBundle({
      mode: "platform", moduleKey: "m", catalog: catalogModule, context: { userId: "a" },
      provider: { resolve: async () => [
        ...(effect === "deny" ? [{ source: { policyId: "all", scopeType: "platform_default" as const }, moduleKey: "m", effect: "allow" as const, priority: 1, payload: { actions: ["create"], capabilities: [], conditions: { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } } } }] : []),
        { source: { policyId: "p", scopeType: "platform_default" as const }, moduleKey: "m", effect, priority: 1, payload: { actions: ["create"], capabilities: [], conditions: { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [{ field: "people", operator: "includes" as const, userAttr: "user.id" }] } } } },
      ] },
    }))
    for (const [, record] of forgeries) {
      expect((await authorizer("allow")).canRecordAction("create", record as never)).toBe(false)
      expect((await authorizer("deny")).canRecordAction("create", record as never)).toBe(false)
    }
    expect((await authorizer("allow")).canRecordAction("create", real)).toBe(true)
  })
})

import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { defineEntity } from "../defineEntity"
import { DEFAULT_INCLUDE_BUDGET, MAX_INCLUDE_BUDGET, compileIncludeBudget } from "../relations"
import { resolveIncludeAllowlist } from "../includePlan"
import { includeGraph } from "./includeFixture"

const base = {
  moduleKey: "test.thing",
  entity: { name: "thing", fields: { id: { type: "string" as const }, ownerId: { type: "string" as const }, name: { type: "string" as const } } },
  entityScope: { kind: "platform" as const, acknowledged: true as const },
  policy: { skipCapabilityCheck: true as const },
  routes: { create: false, update: false, delete: false },
}
const target = () => includeGraph().organization

function define(extra: Record<string, unknown>) {
  return defineEntity({ ...base, ...extra } as never)
}

describe("relation declarations", () => {
  it("accepts an entity without relations unchanged and stores declared relations frozen", () => {
    expect(define({}).relations).toBeUndefined()
    const definition = define({ relations: { owner: { kind: "many-to-one", target, localKey: "ownerId", targetKey: "id" } }, includes: { detail: ["owner"] } })
    expect(Object.isFrozen(definition.relations)).toBe(true)
    expect(Object.isFrozen(definition.includes)).toBe(true)
    expect(definition.includes?.detail).toEqual(["owner"])
  })

  it.each([
    ["a name that is not lower camel case", { Owner: { kind: "many-to-one", target, localKey: "ownerId", targetKey: "id" } }],
    ["a name that collides with a field", { name: { kind: "many-to-one", target, localKey: "ownerId", targetKey: "id" } }],
    ["an unknown kind", { owner: { kind: "many-to-many", target, localKey: "ownerId", targetKey: "id" } }],
    ["a target that is not a function", { owner: { kind: "many-to-one", target: {}, localKey: "ownerId", targetKey: "id" } }],
    ["an unknown local key", { owner: { kind: "many-to-one", target, localKey: "missing", targetKey: "id" } }],
    ["an empty target key", { owner: { kind: "many-to-one", target, localKey: "ownerId", targetKey: " " } }],
    ["an unknown property", { owner: { kind: "many-to-one", target, localKey: "ownerId", targetKey: "id", cascade: true } }],
    ["relations that are not an object", [] as never],
  ])("refuses %s", (_label, relations) => {
    expect(() => define({ relations })).toThrow(ConfigurationError)
  })

  const owner = { owner: { kind: "many-to-one", target, localKey: "ownerId", targetKey: "id" } }
  it.each([
    ["a path that names an undeclared relation", { detail: ["other"] }],
    ["a path without its ancestor", { detail: ["owner.posts"] }],
    ["a duplicate path", { detail: ["owner", "owner"] }],
    ["a malformed path", { detail: ["owner."] }],
    ["an unknown route", { search: ["owner"] }],
    ["a path deeper than the global ceiling", { detail: ["owner", "owner.a", "owner.a.b", "owner.a.b.c", "owner.a.b.c.d"] }],
    ["includes that are not an object", [] as never],
  ])("refuses an include allowlist with %s", (_label, includes) => {
    expect(() => define({ relations: owner, includes })).toThrow(ConfigurationError)
  })

  it("refuses an allowlist for a disabled read route", () => {
    expect(() => define({ relations: owner, includes: { list: ["owner"] }, routes: { ...base.routes, list: false } })).toThrow(ConfigurationError)
  })

  it("refuses more allowlisted paths than the cap", () => {
    const relations = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`r${index}`, owner.owner]))
    expect(() => define({ relations, includes: { detail: Object.keys(relations) } })).toThrow(ConfigurationError)
  })
})

describe("include budgets", () => {
  it("defaults, and merges declared limits over the defaults", () => {
    expect(compileIncludeBudget("thing")).toBe(DEFAULT_INCLUDE_BUDGET)
    expect(compileIncludeBudget("thing", { maxDepth: 3 })).toEqual({ ...DEFAULT_INCLUDE_BUDGET, maxDepth: 3 })
    expect(Object.isFrozen(compileIncludeBudget("thing", { maxDepth: 3 }))).toBe(true)
    expect(compileIncludeBudget("thing", { maxDepth: undefined } as never)).toEqual(DEFAULT_INCLUDE_BUDGET)
    expect(compileIncludeBudget("thing", { keysPerQuery: 10, pageSize: 25 })).toEqual({ ...DEFAULT_INCLUDE_BUDGET, keysPerQuery: 10, pageSize: 25 })
    for (const key of ["keysPerQuery", "pageSize"]) {
      expect(() => compileIncludeBudget("thing", { [key]: 101 })).toThrow(/whole number from 1 to 100 .*Fix:/)
      expect(() => compileIncludeBudget("thing", { [key]: 0 })).toThrow(/whole number from 1 to 100 .*Fix:/)
    }
  })

  it.each([
    [{ maxDepth: 0 }], [{ maxDepth: 1.5 }], [{ maxRows: -1 }], [{ maxQueries: Number.NaN }],
    [{ maxDepth: MAX_INCLUDE_BUDGET.maxDepth + 1 }], [{ maxRows: MAX_INCLUDE_BUDGET.maxRows + 1 }],
    [{ bogus: 1 }], [null], [[]],
  ])("refuses invalid limits %j", (limits) => {
    expect(() => compileIncludeBudget("thing", limits as never)).toThrow(ConfigurationError)
  })

  it("accepts every limit at its ceiling", () => {
    expect(compileIncludeBudget("thing", { ...MAX_INCLUDE_BUDGET })).toEqual(MAX_INCLUDE_BUDGET)
  })

  it("refuses invalid limits at definition time", () => {
    expect(() => define({ includeLimits: { maxDepth: 99 } })).toThrow(ConfigurationError)
  })
})

describe("allowlist resolution", () => {
  it("resolves paths across entities, caches the result and reports the same object", () => {
    const { user } = includeGraph()
    const first = resolveIncludeAllowlist(user, "detail")
    expect([...first.steps.keys()].sort()).toEqual(["org", "org2", "posts", "posts.author"])
    expect(resolveIncludeAllowlist(user, "detail")).toBe(first)
    expect(first.steps.get("posts.author")?.target).toBe(user)
  })

  it("resolves an empty allowlist to no steps", () => {
    expect(resolveIncludeAllowlist(includeGraph().post, "list").steps.size).toBe(0)
  })

  it("refuses a path deeper than the entity's maxDepth when the allowlist is resolved", () => {
    const { user } = includeGraph({ limits: { maxDepth: 1 } })
    expect(() => resolveIncludeAllowlist(user, "detail")).toThrow(/deeper than/)
  })

  it("refuses a relation whose target key is not a field of the target", () => {
    const organization = includeGraph().organization
    const broken = define({ relations: { owner: { kind: "many-to-one", target: () => organization, localKey: "ownerId", targetKey: "nope" } }, includes: { detail: ["owner"] } })
    expect(() => resolveIncludeAllowlist(broken, "detail")).toThrow(/unknown target key/)
  })

  it("refuses a relation that joins fields of incompatible types", () => {
    const numeric = defineEntity({ ...base, moduleKey: "test.numeric", entity: { name: "numeric", fields: { id: { type: "number" as const }, name: { type: "string" as const } } }, relations: undefined } as never)
    const broken = define({ relations: { owner: { kind: "many-to-one", target: () => numeric, localKey: "ownerId", targetKey: "id" } }, includes: { detail: ["owner"] } })
    expect(() => resolveIncludeAllowlist(broken, "detail")).toThrow(/incompatible types/)
  })

  it("accepts string, uuid and enum keys as one kind and number and integer as one kind", () => {
    const uuidTarget = defineEntity({ ...base, moduleKey: "test.uuid", entity: { name: "uuidThing", fields: { id: { type: "uuid" as const }, name: { type: "string" as const } } } } as never)
    const ok = define({ relations: { owner: { kind: "many-to-one", target: () => uuidTarget, localKey: "ownerId", targetKey: "id" } }, includes: { detail: ["owner"] } })
    expect(resolveIncludeAllowlist(ok, "detail").steps.size).toBe(1)
    const intTarget = defineEntity({ ...base, moduleKey: "test.int", entity: { name: "intThing", fields: { id: { type: "integer" as const }, name: { type: "string" as const } } } } as never)
    const numberOwner = defineEntity({ ...base, moduleKey: "test.num", entity: { name: "numOwner", fields: { id: { type: "string" as const }, ref: { type: "number" as const } } }, relations: { it: { kind: "many-to-one", target: () => intTarget, localKey: "ref", targetKey: "id" } }, includes: { detail: ["it"] } } as never)
    expect(resolveIncludeAllowlist(numberOwner, "detail").steps.size).toBe(1)
  })

  it("refuses a target that is not a compiled definition", () => {
    const broken = define({ relations: { owner: { kind: "many-to-one", target: () => ({}), localKey: "ownerId", targetKey: "id" } }, includes: { detail: ["owner"] } })
    expect(() => resolveIncludeAllowlist(broken, "detail")).toThrow(/compiled entity definition/)
  })

  it("refuses a json key because a json value is never a join key", () => {
    const jsonTarget = defineEntity({ ...base, moduleKey: "test.json", entity: { name: "jsonThing", fields: { id: { type: "string" as const }, data: { type: "json" as const } } } } as never)
    const jsonOwner = defineEntity({ ...base, moduleKey: "test.jsonowner", entity: { name: "jsonOwner", fields: { id: { type: "string" as const }, data: { type: "json" as const } } }, relations: { it: { kind: "many-to-one", target: () => jsonTarget, localKey: "data", targetKey: "data" } }, includes: { detail: ["it"] } } as never)
    expect(() => resolveIncludeAllowlist(jsonOwner, "detail")).toThrow(/incompatible types/)
  })
})

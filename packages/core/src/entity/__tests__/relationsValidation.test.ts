import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { DEFAULT_INCLUDE_BUDGET, MAX_INCLUDE_BUDGET, compileIncludeBudget, validateRelationDeclarations } from "../relations"

const target = () => undefined
const owner = { kind: "many-to-one", target, localKey: "ownerId", targetKey: "id" }
const fields = { id: {}, ownerId: {}, name: {} }
const call = (overrides: Record<string, unknown>) => validateRelationDeclarations({
  entityName: "thing", fields, relations: { owner }, includes: undefined, includeLimits: undefined, routes: { list: true, detail: true }, ...overrides,
} as never)

describe("validateRelationDeclarations messages and boundaries", () => {
  it("accepts a valid declaration", () => {
    expect(() => call({ includes: { list: ["owner"], detail: ["owner"] } })).not.toThrow()
    expect(() => call({ relations: undefined })).not.toThrow()
  })

  it.each([
    ["null relations", { relations: null }, 'Entity "thing" has a relations declaration that is not an object. Fix: declare relations as an object keyed by relation name.'],
    ["array relations", { relations: [] }, 'Entity "thing" has a relations declaration that is not an object. Fix: declare relations as an object keyed by relation name.'],
    ["string relations", { relations: "x" }, 'Entity "thing" has a relations declaration that is not an object. Fix: declare relations as an object keyed by relation name.'],
    ["an upper-case name", { relations: { Owner: owner } }, /invalid relation name "Owner"/],
    ["a name with a dash", { relations: { "o-w": owner } }, /invalid relation name/],
    ["a name over 64 characters", { relations: { ["a".repeat(65)]: owner } }, /invalid relation name/],
    ["a name starting with a digit", { relations: { "1a": owner } }, /invalid relation name/],
    ["a field collision", { relations: { name: owner } }, /collides with a field/],
    ["a null relation", { relations: { owner: null } }, 'Entity "thing" relation "owner" is not a relation object. Fix: declare it as { kind, target, localKey, targetKey }.'],
    ["an array relation", { relations: { owner: [] } }, 'Entity "thing" relation "owner" is not a relation object. Fix: declare it as { kind, target, localKey, targetKey }.'],
    ["a primitive relation", { relations: { owner: 3 } }, 'Entity "thing" relation "owner" is not a relation object. Fix: declare it as { kind, target, localKey, targetKey }.'],
    ["an unknown key", { relations: { owner: { ...owner, cascade: true } } }, /unknown key\(s\): cascade/],
    ["an unknown kind", { relations: { owner: { ...owner, kind: "x" } } }, 'Entity "thing" relation "owner" has an unknown kind. Fix: use one or many.'],
    ["a missing kind", { relations: { owner: { ...owner, kind: undefined } } }, 'Entity "thing" relation "owner" has an unknown kind. Fix: use one or many.'],
    ["a non-function target", { relations: { owner: { ...owner, target: {} } } }, /target must be a function/],
    ["an unknown local key", { relations: { owner: { ...owner, localKey: "nope" } } }, /unknown local key "nope"/],
    ["a non-string local key", { relations: { owner: { ...owner, localKey: 3 } } }, /unknown local key "3"/],
    ["a blank target key", { relations: { owner: { ...owner, targetKey: "  " } } }, 'Entity "thing" relation "owner" has no usable target key. Fix: set targetKey to a field name of the target entity.'],
    ["a non-string target key", { relations: { owner: { ...owner, targetKey: 3 } } }, 'Entity "thing" relation "owner" has no usable target key. Fix: set targetKey to a field name of the target entity.'],
    ["null includes", { includes: null }, 'Entity "thing" has an includes declaration that is not an object. Fix: declare includes as { list?: [paths], detail?: [paths] }.'],
    ["array includes", { includes: [] }, 'Entity "thing" has an includes declaration that is not an object. Fix: declare includes as { list?: [paths], detail?: [paths] }.'],
    ["string includes", { includes: "x" }, 'Entity "thing" has an includes declaration that is not an object. Fix: declare includes as { list?: [paths], detail?: [paths] }.'],
    ["an unknown route", { includes: { all: ["owner"] } }, 'Entity "thing" declares includes for unknown route "all". Fix: use list or detail.'],
    ["a non-array allowlist", { includes: { list: "owner" } }, /must be an array of at most 64 paths/],
    ["a disabled route", { includes: { list: ["owner"] }, routes: { list: false, detail: true } }, 'Entity "thing" declares includes for the "list" route, which is disabled, so they would never apply. Fix: enable the route or remove the includes.'],
    ["a duplicate path", { includes: { list: ["owner", "owner"] } }, /lists "owner" twice/],
    ["an undeclared relation", { includes: { list: ["nope"] } }, 'Entity "thing" includes.list path "nope" names a relation the entity does not declare. Fix: declare the relation, or correct the path.'],
    ["a path with an upper-case head", { includes: { list: ["Owner"] } }, 'Entity "thing" includes.list has a path that is not a relation path. Fix: use a relation name, or dotted relation names such as "owner.team".'],
    ["a non-string path", { includes: { list: [3] } }, 'Entity "thing" includes.list has a path that is not a relation path. Fix: use a relation name, or dotted relation names such as "owner.team".'],
    ["a path with an empty segment", { includes: { list: ["owner."] } }, 'Entity "thing" includes.list has a path that is not a relation path. Fix: use a relation name, or dotted relation names such as "owner.team".'],
    ["a path with a leading dot", { includes: { list: [".owner"] } }, 'Entity "thing" includes.list has a path that is not a relation path. Fix: use a relation name, or dotted relation names such as "owner.team".'],
    ["a path with trailing text", { includes: { list: ["owner x"] } }, 'Entity "thing" includes.list has a path that is not a relation path. Fix: use a relation name, or dotted relation names such as "owner.team".'],
    ["a second segment starting with a digit", { includes: { list: ["owner", "owner.1a"] } }, 'Entity "thing" includes.list has a path that is not a relation path. Fix: use a relation name, or dotted relation names such as "owner.team".'],
    ["a second segment with a symbol", { includes: { list: ["owner", "owner.a-b"] } }, 'Entity "thing" includes.list has a path that is not a relation path. Fix: use a relation name, or dotted relation names such as "owner.team".'],
    ["a path deeper than the ceiling", { includes: { list: ["owner", "owner.a", "owner.a.b", "owner.a.b.c", "owner.a.b.c.d"] } }, 'Entity "thing" includes.list has a path that is not a relation path. Fix: use a relation name, or dotted relation names such as "owner.team".'],
    ["a path without its ancestor", { includes: { list: ["owner.a"] } }, /without its ancestor "owner"/],
    ["a deeper path without its middle ancestor", { includes: { list: ["owner", "owner.a.b"] } }, /without its ancestor "owner.a"/],
    ["invalid include limits", { includeLimits: { maxDepth: 0 } }, 'Entity "thing" include limit "maxDepth" is not a positive integer. Fix: set it to a whole number of at least 1.'],
  ])("refuses %s", (_label, overrides, message) => {
    expect(() => call(overrides)).toThrow(ConfigurationError)
    expect(() => call(overrides)).toThrow(message)
  })

  it("accepts a path at the depth ceiling, the allowlist cap and names at the length cap", () => {
    const relations = { owner, ["a".repeat(64)]: owner }
    expect(() => call({ relations, includes: { list: ["owner", "a".repeat(64)] } })).not.toThrow()
    expect(() => call({ relations: { a: owner, b: owner, c: owner }, includes: { list: ["a", "a.b", "a.b.c", "a.b.c.d"] } })).not.toThrow()
    const many = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`r${String(i)}`, owner]))
    expect(() => call({ relations: many, includes: { list: Object.keys(many) } })).not.toThrow()
    expect(() => call({ relations: { ...many, extra: owner }, includes: { list: [...Object.keys(many), "extra"] } })).toThrow(/at most 64 paths/)
  })

  it("accepts an allowlist with undefined routes", () => {
    expect(() => call({ includes: { list: undefined, detail: ["owner"] } })).not.toThrow()
  })

  it("validates include limits only when they are given", () => {
    expect(() => call({ includeLimits: { maxDepth: 1 } })).not.toThrow()
    expect(() => call({ includeLimits: { nope: 1 } })).toThrow('Entity "thing" declares unknown include limit "nope". Fix: use only the limits the framework defines (maxDepth and the other include budget keys).')
  })
})

describe("compileIncludeBudget messages", () => {
  it("returns the shared default object when nothing is declared", () => {
    expect(compileIncludeBudget("thing")).toBe(DEFAULT_INCLUDE_BUDGET)
    expect(compileIncludeBudget("thing", {})).toEqual(DEFAULT_INCLUDE_BUDGET)
  })

  it.each([[null], [[]], ["x"]])("refuses limits %j", (limits) => {
    expect(() => compileIncludeBudget("thing", limits as never)).toThrow('Entity "thing" has an includeLimits value that is not an object. Fix: declare includeLimits as an object of positive integers.')
  })

  it("names the key in each refusal", () => {
    expect(() => compileIncludeBudget("thing", { bogus: 1 } as never)).toThrow('Entity "thing" declares unknown include limit "bogus". Fix: use only the limits the framework defines (maxDepth and the other include budget keys).')
    for (const key of Object.keys(MAX_INCLUDE_BUDGET) as Array<keyof typeof MAX_INCLUDE_BUDGET>) {
      expect(() => compileIncludeBudget("thing", { [key]: MAX_INCLUDE_BUDGET[key] + 1 })).toThrow(new RegExp(`include limit ${key} exceeds the maximum of ${String(MAX_INCLUDE_BUDGET[key])}`))
      expect(() => compileIncludeBudget("thing", { [key]: 0 })).toThrow(new RegExp(`include limit "${key}" is not a positive integer`))
      expect(() => compileIncludeBudget("thing", { [key]: 1.5 })).toThrow(/include limit "\w+" is not a positive integer/)
      expect(compileIncludeBudget("thing", { [key]: MAX_INCLUDE_BUDGET[key] })[key]).toBe(MAX_INCLUDE_BUDGET[key])
    }
  })

  it("takes keysPerQuery and pageSize from 1 up to the repository's 100, and refuses more, zero and fractions", () => {
    expect(compileIncludeBudget("E", { keysPerQuery: 25, pageSize: 1 })).toMatchObject({ keysPerQuery: 25, pageSize: 1 })
    expect(compileIncludeBudget("E", { keysPerQuery: 100, pageSize: 100 })).toMatchObject({ keysPerQuery: 100, pageSize: 100 })
    for (const key of ["keysPerQuery", "pageSize"]) for (const value of [101, 0, -1, 1.5, Number.NaN]) expect(() => compileIncludeBudget("E", { [key]: value }), `${key} ${value}`).toThrow(ConfigurationError)
  })

  it("holds the documented defaults and ceilings, frozen", () => {
    expect(DEFAULT_INCLUDE_BUDGET).toEqual({ maxDepth: 2, maxRelations: 5, maxQueries: 8, maxFanout: 50, maxRows: 500, concurrency: 1, keysPerQuery: 100, pageSize: 100 })
    expect(MAX_INCLUDE_BUDGET).toEqual({ maxDepth: 4, maxRelations: 16, maxQueries: 32, maxFanout: 1000, maxRows: 10000, concurrency: 8, keysPerQuery: 100, pageSize: 100 })
    expect(Object.isFrozen(DEFAULT_INCLUDE_BUDGET)).toBe(true)
    expect(Object.isFrozen(MAX_INCLUDE_BUDGET)).toBe(true)
    expect(Object.isFrozen(compileIncludeBudget("thing", { maxDepth: 1 }))).toBe(true)
  })
})

describe("include budget constants", () => {
  it("pins the defaults and ceilings", () => {
    expect({ ...DEFAULT_INCLUDE_BUDGET }).toEqual({ maxDepth: 2, maxRelations: 5, maxQueries: 8, maxFanout: 50, maxRows: 500, concurrency: 1, keysPerQuery: 100, pageSize: 100 })
    expect({ ...MAX_INCLUDE_BUDGET }).toEqual({ maxDepth: 4, maxRelations: 16, maxQueries: 32, maxFanout: 1000, maxRows: 10_000, concurrency: 8, keysPerQuery: 100, pageSize: 100 })
  })
})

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
    ["null relations", { relations: null }, /invalid relations/],
    ["array relations", { relations: [] }, /invalid relations/],
    ["string relations", { relations: "x" }, /invalid relations/],
    ["an upper-case name", { relations: { Owner: owner } }, /invalid relation name "Owner"/],
    ["a name with a dash", { relations: { "o-w": owner } }, /invalid relation name/],
    ["a name over 64 characters", { relations: { ["a".repeat(65)]: owner } }, /invalid relation name/],
    ["a name starting with a digit", { relations: { "1a": owner } }, /invalid relation name/],
    ["a field collision", { relations: { name: owner } }, /collides with a field/],
    ["a null relation", { relations: { owner: null } }, /relation "owner" is invalid/],
    ["an array relation", { relations: { owner: [] } }, /relation "owner" is invalid/],
    ["a primitive relation", { relations: { owner: 3 } }, /relation "owner" is invalid/],
    ["an unknown key", { relations: { owner: { ...owner, cascade: true } } }, /unknown key\(s\): cascade/],
    ["an unknown kind", { relations: { owner: { ...owner, kind: "x" } } }, /invalid kind/],
    ["a missing kind", { relations: { owner: { ...owner, kind: undefined } } }, /invalid kind/],
    ["a non-function target", { relations: { owner: { ...owner, target: {} } } }, /target must be a function/],
    ["an unknown local key", { relations: { owner: { ...owner, localKey: "nope" } } }, /unknown local key "nope"/],
    ["a non-string local key", { relations: { owner: { ...owner, localKey: 3 } } }, /unknown local key "3"/],
    ["a blank target key", { relations: { owner: { ...owner, targetKey: "  " } } }, /invalid target key/],
    ["a non-string target key", { relations: { owner: { ...owner, targetKey: 3 } } }, /invalid target key/],
    ["null includes", { includes: null }, /invalid includes/],
    ["array includes", { includes: [] }, /invalid includes/],
    ["string includes", { includes: "x" }, /invalid includes/],
    ["an unknown route", { includes: { all: ["owner"] } }, /invalid include route "all"/],
    ["a non-array allowlist", { includes: { list: "owner" } }, /must be an array of at most 64 paths/],
    ["a disabled route", { includes: { list: ["owner"] }, routes: { list: false, detail: true } }, /disabled "list" route/],
    ["a duplicate path", { includes: { list: ["owner", "owner"] } }, /lists "owner" twice/],
    ["an undeclared relation", { includes: { list: ["nope"] } }, /names an undeclared relation/],
    ["a path with an upper-case head", { includes: { list: ["Owner"] } }, /invalid path "Owner"/],
    ["a non-string path", { includes: { list: [3] } }, /invalid path "3"/],
    ["a path with an empty segment", { includes: { list: ["owner."] } }, /invalid path/],
    ["a path with a leading dot", { includes: { list: [".owner"] } }, /invalid path/],
    ["a path with trailing text", { includes: { list: ["owner x"] } }, /invalid path/],
    ["a second segment starting with a digit", { includes: { list: ["owner", "owner.1a"] } }, /invalid path/],
    ["a second segment with a symbol", { includes: { list: ["owner", "owner.a-b"] } }, /invalid path/],
    ["a path deeper than the ceiling", { includes: { list: ["owner", "owner.a", "owner.a.b", "owner.a.b.c", "owner.a.b.c.d"] } }, /invalid path "owner.a.b.c.d"/],
    ["a path without its ancestor", { includes: { list: ["owner.a"] } }, /without its ancestor "owner"/],
    ["a deeper path without its middle ancestor", { includes: { list: ["owner", "owner.a.b"] } }, /without its ancestor "owner.a"/],
    ["invalid include limits", { includeLimits: { maxDepth: 0 } }, /invalid include limit for maxDepth/],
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
    expect(() => call({ includeLimits: { nope: 1 } })).toThrow(/unknown include limit nope/)
  })
})

describe("compileIncludeBudget messages", () => {
  it("returns the shared default object when nothing is declared", () => {
    expect(compileIncludeBudget("thing")).toBe(DEFAULT_INCLUDE_BUDGET)
    expect(compileIncludeBudget("thing", {})).toEqual(DEFAULT_INCLUDE_BUDGET)
  })

  it.each([[null], [[]], ["x"]])("refuses limits %j", (limits) => {
    expect(() => compileIncludeBudget("thing", limits as never)).toThrow(/invalid include limits/)
  })

  it("names the key in each refusal", () => {
    expect(() => compileIncludeBudget("thing", { bogus: 1 } as never)).toThrow(/unknown include limit bogus/)
    for (const key of Object.keys(MAX_INCLUDE_BUDGET) as Array<keyof typeof MAX_INCLUDE_BUDGET>) {
      expect(() => compileIncludeBudget("thing", { [key]: MAX_INCLUDE_BUDGET[key] + 1 })).toThrow(new RegExp(`include limit ${key} exceeds the maximum of ${String(MAX_INCLUDE_BUDGET[key])}`))
      expect(() => compileIncludeBudget("thing", { [key]: 0 })).toThrow(new RegExp(`invalid include limit for ${key}`))
      expect(() => compileIncludeBudget("thing", { [key]: 1.5 })).toThrow(/invalid include limit/)
      expect(compileIncludeBudget("thing", { [key]: MAX_INCLUDE_BUDGET[key] })[key]).toBe(MAX_INCLUDE_BUDGET[key])
    }
  })

  it("holds the documented defaults and ceilings, frozen", () => {
    expect(DEFAULT_INCLUDE_BUDGET).toEqual({ maxDepth: 2, maxRelations: 5, maxQueries: 8, maxFanout: 50, maxRows: 500 })
    expect(MAX_INCLUDE_BUDGET).toEqual({ maxDepth: 4, maxRelations: 16, maxQueries: 32, maxFanout: 1000, maxRows: 10000 })
    expect(Object.isFrozen(DEFAULT_INCLUDE_BUDGET)).toBe(true)
    expect(Object.isFrozen(MAX_INCLUDE_BUDGET)).toBe(true)
    expect(Object.isFrozen(compileIncludeBudget("thing", { maxDepth: 1 }))).toBe(true)
  })
})

import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain"
import { defineEntity } from "../defineEntity"
import { assertEntityListRead, type EntityListReadValidationInput } from "../listRead"

const fields = { id: {}, name: {}, payload: {} }
const base = (over: Partial<EntityListReadValidationInput> = {}): EntityListReadValidationInput => ({ entityName: "E", fields, routes: { list: true }, hasProjectResult: true, ...over })
const refuse = (list: unknown, message: string, input: EntityListReadValidationInput = base()): void => {
  let error: unknown
  try { assertEntityListRead(input, list) } catch (caught) { error = caught }
  expect(error, message).toBeInstanceOf(ConfigurationError)
  expect((error as Error).message).toContain(message)
  expect((error as Error).message).toContain("Fix:")
}

describe("assertEntityListRead", () => {
  it("accepts nothing declared, either mode and declared hook reads", () => {
    expect(() => assertEntityListRead(base(), undefined)).not.toThrow()
    expect(() => assertEntityListRead(base(), {})).not.toThrow()
    expect(() => assertEntityListRead(base(), { abacProjection: "full" })).not.toThrow()
    expect(() => assertEntityListRead(base(), { abacProjection: "pushdown", projectResultReads: ["name", "payload"] })).not.toThrow()
    expect(() => assertEntityListRead(base({ hasProjectResult: false }), { abacProjection: "pushdown" })).not.toThrow()
  })

  it("refuses a declaration that is not a plain object or has unknown keys", () => {
    for (const bad of [null, "pushdown", [], 1, Object.create({ abacProjection: "pushdown" }) as unknown]) refuse(bad, "list must be an object")
    refuse({ abacProjectoin: "pushdown" }, 'unknown key "abacProjectoin". Allowed: abacProjection, projectResultReads. Fix: remove "abacProjectoin" from list.')
    expect(() => assertEntityListRead(base(), Object.assign(Object.create(null) as object, { abacProjection: "pushdown" }))).not.toThrow()
  })

  it("refuses anything but pushdown or full, so a typo never silently reads full or narrow", () => {
    for (const bad of ["Pushdown", "pushdown ", true, 1, null, "auto"]) refuse({ abacProjection: bad }, 'abacProjection must be "pushdown" or "full"')
  })

  it("refuses a declaration for an entity without a list route", () => {
    refuse({ abacProjection: "pushdown" }, "disables the list route", base({ routes: { list: false } }))
  })

  it("refuses hook reads without a hook, of unknown fields, repeated or mistyped", () => {
    refuse({ projectResultReads: ["name"] }, "no crud.list.projectResult hook", base({ hasProjectResult: false }))
    refuse({ projectResultReads: "name" }, "projectResultReads must be an array")
    refuse({ projectResultReads: ["nope"] }, '"nope", which is not a field of the entity')
    refuse({ projectResultReads: ["toString"] }, '"toString", which is not a field of the entity')
    refuse({ projectResultReads: [1] }, "which is not a field of the entity", base({ fields: { ...fields, 1: {} } }))
    refuse({ projectResultReads: ["name", "name"] }, "lists a field twice")
  })
})

describe("list on a defined entity", () => {
  const define = (list: unknown, crud: unknown = undefined) => defineEntity({
    moduleKey: "tenant.people",
    entity: { name: "person", primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, validation: {}, routes: { create: false, update: false, delete: false }, cache: false, audit: false,
    ...(list === undefined ? {} : { list }), ...(crud === undefined ? {} : { crud }),
  } as never)

  it("carries a frozen copy of the declaration to the compiled definition, and nothing when undeclared", () => {
    expect(define(undefined).list).toBeUndefined()
    const declared = { abacProjection: "pushdown" as const }
    const compiled = define(declared)
    expect(compiled.list).toEqual(declared)
    expect(compiled.list).not.toBe(declared)
    expect(Object.isFrozen(compiled.list)).toBe(true)
  })

  it("validates at definition time, against the entity's own hook and fields", () => {
    expect(() => define({ abacProjection: "pushdown", projectResultReads: ["name"] }, { list: { projectResult: async ({ result }: { result: unknown }) => result } })).not.toThrow()
    expect(() => define({ projectResultReads: ["name"] })).toThrow(ConfigurationError)
    expect(() => define({ abacProjection: "yes" })).toThrow(ConfigurationError)
  })
})

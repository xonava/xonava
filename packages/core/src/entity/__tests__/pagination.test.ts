import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain"
import { defineEntity } from "../defineEntity"
import { assertEntityPagination, isListTotalMode, type EntityPaginationValidationInput } from "../pagination"

const fields = { id: {}, createdAt: {}, name: {}, rank: {} }
const base = (over: Partial<EntityPaginationValidationInput> = {}): EntityPaginationValidationInput => ({
  entityName: "E", fields, routes: { list: true }, listDefaults: { sortColumn: "id" }, publicListFields: undefined, ...over,
})
const refuse = (pagination: unknown, message: string, input: EntityPaginationValidationInput = base()): void => {
  let error: unknown
  try { assertEntityPagination(input, pagination) } catch (caught) { error = caught }
  expect(error, message).toBeInstanceOf(ConfigurationError)
  expect((error as Error).message).toContain(message)
  expect((error as Error).message).toContain("Fix:")
}
const cursor = (over: Record<string, unknown> = {}) => ({ strategy: "cursor", uniqueFields: ["id"], ...over })

describe("isListTotalMode", () => {
  it("knows the three modes and nothing else", () => {
    for (const mode of ["exact", "bounded", "none"]) expect(isListTotalMode(mode)).toBe(true)
    for (const other of ["", "all", undefined, null, 1, ["exact"]]) expect(isListTotalMode(other)).toBe(false)
  })
})

describe("assertEntityPagination", () => {
  it("accepts an object without a prototype, and refuses a function", () => {
    expect(() => assertEntityPagination(base(), Object.assign(Object.create(null), cursor()))).not.toThrow()
    refuse(() => undefined, "pagination must be an object")
  })

  it("checks the numbers of a cursor strategy", () => {
    for (const [name, min, max] of [["maxCursorBytes", 1, 32_768], ["cursorTtlMs", 1, 31_536_000_000], ["pageSize", 1, 100], ["maxPageSize", 1, 100]] as const) {
      for (const value of [min, max]) expect(() => assertEntityPagination(base(), cursor({ [name]: value }))).not.toThrow()
      for (const value of [min - 1, max + 1]) refuse(cursor({ [name]: value }), `${name} must be a whole number from ${min} to ${max}`)
    }
  })

  it("refuses field names that are not text, and a list without a default order", () => {
    refuse(cursor({ uniqueFields: [["id"]] }), "is not a field of the entity")
    refuse(cursor({ uniqueFields: ["id", "name"], }), "(id, name)", base({ listDefaults: undefined }))
    refuse(cursor({ other: 1 }), "Allowed: strategy, uniqueFields, nullableFields, pageSize, maxPageSize, maxCursorBytes, cursorTtlMs.")
  })

  it("accepts nothing declared, the offset strategy and a well-formed cursor strategy", () => {
    expect(() => assertEntityPagination(base(), undefined)).not.toThrow()
    expect(() => assertEntityPagination(base(), { strategy: "offset" })).not.toThrow()
    expect(() => assertEntityPagination(base(), cursor())).not.toThrow()
    expect(() => assertEntityPagination(base(), cursor({ nullableFields: ["rank"], maxCursorBytes: 4096, cursorTtlMs: 60_000, uniqueFields: ["id", "createdAt"] }))).not.toThrow()
    expect(() => assertEntityPagination(base({ publicListFields: ["id", "name"] }), cursor())).not.toThrow()
  })

  it("refuses a declaration that is not an object of a known strategy", () => {
    for (const bad of [null, "cursor", [], 1, Object.create({ strategy: "cursor" }) as unknown]) refuse(bad, "pagination must be an object")
    refuse({}, 'strategy must be "offset" or "cursor"')
    refuse({ strategy: "keyset" }, 'strategy must be "offset" or "cursor"')
    refuse({ strategy: "offset", uniqueFields: ["id"] }, 'unknown setting "uniqueFields"')
    refuse(cursor({ total: "none" }), 'unknown key "total"')
    refuse(cursor({ maxOffset: 10 }), 'unknown key "maxOffset"')
    refuse(cursor({ extra: 1 }), 'unknown key "extra"')
  })

  it("accepts the offset total, cap and depth settings", () => {
    for (const total of ["exact", "bounded", "none"]) expect(() => assertEntityPagination(base(), { strategy: "offset", total })).not.toThrow()
    expect(() => assertEntityPagination(base(), { strategy: "offset", total: "none", totalCap: 1, maxOffset: 0 })).not.toThrow()
    expect(() => assertEntityPagination(base(), { strategy: "offset", totalCap: 10_000, maxOffset: 100_000_000 })).not.toThrow()
  })

  it("treats a setting that is explicitly undefined as not declared", () => {
    expect(() => assertEntityPagination(base(), { strategy: "offset", total: undefined, totalCap: undefined, maxOffset: undefined })).not.toThrow()
  })

  it("refuses an offset total that is not a mode, and a cap or depth that is not an integer in range, with a Fix", () => {
    for (const bad of ["None", "all", "", 1, null, true]) refuse({ strategy: "offset", total: bad }, "total must be one of exact, bounded, none (default bounded), got")
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "10", null]) refuse({ strategy: "offset", totalCap: bad }, "totalCap must be a whole number from 1 to 10000000 (default 10000), got")
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "10", null]) refuse({ strategy: "offset", maxOffset: bad }, "maxOffset must be a whole number from 0 to 100000000 (default 10000), got")
  })

  it("refuses a cursor strategy for an entity without a list route", () => {
    refuse(cursor(), "disables the list route", base({ routes: { list: false } }))
  })

  it("refuses unique and nullable fields the entity does not declare, repeat or mistype", () => {
    refuse(cursor({ uniqueFields: "id" }), "uniqueFields must be an array")
    refuse(cursor({ uniqueFields: [] }), "at least one field")
    refuse(cursor({ uniqueFields: ["nope"] }), '"nope", which is not a field of the entity')
    refuse(cursor({ uniqueFields: ["toString"] }), '"toString", which is not a field of the entity')
    refuse(cursor({ uniqueFields: [1] }), "which is not a field of the entity")
    refuse(cursor({ uniqueFields: ["id", "id"] }), "lists a field twice")
    refuse(cursor({ nullableFields: ["nope"] }), "nullableFields lists")
    refuse(cursor({ nullableFields: "rank" }), "nullableFields must be an array")
  })

  it("refuses a byte limit or lifetime that is not a positive safe integer", () => {
    for (const key of ["maxCursorBytes", "cursorTtlMs"]) {
      for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "1000", null]) refuse(cursor({ [key]: bad }), `${key} must be a whole number from 1 to `)
    }
  })

  it("needs a default ordering that is one of the unique fields, so a request without sorting can page", () => {
    refuse(cursor(), "needs listDefaults.sortColumn", base({ listDefaults: undefined }))
    refuse(cursor(), "needs listDefaults.sortColumn", base({ listDefaults: {} }))
    refuse(cursor(), "needs listDefaults.sortColumn", base({ listDefaults: { sortColumn: "name" } }))
    refuse(cursor({ nullableFields: ["id"] }), 'lists "id", the default ordering column')
  })

  it("keeps a public cursor to projected unique fields, because a cursor carries the sort values of its row", () => {
    refuse(cursor(), 'lists "id", which the public list projection does not expose', base({ publicListFields: ["name"] }))
    refuse(cursor({ uniqueFields: ["id", "createdAt"] }), 'lists "createdAt"', base({ publicListFields: ["id", "name"] }))
    expect(() => assertEntityPagination(base({ publicListFields: ["id"] }), cursor({ nullableFields: ["rank"] }))).not.toThrow()
  })
})

describe("pagination on a defined entity", () => {
  const define = (pagination: unknown, over: Record<string, unknown> = {}) => defineEntity({
    moduleKey: "tenant.people",
    entity: { name: "person", primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, validation: {}, routes: { create: false, update: false, delete: false }, cache: false, audit: false,
    sortableColumns: ["id", "name"], listDefaults: { sortColumn: "id" },
    ...(pagination === undefined ? {} : { pagination }), ...over,
  } as never)

  it("compiles the declared strategy and carries a frozen copy of the declaration", () => {
    expect(define(undefined).compiledPagination.strategy).toBe("offset")
    expect(define({ strategy: "offset" }).compiledPagination.strategy).toBe("offset")
    const declared = { strategy: "cursor", uniqueFields: ["id"], nullableFields: [] as string[] }
    const compiled = define(declared)
    expect(compiled.compiledPagination.strategy).toBe("cursor")
    expect(compiled.pagination).toEqual(declared)
    expect(compiled.pagination).not.toBe(declared)
    expect(Object.isFrozen(compiled.pagination)).toBe(true)
    declared.uniqueFields.push("name")
    expect(compiled.pagination).toEqual({ strategy: "cursor", uniqueFields: ["id"], nullableFields: [] })
  })

  it("has no offset limit in a cursor strategy", () => {
    expect(define({ strategy: "cursor", uniqueFields: ["id"] }, {}).compiledPagination).toStrictEqual({ strategy: "cursor" })
  })

  it("refuses an invalid declaration when the entity is defined", () => {
    expect(() => define({ strategy: "cursor", uniqueFields: ["name"] })).toThrow(/needs listDefaults.sortColumn/)
    expect(() => define({ strategy: "cursor", uniqueFields: ["id"] }, { routes: { list: false, create: false, update: false, delete: false } })).toThrow(/disables the list route/)
  })
})

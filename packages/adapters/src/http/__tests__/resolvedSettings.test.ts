import { describe, expect, it } from "vitest"
import { defineEntity } from "@xonava/core/entity"
import { CRUD } from "../crud"
import { crudOptionsFor } from "../crudHandlers/options"
import { predicateFromFilterGroup } from "../filterInterop"

const any = { parse: (value: unknown) => value, parseAsync: async (value: unknown) => value }
const define = (extra: object = {}) => defineEntity({
  moduleKey: "notes", entity: { name: "note", primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" } } },
  policy: { skipCapabilityCheck: true }, entityScope: { kind: "tenant" }, audit: false, cache: {}, validation: { createBody: any, updateBody: any }, routes: { create: false, update: false, delete: false }, listDefaults: { sortColumn: "id" }, sortableColumns: ["id"], ...extra,
} as never) as Parameters<typeof crudOptionsFor>[0]
const runtime = (extra: object = {}) => ({ adapterDeps: {}, ...extra }) as never
const options = (entity: object, extra: object = {}) => crudOptionsFor(define(entity), runtime(extra), undefined)

/** `describeSettings()` says what a setting is; these say that the handlers are given the same value. */
describe("the settings the handlers run with", () => {
  it("carry the cache settings of each route", () => {
    const defaults = { cache: { ttlMs: 7_000, maxEntryBytes: 9 } }
    expect(options({}, { defaults }).cache).toMatchObject({ enabled: true, list: { ttlMs: 7_000 }, detail: { ttlMs: 7_000 }, maxEntryBytes: 9 })
    expect(options({ cache: { ttlMs: 5, maxEntryBytes: 3, detail: { ttlMs: 6 } } }, { defaults }).cache).toMatchObject({ list: { ttlMs: 5 }, detail: { ttlMs: 6 }, maxEntryBytes: 3 })
    expect(options({ cache: { list: false } }, { defaults }).cache).toMatchObject({ list: false, detail: { ttlMs: 7_000 }, maxEntryBytes: 9 })
    expect(options({ cache: { detail: false } }, { defaults }).cache).toMatchObject({ list: { ttlMs: 7_000 }, detail: false, maxEntryBytes: 9 })
  })

  it("leave out what nobody set, so the cache service decides", () => {
    const { cache } = options({})
    expect(cache).toMatchObject({ list: {}, detail: {} })
    expect(cache.list).toStrictEqual({})
    expect("maxEntryBytes" in cache).toBe(false)
  })

  it("never turn a cache on that is off", () => {
    expect(options({ cache: false }, { defaults: { cache: { ttlMs: 7_000 } } }).cache).toStrictEqual({ enabled: false, tag: "note", keyPrefix: "note" })
  })

  it("carry only the query limits somebody set", () => {
    expect("queryLimits" in options({})).toBe(false)
    expect(options({}, { defaults: { queryLimits: { maxInValues: 150 } } }).queryLimits).toStrictEqual({ maxInValues: 150 })
  })

  it("give a cursor list the runtime's defaults, but not the offset options of the root's call", () => {
    const cursor = { pagination: { strategy: "cursor", uniqueFields: ["id"] } }
    const given = options(cursor, { cursorIntegrity: { sign: async () => "s", verify: async () => true }, defaults: { pagination: { pageSize: 4 }, cache: { ttlMs: 3 } }, pagination: { totalCap: 5 } })
    expect(given.pagination).toMatchObject({ strategy: "cursor", pageSize: 4, maxPageSize: 100 })
    expect(given.cache).toMatchObject({ list: { ttlMs: 3 } })
    expect("pagination" in options(cursor)).toBe(false)
  })
})

describe("the runtime's rate limits without a store", () => {
  const limit = (consistency: string) => runtime({ defaults: { rateLimit: { list: { max: 1, timeWindow: "1 minute", consistency } } } })
  it("are refused when they must be atomic", () => {
    expect(() => CRUD(define({ cache: false }), limit("atomic"))).toThrow(/defaults\.rateLimit\.list is atomic, but the runtime has no rate-limit store.*Fix:/)
    let message = ""
    try { CRUD(define({ cache: false }), limit("best-effort")) } catch (error) { message = (error as Error).message }
    expect(message).not.toMatch(/is atomic/)
  })
})

describe("the filter limits", () => {
  const condition = { field: "id", operator: "eq", value: "a" }
  const nested = (levels: number): object => levels === 0 ? { logic: "AND", conditions: [condition] } : { logic: "AND", conditions: [nested(levels - 1)] }
  const parse = (group: object, limits: object) => predicateFromFilterGroup(group as never, ["id"], undefined, 0, limits as never)
  it("allow exactly as much as they say", () => {
    const wide = (count: number) => ({ logic: "AND", conditions: Array.from({ length: count }, () => condition) })
    expect(() => parse(wide(3), { maxPredicateNodes: 3 })).not.toThrow()
    expect(() => parse(wide(4), { maxPredicateNodes: 3 })).toThrow("exceeds the maximum of 3")
    expect(() => parse(nested(2), { maxPredicateDepth: 2 })).not.toThrow()
    expect(() => parse(nested(3), { maxPredicateDepth: 2 })).toThrow("nesting depth exceeds")
  })
})

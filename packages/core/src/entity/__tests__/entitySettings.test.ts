import { describe, expect, it } from "vitest"
import type { ResolvedSetting, SettingRule } from "../../domain/settings"
import { CACHE_SETTING_RULES } from "../cacheSettingRules"
import { defineEntity } from "../defineEntity"
import { assertEntitySettingDefaults, describeSettings, includeBudgetOf, type EntitySettingDefaults, type EntitySettings } from "../entitySettings"
import { OFFSET_PAGINATION_RULES } from "../pagination"
import { QUERY_LIMIT_RULES } from "../queryLimitRules"
import { DEFAULT_INCLUDE_BUDGET, INCLUDE_LIMIT_RULES } from "../relations"

type Loose = Record<string, any>
const string = { type: "string" as const }
const any = { parse: (value: unknown) => value, parseAsync: async (value: unknown) => value }
const define = (extra: Loose = {}) => defineEntity({
  moduleKey: "notes", entity: { name: "note", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { version: { type: "number" }, id: string, tenantId: string, a: string, b: string, c: string, d: string } },
  policy: { skipCapabilityCheck: true }, entityScope: { kind: "tenant" }, audit: false, validation: { createBody: any, updateBody: any }, listDefaults: { sortColumn: "id" }, sortableColumns: ["id"], ...extra,
} as never) as Parameters<typeof describeSettings>[0]
const limit = (max: number, extra: Loose = {}) => ({ max, timeWindow: "1 minute" as const, consistency: "atomic" as const, ...extra })

/** The groups of one entity, driven by the rules the framework itself uses: a new setting is tested without a new test. */
const GROUPS: Record<string, { rules: Record<string, SettingRule>; read: (settings: EntitySettings) => Loose; declare: (values: Loose) => Loose }> = {
  cache: { rules: CACHE_SETTING_RULES as never, read: (settings) => (settings.cache as { list: Loose }).list, declare: (values) => ({ cache: values }) },
  pagination: { rules: OFFSET_PAGINATION_RULES as never, read: (settings) => settings.pagination, declare: (values) => ({ cache: {}, pagination: { strategy: "offset", ...values } }) },
  queryLimits: { rules: QUERY_LIMIT_RULES as never, read: (settings) => settings.queryLimits, declare: (values) => ({ cache: {}, queryLimits: values }) },
  includeLimits: { rules: INCLUDE_LIMIT_RULES as never, read: (settings) => settings.includeLimits, declare: (values) => ({ cache: {}, includeLimits: values }) },
}
const CASES = Object.entries(GROUPS).flatMap(([group, { rules }]) => Object.keys(rules).map((name) => [group, name] as const))
/** Two allowed values. They differ from each other, and the default never equals the first. */
const allowed = (rule: SettingRule): [unknown, unknown] => "oneOf" in rule ? [rule.oneOf[0], rule.oneOf[2]] : [rule.min, rule.max]
const outside = (rule: SettingRule): unknown[] => "oneOf" in rule ? ["other", 1, null] : [rule.min - 1, rule.max + 1, rule.min + 0.5, "1", null, Number.NaN]

describe.each(CASES)("%s.%s", (group, name) => {
  const { rules, read, declare } = GROUPS[group]!
  const rule = rules[name]!
  const settingOf = (declared: Loose, runtime?: Loose) => read(describeSettings(define(declare(declared)), runtime as never))[name] as ResolvedSetting<unknown>
  const [first, second] = allowed(rule)

  it("has its default when nobody sets it", () => {
    expect(settingOf({})).toStrictEqual({ value: rule.default, origin: "default" })
  })

  it("takes the runtime's value, and the entity's over that", () => {
    // A page size has to stay within the largest page.
    const room = name === "pageSize" && group === "pagination" ? {} : name === "maxPageSize" ? { pageSize: 1 } : {}
    expect(settingOf({}, { defaults: { [group]: { ...room, [name]: first } } })).toStrictEqual({ value: first, origin: "runtime" })
    expect(settingOf({ [name]: second }, { defaults: { [group]: { ...room, [name]: first } } })).toStrictEqual({ value: second, origin: "declaration" })
    expect(settingOf({ [name]: first }, { defaults: { [group]: { ...room, [name]: second } } })).toStrictEqual({ value: first, origin: "declaration" })
  })

  it("is refused outside its range, and under another name, in each place", () => {
    for (const value of outside(rule)) {
      expect(() => assertEntitySettingDefaults({ [group]: { [name]: value } }), String(value)).toThrow(new RegExp(`defaults\\.${group}\\.${name} must be .*Fix:`))
      expect(() => define(declare({ [name]: value })), String(value)).toThrow(new RegExp(`${name} must be .*Fix:`))
    }
    expect(() => assertEntitySettingDefaults({ [group]: { [`${name}x`]: first } })).toThrow(new RegExp(`defaults\\.${group} has the unknown setting "${name}x"`))
    expect(() => define(declare({ [`${name}x`]: first }))).toThrow(/unknown/)
  })
})

describe("the defaults of 0.14", () => {
  it("stay the defaults", () => {
    const settings = describeSettings(define())
    const values = (group: Loose) => Object.fromEntries(Object.entries(group).map(([name, setting]) => [name, (setting as Loose).value]))
    expect(values(settings.pagination)).toEqual({ total: "bounded", totalCap: 10_000, maxOffset: 10_000, pageSize: 10, maxPageSize: 100 })
    expect(values(settings.queryLimits)).toEqual({
      maxPredicateDepth: 5, maxPredicateNodes: 50, maxOrBranches: 20, maxInValues: 100, maxSortFields: 3, maxProjectionFields: 50, maxSearchBytes: 4096,
      maxSearchableColumns: 3, minSearchChars: 2, maxFilterJsonBytes: 65_536, maxSortJsonBytes: 65_536, maxCount: undefined,
    })
    expect(includeBudgetOf(settings)).toEqual(DEFAULT_INCLUDE_BUDGET)
    expect(settings).toMatchObject({ entity: "note", cache: false, rateLimit: { list: { value: undefined, origin: "default" }, delete: { value: undefined, origin: "default" } } })
  })
})

describe("the ranges", () => {
  // Written out, because the cases above take the range from the rules: a range that changed or went missing shows here.
  const DAYS_365 = 31_536_000_000
  it("are these", () => {
    const ranges = (rules: Record<string, SettingRule>) => Object.fromEntries(Object.entries(rules).map(([name, rule]) => [name, "oneOf" in rule ? rule.oneOf : [rule.min, rule.max]]))
    expect(ranges(CACHE_SETTING_RULES as never)).toEqual({ ttlMs: [1, DAYS_365], maxEntryBytes: [1, 1_073_741_824] })
    expect(ranges(OFFSET_PAGINATION_RULES as never)).toEqual({ total: ["exact", "bounded", "none"], totalCap: [1, 10_000_000], maxOffset: [0, 100_000_000], pageSize: [1, 100], maxPageSize: [1, 100] })
    expect(ranges(QUERY_LIMIT_RULES as never)).toEqual({
      maxPredicateDepth: [1, 64], maxPredicateNodes: [1, 10_000], maxOrBranches: [1, 10_000], maxInValues: [1, 10_000], maxSortFields: [1, 16], maxProjectionFields: [1, 1_000],
      maxSearchBytes: [1, 65_536], maxSearchableColumns: [1, 100], minSearchChars: [1, 100], maxFilterJsonBytes: [1, 65_536], maxSortJsonBytes: [1, 65_536], maxCount: [1, 1_000_000_000],
    })
  })
})

describe("describeSettings", () => {
  it("names the entity and the setting in a refusal", () => {
    const refusal = (declared: Loose, runtime?: Loose) => { try { describeSettings({ ...define({ cache: {} }), ...declared } as never, runtime as never) } catch (error) { return (error as Error).message } return "accepted" }
    expect(refusal({}, { pagination: { totalCap: 0 } })).toMatch(/^Entity "note" pagination \(call\)\.totalCap must be/)
    expect(refusal({ pagination: { strategy: "cursor", uniqueFields: ["id"], pageSize: 0 } })).toMatch(/^Entity "note" pagination \(declaration\)\.pageSize must be/)
    expect(refusal({ cache: { ttlMs: 0 } })).toMatch(/^Entity "note" cache\.list \(declaration\)\.ttlMs must be/)
    expect(refusal({ cache: { list: false, ttlMs: 0 } })).toMatch(/^Entity "note" cache\.detail \(declaration\)\.ttlMs must be/)
    expect(refusal({ queryLimits: { maxInValues: 0 } })).toMatch(/^Entity "note" queryLimits \(declaration\)\.maxInValues must be/)
    expect(refusal({ includeLimits: { maxDepth: 0 } })).toMatch(/^Entity "note" includeLimits \(declaration\)\.maxDepth must be/)
    expect(() => assertEntitySettingDefaults({ rateLimit: { list: limit(0) } })).toThrow(/^Runtime defaults .*list.*invalid max/)
  })

  it("resolves a cursor list without runtime defaults", () => {
    expect(describeSettings(define({ pagination: { strategy: "cursor", uniqueFields: ["id"] } })).pagination).toStrictEqual({ pageSize: { value: 10, origin: "default" }, maxPageSize: { value: 100, origin: "default" } })
  })

  it("lets one CRUD() call override the entity's pagination", () => {
    const entity = define({ pagination: { strategy: "offset", totalCap: 5, maxOffset: 7 } })
    expect(describeSettings(entity, { defaults: { pagination: { maxOffset: 1, pageSize: 3 } }, pagination: { totalCap: 6 } }).pagination).toMatchObject({
      totalCap: { value: 6, origin: "call" }, maxOffset: { value: 7, origin: "declaration" }, pageSize: { value: 3, origin: "runtime" }, total: { value: "bounded", origin: "default" },
    })
    expect(() => describeSettings(entity, { pagination: { totalCap: 0 } })).toThrow(/pagination \(call\)\.totalCap/)
  })

  it("gives a cursor list the page sizes only, and refuses the options of an offset list for it", () => {
    const entity = define({ pagination: { strategy: "cursor", uniqueFields: ["id"], pageSize: 4 } })
    expect(describeSettings(entity, { defaults: { pagination: { total: "none", pageSize: 3, maxPageSize: 30 } } }).pagination).toStrictEqual({ pageSize: { value: 4, origin: "declaration" }, maxPageSize: { value: 30, origin: "runtime" } })
    expect(() => describeSettings(entity, { pagination: { total: "none" } })).toThrow(/paginates by cursor.*Fix:/)
  })

  it("lowers a page size nobody chose to the largest page, and refuses a chosen one above it", () => {
    expect(describeSettings(define({ pagination: { strategy: "offset", maxPageSize: 5 } })).pagination).toMatchObject({ pageSize: { value: 5, origin: "declaration" }, maxPageSize: { value: 5, origin: "declaration" } })
    expect(describeSettings(define({ pagination: { strategy: "offset", maxPageSize: 10 } })).pagination.pageSize).toStrictEqual({ value: 10, origin: "default" })
    expect(() => describeSettings(define({ pagination: { strategy: "offset", pageSize: 20 } }), { defaults: { pagination: { maxPageSize: 5 } } })).toThrow('pagination.pageSize is 20 (declaration) but maxPageSize is 5 (runtime)')
  })

  it("resolves the cache of each route: route, entity, runtime", () => {
    const defaults: EntitySettingDefaults = { cache: { ttlMs: 1, maxEntryBytes: 9 } }
    expect(describeSettings(define({ cache: { ttlMs: 2, list: { ttlMs: 3 } } }), { defaults }).cache).toMatchObject({
      list: { ttlMs: { value: 3, origin: "declaration" }, maxEntryBytes: { value: 9, origin: "runtime" } }, detail: { ttlMs: { value: 2, origin: "declaration" } },
    })
    expect(describeSettings(define({ cache: { detail: {} } }), { defaults }).cache).toMatchObject({ list: { ttlMs: { value: 1, origin: "runtime" } }, detail: { ttlMs: { value: 1, origin: "runtime" } } })
  })

  it("never turns a cache on that is off", () => {
    const defaults: EntitySettingDefaults = { cache: { ttlMs: 1 } }
    expect(describeSettings(define(), { defaults }).cache).toBe(false)
    expect(describeSettings(define({ cache: { list: false } }), { defaults }).cache).toMatchObject({ list: false, detail: { ttlMs: { value: 1 } } })
  })

  it("gives a route without a rate limit the runtime's, and leaves out disabled routes", () => {
    const entity = define({ rateLimit: { list: limit(5) }, routes: { delete: false } })
    const { rateLimit } = describeSettings(entity, { defaults: { rateLimit: { list: limit(1), create: limit(2), delete: limit(3) } } })
    expect(rateLimit).toEqual({ list: { value: limit(5), origin: "declaration" }, detail: { value: undefined, origin: "default" }, create: { value: limit(2), origin: "runtime" }, update: { value: undefined, origin: "default" } })
  })

  it("shows the flag and the quota of each enabled route", () => {
    const flag = { key: "new-notes" }, quota = { name: "writes", amount: 2 }
    const settings = describeSettings(define({ flag, quota: { create: quota }, routes: { delete: false } }))
    const none = { value: undefined, origin: "default" }, on = { value: flag, origin: "declaration" }
    expect(settings.flag).toEqual({ list: on, detail: on, create: on, update: on })
    expect(settings.quota).toEqual({ list: none, detail: none, create: { value: quota, origin: "declaration" }, update: none })
    for (const part of [settings.flag, settings.quota, settings.flag.list, settings.quota.create]) expect(Object.isFrozen(part)).toBe(true)
    expect(() => assertEntitySettingDefaults({ quota })).toThrow(/unknown setting "quota"/)
  })

  it("judges the searchable columns by the resolved limit", () => {
    const wide = define({ searchableColumns: ["a", "b", "c", "d"] })
    expect(() => describeSettings(wide)).toThrow(/declares 4 searchableColumns, more than the 3 .*Fix:/)
    expect(() => describeSettings(wide, { defaults: { queryLimits: { maxSearchableColumns: 4 } } })).not.toThrow()
    expect(() => describeSettings(define({ searchableColumns: ["a", "b"] }), { defaults: { queryLimits: { maxSearchableColumns: 1 } } })).toThrow(/more than the 1 /)
    expect(() => describeSettings(define({ searchableColumns: ["a", "b", "c", "d"], searchStrategy: { kind: "fullText", portKey: "s" } }))).not.toThrow()
  })

  it("is frozen", () => {
    const settings = describeSettings(define({ cache: {} }))
    for (const part of [settings, settings.cache, settings.rateLimit, settings.rateLimit.list]) expect(Object.isFrozen(part)).toBe(true)
  })
})

describe("assertEntitySettingDefaults", () => {
  it.each([
    [null, /must be an object.*cache, rateLimit, pagination/], [[], /must be an object/], ["x", /must be an object/],
    [{ caches: {} }, /unknown setting "caches".*Fix: remove it, or use one of cache, rateLimit, pagination, queryLimits, includeLimits/],
    [{ cache: 5 }, /defaults\.cache must be an object/],
    [{ rateLimit: 5 }, /defaults\.rateLimit must be an object with one limit per route.*list, detail/],
    [{ rateLimit: { lists: limit(1) } }, /unknown route "lists".*Fix: use list, detail, create, update, delete/],
    [{ rateLimit: { list: limit(0) } }, /invalid max/],
    [{ rateLimit: { list: limit(1, { windowMs: 5 }) } }, /Runtime defaults rate limit for list has the unknown setting "windowMs".*max, timeWindow/],
  ])("refuses %j", (defaults, message) => {
    expect(() => assertEntitySettingDefaults(defaults)).toThrow(message)
    expect(() => describeSettings(define(), { defaults: defaults as never })).toThrow(message)
  })

  it("accepts nothing, an empty object and unset routes", () => {
    for (const defaults of [undefined, {}, { rateLimit: { list: undefined } }, { rateLimit: { list: limit(1, { failureMode: "fail-open", algorithm: "token-bucket", cost: 1 }) } }]) expect(() => assertEntitySettingDefaults(defaults)).not.toThrow()
  })

  it("refuses the same misspelling on an entity", () => {
    expect(() => define({ rateLimit: { list: limit(1, { windowMs: 5 }) } })).toThrow(/Entity "note" rate limit for list has the unknown setting "windowMs"/)
  })
})

import { describe, expect, it } from "vitest"
import { PgDialect, integer, pgTable, text } from "drizzle-orm/pg-core"
import { Predicate, defineAbacModule, evaluatePredicateTruth, type AbacPolicy } from "@xonava/core/domain"
import type { EntityDescriptor } from "@xonava/core/persistence"
import { generatePgRowSecurity } from "../../drizzle-pg/rowSecurity/generate"
import { resolveRegistration } from "../entityRegistration"
import { MAX_MEMBERSHIP_ROWS, resolveMemberships, withMemberships } from "../membership"
import { DrizzlePredicateCompiler, type PredicateDialect } from "../predicateCompiler"

const rows = pgTable("rows", { id: text("id").primaryKey(), tenantId: text("tenant_id") })
const links = pgTable("links", { rowId: text("row_id"), tenantId: text("tenant_id"), who: text("who"), gone: text("gone"), state: text("state"), n: integer("n") })
const outer = { table: rows, columnMap: { id: rows.id, tenantId: rows.tenantId } }
const mapping = { table: links, columnMap: { rowId: links.rowId, tenantId: links.tenantId, who: links.who, gone: links.gone, state: links.state, n: links.n } }
const string = { type: "string" as const }
const link: EntityDescriptor<any> = { name: "link", tenantField: "tenantId", deletedAtField: "gone", activeRowFilter: Predicate.eq("state", "on"), fields: { rowId: string, tenantId: string, who: string, gone: string, state: string, n: { type: "number" } } }
const entity = (over: object = {}, memberField = "who"): EntityDescriptor<any> => ({ name: "row", tenantField: "tenantId", fields: { id: string, tenantId: string }, memberships: { people: { link, rowField: "rowId", memberField } }, ...over })
const resolve = (of = entity(), lookup: () => typeof mapping | undefined = () => mapping) => resolveMemberships(of, outer, lookup)!
const render = (dialect: PredicateDialect, of = entity()) => new PgDialect().sqlToQuery(new DrizzlePredicateCompiler(outer.columnMap, { dialect, memberships: resolve(of) }).compileWhere(Predicate.memberIncludes("people", "a")))

describe("membership SQL", () => {
  it("correlates the row, the tenant and the live link rows", () => {
    const { sql, params } = render("postgres")
    expect(sql).toContain("exists (select 1 from \"links\" where (\"links\".\"row_id\" = \"rows\".\"id\" and \"links\".\"tenant_id\" = \"rows\".\"tenant_id\" and \"links\".\"gone\" is null and ")
    expect(sql).toContain("\"links\".\"state\"")
    expect(sql).toContain("\"links\".\"who\"")
    expect(params).toEqual(["on", "a"])
  })
  it("compares keys byte for byte on MySQL and SQLite", () => {
    expect(render("mysql").sql).toContain("cast(\"links\".\"row_id\" as binary) = cast(\"rows\".\"id\" as binary)")
    expect(render("sqlite").sql).toContain("\"links\".\"row_id\" = \"rows\".\"id\" collate binary")
    expect(render("postgres").sql).not.toContain("binary")
  })
  it("has no tenant condition for an entity without one", () => {
    expect(render("postgres", entity({ tenantField: undefined })).sql).not.toContain("tenant_id")
  })
  it("is refused without a resolved link table", () => {
    const compile = (memberships?: ReturnType<typeof resolve>) => new DrizzlePredicateCompiler(outer.columnMap, { memberships }).compile(Predicate.memberIncludes("people", "a"))
    expect(() => compile()).toThrow("no link table")
    expect(() => compile({})).toThrow("no link table")
  })
  it.each([
    ["an unregistered link", () => resolve(entity(), () => undefined), "not registered"],
    ["the entity's own table", () => resolve(entity(), () => ({ ...mapping, table: rows as never })), "own table"],
    ["an unmapped field", () => resolve(entity(), () => ({ ...mapping, columnMap: {} as never })), "has no column"],
    ["an unscoped link", () => resolve(entity({ memberships: { people: { link: { ...link, tenantField: undefined }, rowField: "rowId", memberField: "who" } } })), "no tenantField"],
    ["a numeric member column", () => new DrizzlePredicateCompiler(outer.columnMap, { dialect: "postgres", memberships: resolve(entity({}, "n")) }).compile(Predicate.memberIncludes("people", "1")), "character or uuid"],
  ])("refuses %s", (_label, run, message) => {
    expect(run).toThrow(message as string)
    expect(run).toThrow(/Fix: [a-z]|Fix: change the declaration: [a-z]|Fix: store/i)
    expect(run).not.toThrow(/: \.$/)
  })
  it("resolves nothing for an entity without memberships", () => {
    expect(resolveMemberships({ name: "x", fields: {} }, outer, () => mapping)).toBeUndefined()
  })
  it("refuses a registration with a bad declaration or a cache", () => {
    expect(() => resolveRegistration(entity({ memberships: { id: { link, rowField: "rowId", memberField: "who" } } }))).toThrow("name of a field")
    expect(() => resolveRegistration({ entity: entity(), moduleKey: "m", cache: { keyPrefix: "p" } })).toThrow("read cache")
    expect(resolveRegistration({ entity: entity(), moduleKey: "m", cache: false }).descriptor.name).toBe("row")
  })
})

function fakeDb(found: { row: string; member: string | null }[]) {
  const limits: number[] = []
  return { limits, db: { select: () => ({ from: () => ({ where: () => ({ limit: async (n: number) => { limits.push(n); return found.slice(0, n) } }) }) }) } }
}
const condition = Predicate.memberIncludes("people", "a")

describe("members of returned rows", () => {
  const wrap = (repository: Record<string, unknown>, db: unknown, memberships = resolve()) => withMemberships(repository, { entity: entity(), db, table: rows, columnMap: outer.columnMap, dialect: "postgres", memberships }) as any
  it("attaches them to every returned row, hidden, and leaves a row without links empty", async () => {
    const { db } = fakeDb([{ row: "1", member: "a" }, { row: "1", member: null }])
    const repository = wrap({ findById: async (id: string) => (id === "none" ? null : { id }), findMany: async () => ({ rows: [{ id: "1" }, { id: "2" }] }) }, db)
    const one = await repository.findById("1")
    expect(evaluatePredicateTruth(one, condition)).toBe(true)
    expect(Object.keys(one)).toEqual(["id"])
    expect(await repository.findById("none")).toBeNull()
    const page = await repository.findMany()
    expect(page.rows.map((row: object) => evaluatePredicateTruth(row as never, condition))).toEqual([true, false])
  })
  it("reads the key even when the projection omits it, and drops a membership name from the projection", async () => {
    let asked: unknown
    const { db } = fakeDb([{ row: "1", member: "a" }])
    const repository = wrap({ findMany: async (options: { projection: { fields: string[] } }) => { asked = options.projection.fields; return { rows: [{ id: "1", tenantId: "t" }] } } }, db)
    const page = await repository.findMany({ projection: { fields: ["tenantId", "people"] } })
    expect(asked).toEqual(["tenantId", "id"])
    expect(Object.keys(page.rows[0])).toEqual(["tenantId"])
    expect(evaluatePredicateTruth(page.rows[0], condition)).toBe(true)
  })
  it("leaves the field unknown past the row bound", async () => {
    const { db, limits } = fakeDb(Array.from({ length: MAX_MEMBERSHIP_ROWS + 1 }, () => ({ row: "1", member: "a" })))
    const row = await wrap({ findById: async () => ({ id: "1" }) }, db).findById("1")
    expect(limits).toEqual([MAX_MEMBERSHIP_ROWS + 1])
    expect(evaluatePredicateTruth(row, condition)).toBeNull()
  })
  it("asks in bounded chunks of the rows that have a key, and not at all for none", async () => {
    const asked: unknown[][] = []
    const db = { select: (fields: object) => { expect(Object.keys(fields)).toEqual(["row", "member"]); return { from: () => ({ where: (where: never) => ({ limit: async () => { asked.push(new PgDialect().sqlToQuery(where).params); return [] } }) }) } } }
    const many = [...Array.from({ length: 50 }, (_, i) => ({ id: String(i) })), {}, null]
    await wrap({ findMany: async () => ({ rows: many }) }, db).findMany()
    expect(asked).toHaveLength(2)
    expect(asked[0]).toContain("0")
    expect(asked[0]).toContain("24")
    expect(asked[0]).not.toContain("25")
    expect(asked[1]).toContain("49")
    asked.length = 0
    await wrap({ findById: async () => ({}) }, db).findById("1")
    expect(asked).toEqual([])
  })
  it("leaves a repository without memberships untouched", () => {
    const repository = {}
    expect(withMemberships(repository, { entity: entity(), db: {}, table: rows, columnMap: outer.columnMap, dialect: "postgres", memberships: undefined })).toBe(repository)
  })
})

describe("row-level security", () => {
  it("refuses a policy that asks a membership, never emitting a weaker rule", () => {
    const catalog = defineAbacModule({ moduleKey: "m", actions: ["read"], capabilities: [], fields: { people: { key: "people", type: "membership", operators: ["includes"] } } })
    const policy: AbacPolicy = { source: { policyId: "assigned", scopeType: "tenant_default" }, moduleKey: "m", effect: "allow", priority: 1, payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [{ field: "people", operator: "includes", userAttr: "user.id" }] } } } }
    const generate = () => generatePgRowSecurity({ appRole: "app", tables: [{ entity: entity(), table: rows, columnMap: outer.columnMap, catalog, actions: { select: "read" } }] }, [policy])
    expect(generate).toThrow("row-level security cannot express")
    expect(generate).toThrow(/assigned.*Fix: keep this policy out/)
  })
})

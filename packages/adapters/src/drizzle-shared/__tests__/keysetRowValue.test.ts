import { PgDialect, doublePrecision, integer, pgTable, text } from "drizzle-orm/pg-core"
import { describe, expect, it } from "vitest"
import { DrizzlePredicateCompiler, compileCursorWhere } from "../predicateCompiler"
import { Predicate } from "@xonava/core/domain"

const table = pgTable("t", { id: text("id").primaryKey(), grp: integer("grp").notNull(), score: doublePrecision("score"), name: text("name").notNull() })
const dialect = new PgDialect()
const render = (compiler: DrizzlePredicateCompiler, sort: Parameters<DrizzlePredicateCompiler["compileKeyset"]>[0], boundary: Parameters<DrizzlePredicateCompiler["compileKeyset"]>[1], filter?: Parameters<DrizzlePredicateCompiler["compileWhere"]>[0]) => dialect.sqlToQuery(compileCursorWhere(compiler, filter, sort, boundary))
const asc = (field: string) => ({ field, direction: "asc" as const })
const desc = (field: string) => ({ field, direction: "desc" as const })
const compiler = (dialectName: "postgres" | "sqlite" | "mysql" | "generic") => new DrizzlePredicateCompiler({ id: table.id, grp: table.grp, score: table.score, name: table.name }, { dialect: dialectName })

describe("row-value keyset comparison", () => {
  it("emits one row comparison, collated like the sort key, with the operator of the direction", () => {
    const query = render(compiler("postgres"), [asc("grp"), asc("name"), asc("id")], { direction: "after", values: [3, "b", "x"] })
    expect(query.sql).toBe(`("t"."grp", ("t"."name" COLLATE "C"), ("t"."id" COLLATE "C")) > ($1, $2, $3)`)
    expect(query.params).toEqual([3, "b", "x"])
    expect(render(compiler("postgres"), [desc("grp"), desc("id")], { direction: "after", values: [3, "x"] }).sql).toContain(") < (")
    expect(render(compiler("postgres"), [desc("grp"), desc("id")], { direction: "before", values: [3, "x"] }).sql).toContain(") > (")
    expect(render(compiler("postgres"), [asc("grp"), asc("id")], { direction: "before", values: [3, "x"] }).sql).toContain(") < (")
  })
  it("joins the caller's filter with AND", () => {
    const query = render(compiler("postgres"), [asc("grp"), asc("id")], { direction: "after", values: [3, "x"] }, Predicate.eq("name", "n"))
    expect(query.sql).toMatch(/^\(\(.*\)\) and \(\(.*\) > \(\$\d, \$\d\)\)$/s)
    expect(query.params).toEqual(["n", 3, "x"])
  })
  const portable = (c: DrizzlePredicateCompiler, sort: Parameters<DrizzlePredicateCompiler["compileKeyset"]>[0], values: Array<string | number | null>) => c.compileKeyset(sort, { direction: "after", values })
  it("declines where the OR-of-AND form must decide", () => {
    const pg = compiler("postgres")
    expect(portable(pg, [asc("grp"), desc("id")], [3, "x"])).toBeUndefined() // mixed directions
    expect(portable(pg, [{ ...asc("grp"), nulls: "last" }, asc("id")], [3, "x"])).toBeUndefined() // explicit null placement
    expect(portable(pg, [asc("grp"), asc("id")], [null, "x"])).toBeUndefined() // null cursor value
    expect(portable(pg, [asc("id")], ["x"])).toBeUndefined() // one column
    expect(portable(pg, [asc("grp"), asc("id")], [3])).toBeUndefined() // short tuple
    expect(portable(pg, [asc("nope"), asc("id")], [3, "x"])).toBeUndefined() // unknown field
    expect(portable(pg, [asc("score"), asc("id")], [3, "x"])).toBeUndefined() // NaN-capable column
    expect(portable(pg, [asc("grp"), asc("id")], ["3", "x"])).toBeUndefined() // incomparable literal
    expect(portable(pg, [asc("grp"), asc("id")], [3.5, "x"])).toBeUndefined() // fraction on an integer column
    expect(portable(pg, [asc("grp"), asc("id")], [2 ** 31 - 1, "x"])).toBeUndefined() // at the integer bound
    expect(portable(pg, [asc("grp"), asc("id")], [-(2 ** 31), "x"])).toBeUndefined()
    expect(portable(compiler("mysql"), [asc("grp"), asc("id")], [3, "x"])).toBeUndefined() // MySQL plans it as a scan
    expect(portable(compiler("generic"), [asc("grp"), asc("id")], [3, "x"])).toBeUndefined()
    expect(portable(compiler("sqlite"), [asc("grp"), asc("id")], [3, "x"])).toBeDefined()
  })
  it("leaves a compiler that overrides compile in control, and falls back to the portable predicate", () => {
    class Custom extends DrizzlePredicateCompiler { override compile(filter: Parameters<DrizzlePredicateCompiler["compile"]>[0]) { return super.compile(filter) } }
    const custom = new Custom({ id: table.id, grp: table.grp }, { dialect: "postgres" })
    expect(custom.compileKeyset([asc("grp"), asc("id")], { direction: "after", values: [3, "x"] })).toBeUndefined()
    const query = render(custom, [asc("grp"), asc("id")], { direction: "after", values: [3, "x"] })
    expect(query.sql).not.toMatch(/\) > \(/)
    expect(query.sql).toContain(" or ")
  })
})

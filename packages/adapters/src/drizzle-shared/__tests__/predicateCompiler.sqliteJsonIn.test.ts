import { describe, expect, it } from "vitest"

import { PgDialect } from "drizzle-orm/pg-core/dialect"
import { pgTable, text as pgText } from "drizzle-orm/pg-core"
import { blob, integer, real, SQLiteSyncDialect, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Predicate, type PredicatePrimitive } from "@xonava/core/domain"
import { compileDrizzlePredicate } from "../predicateCompiler"

const rows = sqliteTable("rows", {
  name: text("name"), n: real("n"), flag: integer("flag", { mode: "boolean" }), at: integer("at", { mode: "timestamp_ms" }), raw: blob("raw"),
})
const map = { name: rows.name, n: rows.n, flag: rows.flag, at: rows.at, raw: rows.raw }
const compile = (field: string, values: readonly PredicatePrimitive[]) => new SQLiteSyncDialect().sqlToQuery(compileDrizzlePredicate(Predicate.in(field, values as never), map, { dialect: "sqlite" }))
const many = <T>(make: (index: number) => T, size = 11) => Array.from({ length: size }, (_, index) => make(index))

describe("SQLite in lists bind one JSON parameter above ten members", () => {
  it("keeps ten members bound one by one and sends eleven as one parameter", () => {
    expect(compile("name", many((i) => `v${i}`, 10)).params).toHaveLength(10)
    const query = compile("name", many((i) => `v${i}`))
    expect(query.sql).toContain('"rows"."name" in (select value from json_each(?))')
    expect(query.params).toEqual([JSON.stringify(many((i) => `v${i}`))])
  })

  it("encodes each member as the bound form sends it", () => {
    expect(compile("at", many((i) => new Date(1000 + i))).params).toEqual([JSON.stringify(many((i) => 1000 + i))])
    expect(compile("flag", many((i) => i % 2 === 0)).params).toEqual([JSON.stringify(many((i) => (i % 2 === 0 ? 1 : 0)))])
    expect(compile("name", many((i) => `😀${i}`)).params).toHaveLength(1)
  })

  it.each([
    ["a NUL", "name", "a\u0000b"],
    ["a lone surrogate", "name", "a\uD800"],
    ["a fraction", "n", 1.5],
    ["an unsafe number", "n", 2 ** 60],
    ["negative zero", "n", -0],
  ])("keeps the bound form for %s", (_label, field, odd) => {
    const filler = many((i) => (field === "n" ? i + 1 : `v${i}`), 10) as PredicatePrimitive[]
    const query = compile(field, [...filler, odd as PredicatePrimitive])
    expect(query.sql).not.toContain("json_each")
    expect(query.params).toHaveLength(11)
  })

  it("leaves PostgreSQL bound", () => {
    const table = pgTable("rows", { name: pgText("name") })
    const query = new PgDialect().sqlToQuery(compileDrizzlePredicate(Predicate.in("name", many((i) => `v${i}`)), { name: table.name }, { dialect: "postgres" }))
    expect(query.params).toHaveLength(11)
    expect(query.sql).not.toContain("json_each")
  })
})

describe("SQLite json_each member encoding", () => {
  it("keeps a list holding bytes or a raw SQL operand bound, and encodes plain members of an SQL left side", () => {
    expect(compile("raw", many((i) => i)).params).toHaveLength(1)
    expect(compile("raw", many(() => Buffer.from("a")) as never).sql).not.toContain("json_each")
  })
})

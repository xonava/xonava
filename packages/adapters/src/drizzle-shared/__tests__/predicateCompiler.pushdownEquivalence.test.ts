import { describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { PgDialect } from "drizzle-orm/pg-core/dialect"
import { MySqlDialect } from "drizzle-orm/mysql-core/dialect"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core/dialect"
import { bigint as pgBigint, boolean as pgBoolean, doublePrecision, integer as pgInteger, numeric, pgTable, real, smallint, text as pgText } from "drizzle-orm/pg-core"
import { bigint as myBigint, decimal as myDecimal, int, mysqlTable, double as myDouble } from "drizzle-orm/mysql-core"
import { integer, numeric as numericLite, real as liteReal, sqliteTable, text as liteText } from "drizzle-orm/sqlite-core"
import { ConfigurationError, Predicate, evaluatePredicate, type PredicateNode } from "@xonava/core/domain"
import { compileDrizzlePredicate as compilePg } from "../../drizzle-pg/postgresPredicate"
import { compileDrizzlePredicate as compileMySql } from "../../drizzle-mysql/mysqlPredicate"
import { compileDrizzlePredicate as compileSqlite } from "../../drizzle-d1/sqlitePredicate"

/**
 * The compiler decisions behind the `predicate.pushdownEquivalence` guarantee (the real-database proof is
 * packages/testing/conformance/guarantees): NaN, integer columns, bigint columns, text containing U+0000.
 */
const pg = new PgDialect()
const my = new MySqlDialect()
const lite = new SQLiteSyncDialect()

const pgRows = pgTable("r", {
  d: doublePrecision("d"), f: real("f"), n: numeric("n", { precision: 15, scale: 4 }), w: numeric("w", { precision: 24, scale: 4 }), u: numeric("u"), i: pgInteger("i"), s: smallint("s"), b: pgBigint("b", { mode: "bigint" }), bn: pgBigint("bn", { mode: "number" }),
  t: pgText("t"), flag: pgBoolean("flag"),
})
const pgMap = { w: pgRows.w, u: pgRows.u, d: pgRows.d, f: pgRows.f, n: pgRows.n, i: pgRows.i, s: pgRows.s, b: pgRows.b, bn: pgRows.bn, t: pgRows.t, flag: pgRows.flag }
const pgSql = (node: PredicateNode) => pg.sqlToQuery(compilePg(node, pgMap))

describe("PostgreSQL: NaN is UNKNOWN in float and numeric columns", () => {
  it("guards the comparisons the engine answers TRUE for NaN with a conjunct, leaving the comparison itself index-usable", () => {
    for (const column of ["d", "f", "n"]) {
      expect(pgSql(Predicate.gt(column, 1))).toMatchObject({ sql: `COALESCE(("r"."${column}" > $1 AND ("r"."${column}" <> 'NaN' OR NULL)), FALSE)`, params: [1] })
      expect(pgSql(Predicate.gte(column, 1)).sql).toBe(`COALESCE(("r"."${column}" >= $1 AND ("r"."${column}" <> 'NaN' OR NULL)), FALSE)`)
      expect(pgSql(Predicate.neq(column, 1)).sql).toBe(`COALESCE(("r"."${column}" <> $1 AND ("r"."${column}" <> 'NaN' OR NULL)), FALSE)`)
    }
  })

  it("makes a NaN row UNKNOWN through a disjunct where the engine answers FALSE (so NOT cannot turn it into TRUE)", () => {
    for (const column of ["d", "f", "n"]) {
      expect(pgSql(Predicate.lt(column, 1)).sql).toBe(`COALESCE(("r"."${column}" < $1 OR ("r"."${column}" = 'NaN' AND NULL)), FALSE)`)
      expect(pgSql(Predicate.lte(column, 1)).sql).toBe(`COALESCE(("r"."${column}" <= $1 OR ("r"."${column}" = 'NaN' AND NULL)), FALSE)`)
      expect(pgSql(Predicate.eq(column, 1)).sql).toBe(`COALESCE(("r"."${column}" = $1 OR ("r"."${column}" = 'NaN' AND NULL)), FALSE)`)
      expect(pgSql(Predicate.in(column, [1, 2])).sql).toBe(`COALESCE(("r"."${column}" in ($1, $2) OR ("r"."${column}" = 'NaN' AND NULL)), FALSE)`)
    }
    expect(pgSql(Predicate.between("d", { from: 1, to: 2 })).sql).toBe(`COALESCE((("r"."d" >= $1 AND ("r"."d" <> 'NaN' OR NULL)) and ("r"."d" <= $2 OR ("r"."d" = 'NaN' AND NULL))), FALSE)`)
  })

  it("adds no guard where NaN cannot occur: integers, text, booleans and the other dialects", () => {
    for (const node of [Predicate.gt("i", 1), Predicate.gt("t", "a"), Predicate.eq("flag", true), Predicate.neq("b", 1)]) expect(pgSql(node).sql).not.toContain("NaN")
    const my2 = mysqlTable("r", { d: myDouble("d") })
    expect(my.sqlToQuery(compileMySql(Predicate.gt("d", 1), { d: my2.d })).sql).not.toContain("NaN")
    const lite2 = sqliteTable("r", { d: liteReal("d") })
    expect(lite.sqlToQuery(compileSqlite(Predicate.gt("d", 1), { d: lite2.d })).sql).not.toContain("NaN")
  })
})

describe("PostgreSQL: integer columns are compared with integer bounds", () => {
  it("rewrites a fractional bound to the integer bound with the same answer (the server rejects `i > 1.5` as invalid input)", () => {
    expect(pgSql(Predicate.gt("i", 1.5))).toMatchObject({ sql: 'COALESCE("r"."i" > $1, FALSE)', params: [1] })
    expect(pgSql(Predicate.gt("i", -1.5)).params).toEqual([-2])
    expect(pgSql(Predicate.gte("i", 1.5))).toMatchObject({ sql: 'COALESCE("r"."i" >= $1, FALSE)', params: [2] })
    expect(pgSql(Predicate.gte("i", -1.5)).params).toEqual([-1])
    expect(pgSql(Predicate.lt("i", 1.5))).toMatchObject({ sql: 'COALESCE("r"."i" < $1, FALSE)', params: [2] })
    expect(pgSql(Predicate.lt("i", -1.5)).params).toEqual([-1])
    expect(pgSql(Predicate.lte("i", 1.5))).toMatchObject({ sql: 'COALESCE("r"."i" <= $1, FALSE)', params: [1] })
    expect(pgSql(Predicate.lte("i", -1.5)).params).toEqual([-2])
    expect(pgSql(Predicate.between("i", { from: 0.5, to: 2.5 })).params).toEqual([1, 2])
  })

  it("keeps an integer bound as it is", () => {
    for (const [make, op] of [[Predicate.gt, ">"], [Predicate.gte, ">="], [Predicate.lt, "<"], [Predicate.lte, "<="]] as const) expect(pgSql(make("i", 3))).toMatchObject({ sql: `COALESCE("r"."i" ${op} $1, FALSE)`, params: [3] })
  })

  it("compares nothing equal to a fraction, and everything unequal to it", () => {
    expect(pgSql(Predicate.eq("i", 1.5)).sql).toBe('COALESCE(("r"."i" is null and null), FALSE)')
    expect(pgSql(Predicate.neq("i", 1.5)).sql).toBe('COALESCE(("r"."i" is not null or null), FALSE)')
    expect(pgSql(Predicate.in("i", [1.5, 2.5])).sql).toBe('COALESCE(("r"."i" is null and null), FALSE)')
    expect(pgSql(Predicate.in("i", [1.5, 2])).params).toEqual([2])
    expect(pgSql(Predicate.eq("i", 2))).toMatchObject({ sql: 'COALESCE("r"."i" = $1, FALSE)', params: [2] })
  })

  it("decides a bound beyond the type's range itself: every row or none, never a server error", () => {
    const none = 'COALESCE(("r"."i" is null and null), FALSE)'
    const all = 'COALESCE(("r"."i" is not null or null), FALSE)'
    expect(pgSql(Predicate.gt("i", 2147483647)).sql).toBe(none)
    expect(pgSql(Predicate.gt("i", 2147483646))).toMatchObject({ sql: 'COALESCE("r"."i" > $1, FALSE)' })
    expect(pgSql(Predicate.gt("i", 2147483648)).sql).toBe(none)
    expect(pgSql(Predicate.gt("i", -2147483649)).sql).toBe(all)
    expect(pgSql(Predicate.gt("i", -2147483648))).toMatchObject({ sql: 'COALESCE("r"."i" > $1, FALSE)', params: [-2147483648] })
    expect(pgSql(Predicate.gte("i", 2147483648)).sql).toBe(none)
    expect(pgSql(Predicate.gte("i", 2147483647))).toMatchObject({ sql: 'COALESCE("r"."i" >= $1, FALSE)' })
    expect(pgSql(Predicate.gte("i", -2147483648)).sql).toBe(all)
    expect(pgSql(Predicate.gte("i", -2147483647))).toMatchObject({ sql: 'COALESCE("r"."i" >= $1, FALSE)' })
    expect(pgSql(Predicate.lt("i", 2147483648)).sql).toBe(all)
    expect(pgSql(Predicate.lt("i", 2147483647))).toMatchObject({ sql: 'COALESCE("r"."i" < $1, FALSE)' })
    expect(pgSql(Predicate.lt("i", -2147483648)).sql).toBe(none)
    expect(pgSql(Predicate.lt("i", -2147483647))).toMatchObject({ sql: 'COALESCE("r"."i" < $1, FALSE)' })
    expect(pgSql(Predicate.lte("i", 2147483647)).sql).toBe(all)
    expect(pgSql(Predicate.lte("i", 2147483646))).toMatchObject({ sql: 'COALESCE("r"."i" <= $1, FALSE)' })
    expect(pgSql(Predicate.lte("i", -2147483649)).sql).toBe(none)
    expect(pgSql(Predicate.lte("i", -2147483648))).toMatchObject({ sql: 'COALESCE("r"."i" <= $1, FALSE)' })
    expect(pgSql(Predicate.eq("i", 4294967296)).sql).toBe(none)
    expect(pgSql(Predicate.eq("i", 2147483647)).params).toEqual([2147483647])
    expect(pgSql(Predicate.eq("i", 2147483648)).sql).toBe(none)
    expect(pgSql(Predicate.eq("i", -2147483648)).params).toEqual([-2147483648])
    expect(pgSql(Predicate.eq("i", -2147483649)).sql).toBe(none)
    expect(pgSql(Predicate.neq("i", 4294967296)).sql).toBe(all)
  })

  it("knows the range of each integer type", () => {
    expect(pgSql(Predicate.gt("s", 32766))).toMatchObject({ sql: 'COALESCE("r"."s" > $1, FALSE)' })
    expect(pgSql(Predicate.gt("s", 32767)).sql).toBe('COALESCE(("r"."s" is null and null), FALSE)')
    expect(pgSql(Predicate.lt("s", -32768)).sql).toBe('COALESCE(("r"."s" is null and null), FALSE)')
    expect(pgSql(Predicate.lt("s", -32767))).toMatchObject({ sql: 'COALESCE("r"."s" < $1, FALSE)' })
    expect(pgSql(Predicate.eq("s", 32768)).sql).toBe('COALESCE(("r"."s" is null and null), FALSE)')
    expect(pgSql(Predicate.gt("bn", 9007199254740990))).toMatchObject({ sql: 'COALESCE("r"."bn" > $1, FALSE)' })
    expect(pgSql(Predicate.gt("b", 1.5)).params).toEqual([1])
    expect(pgSql(Predicate.eq("bn", 1.5)).sql).toBe('COALESCE(("r"."bn" is null and null), FALSE)')
  })

  it("compiles the same bound the same way for fractional doubles and exact numeric columns, and leaves them alone", () => {
    expect(pgSql(Predicate.gt("d", 1.5)).params).toEqual([1.5])
    expect(pgSql(Predicate.gt("n", 1.5)).params).toEqual([1.5])
  })

  it("does not rewrite bounds on the other dialects, whose engines compare an integer with a fraction exactly", () => {
    const t = mysqlTable("r", { i: int("i") })
    expect(my.sqlToQuery(compileMySql(Predicate.gt("i", 1.5), { i: t.i })).params).toEqual([1.5])
    const l = sqliteTable("r", { i: integer("i") })
    expect(lite.sqlToQuery(compileSqlite(Predicate.gt("i", 1.5), { i: l.i })).params).toEqual([1.5])
  })
})

describe("DECIMAL and NUMERIC columns wider than a double holds exactly", () => {
  const myT = mysqlTable("r", { p: myDecimal("p", { precision: 15, scale: 4 }), w: myDecimal("w", { precision: 16, scale: 4 }), u: myDecimal("u") })
  const mySql = (node: PredicateNode) => my.sqlToQuery(compileMySql(node, { p: myT.p, w: myT.w, u: myT.u }))
  const REFUSAL = "A number cannot be compared exactly with a DECIMAL or NUMERIC column declared with more than 15 digits of precision (or none); the predicate is refused because the comparison would lose precision. Fix: compare with a decimal string, or declare the column with precision up to 15 digits"
  const numberComparisons = (field: string): PredicateNode[] => [
    Predicate.eq(field, 1), Predicate.neq(field, 1), Predicate.gt(field, 1), Predicate.gte(field, 1), Predicate.lt(field, 1), Predicate.lte(field, 1), Predicate.in(field, [1, 2]),
    Predicate.between(field, { from: 1 }), Predicate.between(field, { to: 1 }), Predicate.not(Predicate.eq(field, 1)),
  ]

  it("compares a column of precision 15 or less with numbers: its values are exact doubles", () => {
    for (const node of numberComparisons("n")) expect(() => pgSql(node)).not.toThrow()
    for (const node of numberComparisons("p")) expect(() => mySql(node)).not.toThrow()
    expect(() => mySql(Predicate.gt("u", 1))).not.toThrow() // MySQL DECIMAL without a precision is DECIMAL(10, 0)
  })

  it("refuses a number compared with a column of precision above 15, or an unconstrained PostgreSQL numeric, with a detail-free ConfigurationError", () => {
    for (const node of numberComparisons("w")) expect(() => pgSql(node), JSON.stringify(node)).toThrow(new ConfigurationError(REFUSAL))
    for (const node of numberComparisons("u")) expect(() => pgSql(node)).toThrow(ConfigurationError)
    for (const node of numberComparisons("w")) expect(() => mySql(node)).toThrow(new ConfigurationError(REFUSAL))
    expect(() => pgSql(Predicate.eq("w", 123456.5))).not.toThrow(/123456/)
  })

  it("reads the declared precision from the engine's type text, however it is spelled", () => {
    const fake = (sqlType: string) => ({ dataType: "string", columnType: "X", name: "c", table: { _: { name: "r" } }, getSQLType: () => sqlType }) as never
    const run = (compile: typeof compileMySql, sqlType: string) => () => compile(Predicate.gt("c", 1), { c: fake(sqlType) })
    expect(run(compileMySql, "decimal")).not.toThrow() // DECIMAL(10, 0)
    expect(run(compilePg, "numeric")).toThrow(ConfigurationError)
    for (const sqlType of ["decimal (16, 2)", "decimal( 16,2)", "numeric ( 40 )", "DECIMAL(16,2)"]) {
      expect(run(compileMySql, sqlType), sqlType).toThrow(ConfigurationError)
      expect(run(compilePg, sqlType), sqlType).toThrow(ConfigurationError)
    }
    for (const sqlType of ["decimal (15, 2)", "numeric(15)", "numeric(1, 0)"]) {
      expect(run(compileMySql, sqlType), sqlType).not.toThrow()
      expect(run(compilePg, sqlType), sqlType).not.toThrow()
    }
    // A type that merely contains the word is not a decimal.
    expect(run(compilePg, "xnumeric(40, 2)")).not.toThrow()
  })

  it("compares nothing it refuses: non-number literals, NULL tests and other kinds stay UNKNOWN or two-valued", () => {
    expect(pgSql(Predicate.eq("w", "1")).sql).toBe("COALESCE((1 = NULL), FALSE)")
    expect(pgSql(Predicate.isNull("w")).sql).toBe('COALESCE("r"."w" is null, FALSE)')
    expect(pgSql(Predicate.isNotNull("u")).sql).toBe('COALESCE("r"."u" is not null, FALSE)')
  })

  it("leaves SQLite alone: its NUMERIC values are stored as doubles or integers", () => {
    const t = sqliteTable("r", { n: numericLite("n") })
    expect(() => lite.sqlToQuery(compileSqlite(Predicate.gt("n", 1), { n: t.n }))).not.toThrow()
  })
})

describe("bigint columns (rows hydrate as bigint)", () => {
  const myT = mysqlTable("r", { b: myBigint("b", { mode: "bigint" }), n: myBigint("n", { mode: "number" }) })
  const mySql = (node: PredicateNode) => my.sqlToQuery(compileMySql(node, { b: myT.b, n: myT.n }))
  const UNKNOWN = "COALESCE((1 = NULL), FALSE)"

  it("compares only with a number in the safe-integer range; anything else is UNKNOWN, as in core", () => {
    for (const run of [pgSql, mySql]) {
      expect(run(Predicate.gt("b", 5))).toMatchObject({ params: [5] })
      expect(run(Predicate.eq("b", Number.MAX_SAFE_INTEGER)).params).toEqual([Number.MAX_SAFE_INTEGER])
      expect(run(Predicate.eq("b", -Number.MAX_SAFE_INTEGER)).params).toEqual([-Number.MAX_SAFE_INTEGER])
      for (const literal of ["5", true, new Date(0), Number.MAX_SAFE_INTEGER + 1, 2 ** 60, -(2 ** 60), Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
        expect(run(Predicate.eq("b", literal as never)).sql, String(literal)).toBe(UNKNOWN)
        expect(run(Predicate.gt("b", literal as never)).sql, String(literal)).toBe(UNKNOWN)
      }
    }
    // The same literals against a bigint column that hydrates as a number: number against number, so a large literal is a comparison.
    expect(mySql(Predicate.eq("n", 2 ** 60)).params).toEqual([2 ** 60])
  })

  it("is not text, a boolean or an instant: substring, emptiness and truth tests are UNKNOWN", () => {
    for (const run of [pgSql, mySql]) {
      for (const node of [Predicate.contains("b", "1"), Predicate.startsWith("b", "1"), Predicate.endsWith("b", "1"), Predicate.isTrue("b"), Predicate.isFalse("b")]) expect(run(node).sql).toBe(UNKNOWN)
      expect(run(Predicate.isEmpty("b")).sql).toMatch(/^COALESCE\(.r.\..b. is null, FALSE\)$/)
      expect(run(Predicate.isNotEmpty("b")).sql).toMatch(/^COALESCE\(.r.\..b. is not null, FALSE\)$/)
    }
  })

  it("keeps a safe member of a membership list and an UNKNOWN disjunct for the rest", () => {
    expect(pgSql(Predicate.in("b", [1, "2", 2 ** 60])).sql).toBe('COALESCE(("r"."b" in ($1) or (1 = NULL)), FALSE)')
  })
})

describe("PostgreSQL: text cannot contain U+0000", () => {
  const nul = "a\u0000b"
  it("refuses a predicate whose value contains it, whichever operator carries the value", () => {
    for (const node of [
      Predicate.eq("t", nul), Predicate.neq("t", nul), Predicate.gt("t", nul), Predicate.gte("t", nul), Predicate.lt("t", nul), Predicate.lte("t", nul), Predicate.contains("t", nul), Predicate.startsWith("t", nul),
      Predicate.endsWith("t", nul), Predicate.in("t", ["a", nul]), Predicate.between("t", { from: "a", to: nul }), Predicate.between("t", { from: nul }), Predicate.not(Predicate.eq("t", nul)), Predicate.and(Predicate.eq("t", "a"), Predicate.eq("t", nul)),
    ]) expect(() => pgSql(node), JSON.stringify(node)).toThrow(ConfigurationError)
    expect(() => pgSql(Predicate.eq("t", nul))).toThrow('PostgreSQL text cannot contain U+0000: a eq predicate on "t" with a value containing it is refused')
  })

  it("refuses nothing else: other characters, other columns and other dialects", () => {
    expect(() => pgSql(Predicate.eq("t", "a\u0001b"))).not.toThrow()
    expect(() => pgSql(Predicate.in("t", ["a", "b"]))).not.toThrow()
    // A numeric or boolean column compares no text at all (UNKNOWN), so no parameter carries the character.
    expect(pgSql(Predicate.eq("d", nul)).sql).toBe("COALESCE((1 = NULL), FALSE)")
    expect(pgSql(Predicate.eq("flag", nul)).sql).toBe("COALESCE((1 = NULL), FALSE)")
  })
})

describe("SQLite: substring tests compare bytes, so an embedded NUL does not end the string", () => {
  const t = sqliteTable("r", { s: liteText("s") })
  const db = new DatabaseSync(":memory:")
  db.exec("CREATE TABLE r (id INTEGER PRIMARY KEY, s TEXT)")
  const values = ["", "a", "ab", "ba", "a\u0000b", "\u0000", "b\u0000", "xa", "é", "é", "😀", "x😀", "A", null]
  values.forEach((value, index) => db.prepare("INSERT INTO r VALUES (?, ?)").run(index + 1, value))
  const rows = values.map((s, index) => ({ id: index + 1, s }))
  const run = (predicate: PredicateNode) => {
    const query = lite.sqlToQuery(compileSqlite(predicate, { s: t.s }))
    return (db.prepare(`SELECT id FROM r WHERE ${query.sql} ORDER BY id`).all(...(query.params as never[])) as { id: number }[]).map(row => row.id)
  }
  const oracle = (predicate: PredicateNode) => rows.filter(row => evaluatePredicate(row, predicate)).map(row => row.id)

  it("agrees with the core evaluator for every needle, including NUL, empty and astral", () => {
    for (const needle of ["", "a", "b", "ab", "ba", "a\u0000", "\u0000", "\u0000b", "a\u0000b", "b\u0000", "é", "é\u0000", "́", "😀", "x", "x😀", "A", "aa", "a\u0000bb", "zzzz"]) {
      for (const make of [Predicate.contains, Predicate.startsWith, Predicate.endsWith]) {
        const node = make("s", needle)
        expect(run(node), JSON.stringify(node)).toEqual(oracle(node))
        expect(run(Predicate.not(node)), `not ${JSON.stringify(node)}`).toEqual(oracle(Predicate.not(node)))
      }
    }
  })

  it("answers an end-of-string match FALSE, not UNKNOWN, for the empty string (substr of an empty BLOB is NULL)", () => {
    const node = Predicate.not(Predicate.endsWith("s", "a"))
    expect(run(node)).toContain(1)
    expect(run(node)).toEqual(oracle(node))
    expect(run(Predicate.not(Predicate.startsWith("s", "a")))).toContain(1)
  })
})

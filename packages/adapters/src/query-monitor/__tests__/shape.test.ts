// @ts-nocheck
import { describe, expect, it } from "vitest"
import { lexSql, SqlLexError, type SqlDialect } from "../lexer"
import { MAX_STATEMENT_LENGTH, normaliseSql, unplannableReason, UNPARSABLE_SHAPE } from "../shape"

const shape = (sql: string, dialect: SqlDialect = "postgres") => normaliseSql(sql, dialect).shape
const DIALECTS: readonly SqlDialect[] = ["postgres", "mysql", "sqlite"]

describe("normaliseSql", () => {
  it.each([
    ["postgres", `select "a", "t"."b" from "t" where "t"."id" = $1 and "t"."n" > 5.5e-3`, `select "a", "t"."b" from "t" where "t"."id" = ? and "t"."n" > ?`],
    ["postgres", "select * from t where a in ($1, $2, $3) and b = $4", "select * from t where a in (?+) and b = ?"],
    ["postgres", "select * from t where a in ((1, 'x'), (2, 'y'))", "select * from t where a in (?+)"],
    ["postgres", "select * from t where a in (select b from u where c = 1)", "select * from t where a in (select b from u where c = ?)"],
    ["postgres", "select * from t where a = any(array[1,2,3])", "select * from t where a = any(array[?+])"],
    ["postgres", "insert into t (a, b) values ($1, default), ($2, default) returning a", "insert into t (a, b) values (?+) returning a"],
    ["postgres", "insert into t (a) values (now()), (now());", "insert into t (a) values (now())"],
    ["postgres", "select  1 -- secret\n /* a /* nested */ comment */ from\tt", "select ? from t"],
    ["postgres", "set local statement_timeout = 5000", "set local statement_timeout = ?"],
    ["postgres", "SET search_path TO other, public", "SET search_path TO ?, ?"],
    ["postgres", "select E'a\\'b', $tag$ x ' y $tag$, $$z$$, B'01', X'1F', N'n', U&'u', '2024-01-01'::date", "select ?, ?, ?, ?, ?, ?, ?, ?::date"],
    ["postgres", "select data ? 'k', data ?| array['a'] from t", "select data ? ?, data ?| array[?+] from t"],
    ["postgres", "select a=-1, b<>-.5 from t", "select a=-?, b<>-? from t"],
    ["mysql", "select `a` from `t` where `b` = \"x\" and c = 'it''s' # note\n and d = 0xFF and e = ? -- tail", "select `a` from `t` where `b` = ? and c = ? and d = ? and e = ?"],
    ["mysql", "select a--1 from t", "select a--? from t"],
    ["mysql", "select /*+ MAX_EXECUTION_TIME(5) */ a from t where b = _utf8'x'", "select a from t where b = _utf8?"],
    ["sqlite", `select "name" from "users" where "users"."email" = "a@example.com" limit 1`, `select ? from "users" where "users"."email" = ? limit ?`],
    ["sqlite", `insert into "t" ("a", "b") values ("x", ?1), (:v, @w) on conflict ("a") do update set "b" = "y", "a" = $z`, `insert into "t" ("a", "b") values (?+) on conflict ("a") do update set "b" = ?, "a" = ?`],
    ["sqlite", `update "t" set "a" = ? where "t"."b" is distinct from "secret" and trim(both from "s") = "s"`, `update "t" set "a" = ? where "t"."b" is distinct from ? and trim(both from ?) = ?`],
    ["sqlite", "select [a b], `c` from t /* unterminated", "select [a b], `c` from t"],
    ["sqlite", "select 'a\\' from t", "select ? from t"],
  ] as const)("%s: %s", (dialect, sql, expected) => {
    expect(shape(sql, dialect)).toBe(expected)
  })

  it.each([
    ["postgres", "select 'a"], ["postgres", "select 'a\\' , secret '"], ["postgres", "select $tag$ x"], ["postgres", "select `a`"],
    ["postgres", "select /* x"], ["postgres", "select \u0000"], ["postgres", "select $"],
    ["mysql", "select 'it\\'s'"], ["mysql", "select /*! secret */ 1"], ["mysql", "select /* x"], ["mysql", "select \"a"],
    ["sqlite", "select [a"], ["sqlite", "select `a"], ["postgres", ""], ["postgres", "  -- only a comment"], ["postgres", ";"],
  ] as const)("%s: records %j as unparsable, never its text", (dialect, sql) => {
    expect(shape(sql, dialect)).toBe(UNPARSABLE_SHAPE)
  })

  it("does not read a statement over the limit, and cuts a long shape at a token", () => {
    expect(shape(`select '${"a".repeat(MAX_STATEMENT_LENGTH)}'`)).toBe(UNPARSABLE_SHAPE)
    const long = normaliseSql(`select ${Array.from({ length: 50 }, (_, i) => `column_${i}`).join(", ")} from t`, "postgres", 40)
    expect(long).toMatchObject({ truncated: true, shape: "select column_0, column_1, column_2, …" })
    expect(normaliseSql("x".repeat(50), "postgres", 40).shape).toBe(UNPARSABLE_SHAPE)
    expect(normaliseSql("select a from t", "postgres", 15)).toMatchObject({ truncated: false })
  })

  it("is stable: the shape of a shape is the shape", () => {
    for (const dialect of DIALECTS) {
      const once = shape("select a from t where b in (1,2) and c = 'x'", dialect)
      expect(normaliseSql(once.replace("?+", "1").replace("?", "1"), dialect).shape).toBe(once)
    }
  })

  it("marks the PostgreSQL ? operator", () => {
    expect(normaliseSql("select a from t where b ? 'k'", "postgres").questionOperator).toBe(true)
    expect(normaliseSql("select a from t where b = 'k'", "postgres").questionOperator).toBe(false)
  })

  it("lexes in one pass over hostile input", () => {
    // Small under mutation instrumentation, which is many times slower and runs this once for nearly every mutant of the lexer.
    const scale = process.env.XONAVA_MUTATION_RUN === "1" ? 0.02 : 1
    const started = performance.now()
    for (const unit of ["/*", "'", "$a$ ", "-", "\\", "1e", "(", "in (", "values (1),"]) shape(unit.repeat(20_000 * scale))
    expect(normaliseSql(`insert into t values (${"a,".repeat(Math.max(2_000, 100_000 * scale))}a)`, "postgres").truncated).toBe(true)
    expect(performance.now() - started).toBeLessThan(10_000)
  })

  it("names the reason a lex failed", () => {
    expect(() => lexSql("'", { dialect: "postgres" })).toThrow(SqlLexError)
    expect(() => lexSql("'", { dialect: "postgres" })).toThrow("unterminated")
  })
})

describe("unplannableReason", () => {
  it.each([
    "select a from t where b = ?", "select a from t where b in (?+) for update skip locked", "select a from t for no key update",
    "with due as (select id from t where s = ? for update skip locked) update t set s = ? from due where t.id = due.id",
    "update t set a = ? where b = ?", "delete from t where b = ?", "insert into t (a) select a from u where b = ?",
    "insert into t (a) select a from u on conflict (a) do update set a = ?", "insert into t (a) select a from u on conflict do nothing",
    "select a from t lock in share mode",
  ])("plans %s", (sql) => {
    expect(unplannableReason(sql, "postgres")).toBeUndefined()
  })

  it.each([
    "insert into t (a) values (?+)", "select ?", "begin", "set local x = ?", "select set_config(?, ?, ?) from t", `select "pg_sleep"(?) from t`, "select pg_sleep(?) from t",
    "select a from t; delete from t", "select a from t;", "select a from t -- x", "select 'x' from t", "select 1 from t", "select a from t where b = 'x",
    "with x as (delete from t returning a) select a from x", "with x as (select a from t) insert into u (a) values (?)",
    "select a into u from t", "select a from t into outfile ?", "select a from t for update of t lock tables", "drop table t", "explain analyze select a from t",
    "unparsable", "select a from t …", "(select a from t)", "select a from t where (b = ?", "do $$ begin end $$", "select a from t where set = ?", "", "select \"a\u001b[2J\" from t", "select \"a\nb\" from t",
  ])("refuses %j", (sql) => {
    expect(unplannableReason(sql, "postgres")).toBeTypeOf("string")
  })
})

describe("the backslash escape character the framework writes on PostgreSQL", () => {
  it("is read after ESCAPE, and nowhere else", () => {
    const shaped = normaliseSql("select a from t where b like $1 escape '\\' and c = 'zqv1'", "postgres")
    expect(shaped.shape).toBe("select a from t where b like ? escape ? and c = ?")
    for (const sql of ["select a from t where b = '\\' and c = 'zqv1'", "select a from t where b like $1 escape '\\'' zqv1'", "select a from t where b like $1 escape 'x\\' and c = 'zqv1'"]) {
      expect(normaliseSql(sql, "postgres").shape, sql).not.toContain("zqv1")
    }
    expect(normaliseSql("select a from t where b = '\\' and c = 1", "postgres").shape).toBe(UNPARSABLE_SHAPE)
  })
})

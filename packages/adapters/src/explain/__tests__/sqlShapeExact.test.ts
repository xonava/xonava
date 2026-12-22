import { describe, expect, it } from "vitest"
import { assertReadOnlyQuery, shapeOf, suggestIndex, UnsafeQueryError } from ".."

const reason = (sql: string): string => { try { assertReadOnlyQuery(sql) } catch (error) { expect(error).toBeInstanceOf(UnsafeQueryError); return (error as Error).message } return "" }
const FIX = "Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write."

describe("every refusal says why and what to do, without the statement", () => {
  it.each([
    ["SELECT 1 -- x", "contains a comment"], ["SELECT 1 /* x */", "contains a comment"], ["SELECT 1 # x", "contains a comment"],
    ["SELECT 'abc", "contains an unterminated quote"], ['SELECT "abc', "contains an unterminated quote"], ["SELECT `abc", "contains an unterminated quote"],
    ["SELECT $$x$$", "contains a dollar-quoted string"], ["SELECT $tag$x$tag$", "contains a dollar-quoted string"],
    ["SELECT @x", "contains a character the command does not read"], ["SELECT $", "contains a character the command does not read"], ["SELECT ~1", "contains a character the command does not read"],
    ["", "is empty"], ["  \n ", "is empty"], ["SELECT 1; SELECT 2", "holds more than one statement"], ["VALUES (1)", "is not a SELECT or WITH statement"], ["SHOW TABLES", "is not a SELECT or WITH statement"], ["(SELECT 1)", "is not a SELECT or WITH statement"],
    ["SELECT * FROM t FOR UPDATE", "locks rows (FOR UPDATE or FOR SHARE)"], ["SELECT * FROM t FOR SHARE", "locks rows (FOR UPDATE or FOR SHARE)"], ["SELECT * FROM t FOR KEY SHARE", "locks rows (FOR UPDATE or FOR SHARE)"], ["SELECT * FROM t FOR NO KEY UPDATE", "locks rows (FOR UPDATE or FOR SHARE)"],
  ])("%j: %s", (sql, why) => {
    const message = reason(sql)
    expect(message).toBe(`The statement ${why}, so it was not sent to the database. ${FIX}`)
  })
  it.each(["insert", "update", "delete", "merge", "truncate", "drop", "alter", "create", "grant", "revoke", "copy", "call", "do", "execute", "into", "outfile", "dumpfile", "lock", "analyze", "explain", "vacuum", "set", "reset", "begin", "commit", "rollback", "pragma", "attach", "detach", "replace", "upsert", "load", "handler", "listen", "notify"])("refuses the word %s anywhere, in any case", (word) => {
    expect(reason(`SELECT a FROM t WHERE x = 1 ${word}`)).toBe(`The statement uses the word ${word.toUpperCase()}, which a read does not need, so it was not sent to the database. ${FIX}`)
    expect(reason(`select a from t where ${word.toUpperCase()} = 1`)).toContain(word.toUpperCase())
  })
  it("a bare FOR or one before another word is not a lock", () => {
    for (const sql of ["SELECT * FROM t WHERE a = 1 FOR READ ONLY", "SELECT * FROM t AS formal"]) expect(reason(sql), sql).toBe("")
  })
  it("reads what a lexer reads: escapes, quoted names, parameters, numbers and operators", () => {
    for (const sql of ["SELECT 'it''s' FROM t", "SELECT 'a\\'b' FROM t", 'SELECT "a ""b""" FROM t', "SELECT `a``b` FROM t", "SELECT :name, ?, $12 FROM t", "SELECT 1.5e3, 2E-2, 7 FROM t", "SELECT a <= b, a >= b, a <> b, a != b, a || b, a::int, j -> 'k', j ->> 'k', 1 + 2 - 3 * 4 / 5 % 6 FROM t", "SELECT a FROM t;"]) expect(reason(sql), sql).toBe("")
    expect(reason("SELECT 'DELETE FROM t; DROP' FROM t")).toBe("")
    expect(reason('SELECT "insert" FROM "update"')).toBe("")
    expect(reason("SELECT `lock` FROM t")).toBe("")
  })
  it("refuses a non-string without throwing a TypeError", () => { expect(() => assertReadOnlyQuery(undefined as never)).toThrow(UnsafeQueryError) })
})

describe("shape", () => {
  it("replaces strings and numbers, keeps parameters and quoted names, and collapses space", () => {
    expect(shapeOf("SELECT  a,\n b FROM t WHERE c = 'x''y' AND d = 1.5e3 AND e = $1 AND f = ? AND g = :n AND \"Weird Name\" = 7")).toBe('SELECT a, b FROM t WHERE c = ? AND d = ? AND e = $1 AND f = ? AND g = :n AND "Weird Name" = ?')
    expect(shapeOf("  SELECT 1  ")).toBe("SELECT ?")
    expect(shapeOf("SELECT 'a' 'b'")).toBe("SELECT ? ?")
  })
  it("leaves words that merely contain digits alone", () => { expect(shapeOf("SELECT col1, t2.c3 FROM t2")).toBe("SELECT col1, t2.c3 FROM t2") })
})

const idx = (sql: string, table = "t", dialect: "postgres" | "mysql" | "sqlite" = "postgres") => suggestIndex(dialect, sql, table)
describe("index suggestion", () => {
  it("deduplicates, orders equality before range before order, keeps the first range, and uses = IN IS NULL as equality", () => {
    expect(idx("SELECT * FROM t WHERE a = 1 AND a = 2 AND b > 1 AND c < 5 AND d IS NULL AND e IN (1, 2) ORDER BY f")?.columns).toEqual(["a", "d", "e", "b"])
    expect(idx("SELECT * FROM t WHERE a >= 1 ORDER BY z")?.columns).toEqual(["a"])
    expect(idx("SELECT * FROM t WHERE a <= 1")?.columns).toEqual(["a"])
    expect(idx("SELECT * FROM t WHERE a IS NOT NULL AND b = 1")?.columns).toEqual(["b"])
  })
  it("orders by columns that are not already equality columns, with direction, stopping at one that is not a column of the table", () => {
    expect(idx("SELECT * FROM t WHERE a = 1 ORDER BY a, b DESC, c ASC")?.columns).toEqual(["a", "b DESC", "c"])
    expect(idx("SELECT * FROM t ORDER BY b, lower(c), d")?.columns).toEqual(["b"])
    expect(idx("SELECT * FROM t ORDER BY lower(c)")).toBeUndefined()
    expect(idx("SELECT * FROM t x JOIN u y ON y.t_id = x.id ORDER BY x.a, y.b")?.columns).toEqual(["a"])
  })
  it("resolves qualified names by alias or table name, and refuses an unqualified name between two tables", () => {
    expect(idx("SELECT * FROM t AS x WHERE x.a = 1 AND t.b = 2")?.columns).toEqual(["a"])
    expect(idx("SELECT * FROM t WHERE t.a = 1")?.columns).toEqual(["a"])
    expect(idx("SELECT * FROM t, u WHERE a = 1")).toBeUndefined()
    expect(idx("SELECT * FROM t JOIN u ON u.id = t.u_id WHERE t.k = 1 AND u.z = 2")?.columns).toEqual(["k"])
    expect(idx("SELECT * FROM app.t WHERE a = 1")?.columns).toEqual(["a"])
    expect(idx('SELECT * FROM "t" "x" WHERE "x".a = 1 AND x.b = 2')?.columns).toEqual(["a", "b"])
    expect(idx("SELECT * FROM t x LEFT JOIN u ON u.a = x.a INNER JOIN v ON v.a = x.a WHERE x.z = 1")?.columns).toEqual(["z"])
    expect(idx("SELECT * FROM t, u v WHERE v.a = 1 AND t.b = 2")?.columns).toEqual(["b"])
  })
  it("stops a clause at the next keyword and reads only the top level of a scope", () => {
    expect(idx("SELECT a FROM t WHERE a = 1 GROUP BY a HAVING count(*) > 1 ORDER BY a LIMIT 5 OFFSET 2")?.columns).toEqual(["a"])
    expect(idx("SELECT * FROM t WHERE (a = 1 OR b = 2) AND c = 3")?.columns).toEqual(["c"])
    expect(idx("SELECT * FROM t WHERE a = 1 UNION SELECT * FROM t WHERE b = 2")?.columns).toEqual(["a"])
    expect(idx("SELECT * FROM x WHERE x.k IN (SELECT a FROM t WHERE b = 1) AND x.j = 2")?.columns).toEqual(["b"])
    expect(idx("WITH c AS (SELECT * FROM t WHERE a = 1) SELECT * FROM c")?.columns).toEqual(["a"])
  })
  it("sees through BETWEEN's AND, and treats OR as a note and no columns", () => {
    expect(idx("SELECT * FROM t WHERE a BETWEEN 1 AND 5 AND b = 1")?.columns).toEqual(["b", "a"])
    expect(idx("SELECT * FROM t WHERE a BETWEEN 1 AND 5 AND b BETWEEN 2 AND 3")?.columns).toEqual(["a"])
    expect(idx("SELECT * FROM t WHERE a = 1 OR b = 2")).toBeUndefined()
    expect(idx("SELECT * FROM t WHERE a = 1 OR b = 2 ORDER BY c")?.columns).toEqual(["c"])
    expect(idx("SELECT * FROM t WHERE a = 1 OR b = 2 ORDER BY c")?.notes).toEqual(["the WHERE clause uses OR, which one index cannot serve as a whole: index each branch, or rewrite it as a UNION"])
  })
  it("treats a function call on a column as unindexable and a LIKE by what it matches", () => {
    expect(idx("SELECT * FROM t WHERE lower(a) = 'x' AND b = 1")?.columns).toEqual(["b"])
    expect(idx("SELECT * FROM t WHERE a LIKE 'ab%'")).toMatchObject({ columns: ["a"], notes: ["a is matched by prefix: on PostgreSQL the index needs text_pattern_ops (see pgPrefixSearchIndexSql)"] })
    expect(idx("SELECT * FROM t WHERE a ILIKE $1")).toMatchObject({ columns: ["a"] })
    expect(idx("SELECT * FROM t WHERE a LIKE '_b%' AND c = 1")?.notes).toEqual(["a is matched with a leading wildcard, which no ordinary index serves: use the full-text index generator for this field"])
    expect(idx("SELECT * FROM t WHERE a LIKE '%b' AND c = 1")).toMatchObject({ columns: ["c"] })
  })
  it("spells the statement per dialect, with the schema, quoting what needs quoting and shortening a long name", () => {
    expect(idx("SELECT * FROM t WHERE a = 1", "t", "mysql")?.statement).toBe("CREATE INDEX `t_a_idx` ON `t` (`a`);")
    expect(idx("SELECT * FROM t WHERE a = 1", "t", "sqlite")?.statement).toBe('CREATE INDEX "t_a_idx" ON "t" ("a");')
    expect(suggestIndex("postgres", "SELECT * FROM t WHERE a = 1", "t", "app")?.statement).toBe('CREATE INDEX "t_a_idx" ON "app"."t" ("a");')
    expect(suggestIndex("mysql", "SELECT * FROM t WHERE a = 1", "t", "db")?.statement).toBe("CREATE INDEX `t_a_idx` ON `db`.`t` (`a`);")
    expect(idx('SELECT * FROM t WHERE "we""ird" = 1')?.statement).toBe('CREATE INDEX "t_we""ird_idx" ON "t" ("we""ird");')
    expect(idx("SELECT * FROM t WHERE `we``ird` = 1 ORDER BY b DESC", "t", "mysql")?.statement).toBe("CREATE INDEX `t_we``ird_b_idx` ON `t` (`we``ird`, `b` DESC);")
    const exactly63 = `${"c".repeat(63 - "t__idx".length)}`
    expect(/"([^"]+)" ON/.exec(idx(`SELECT * FROM t WHERE ${exactly63} = 1`)!.statement)![1]).toBe(`t_${exactly63}_idx`)
    const long = /"([^"]+)" ON/.exec(idx(`SELECT * FROM t WHERE ${exactly63}x = 1`)!.statement)![1]!
    expect(long).toHaveLength(63)
    expect(long).toMatch(/^t_c+_[0-9a-f]{8}$/)
  })
  it("returns nothing when the table is not in the statement, in any scope", () => {
    expect(idx("SELECT * FROM u WHERE a = 1", "t")).toBeUndefined()
    expect(idx("SELECT * FROM t WHERE a = 1", "u")).toBeUndefined()
  })
  it("compares table names without regard to case", () => { expect(idx("SELECT * FROM T WHERE a = 1", "t")?.columns).toEqual(["a"]); expect(idx("SELECT * FROM t WHERE a = 1", "T")?.columns).toEqual(["a"]) })
})

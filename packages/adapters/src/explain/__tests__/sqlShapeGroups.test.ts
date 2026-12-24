import { describe, expect, it } from "vitest"
import { suggestIndex } from ".."

const columns = (sql: string, table = "t") => suggestIndex("postgres", sql, table)?.filterColumns

describe("suggestIndex reads a condition through the parentheses that only group it", () => {
  it.each([
    ["(a = $1 and b = $2)", ["a", "b"]],
    ["((a = $1) and b = $2)", ["a", "b"]],
    ["a = $1 and (b = $2 and c = $3)", ["a", "b", "c"]],
    ["a in ($1)", ["a"]],
    ["(a in ($1) and b = $2)", ["a", "b"]],
    ["(a = $1 and b in ($2, $3))", ["a", "b"]],
    ["(a = $1) and (b = $2 or c = $3)", ["a"]],
    ["(a = $1 and (b = $2 or c = $3))", ["a"]],
    ["(\"select\" = $1 and \"or\" = $2)", ["select", "or"]],
    ["(select 1) = $1 and a = $2", ["a"]],
    ["(a, b) = ($1, $2) and c = $3", ["c"]],
  ])("where %s", (where, expected) => {
    expect(columns(`select * from t where ${where}`)).toEqual(expected)
  })

  it("leaves a choice grouped, and survives a parenthesis that never closes", () => {
    expect(columns("select * from t where (a = $1 or b = $2)")).toBeUndefined()
    expect(columns("select * from t where (a = $1")).toBeUndefined()
  })

  it.each(["group by x", "order by x", "having x", "limit 1", "offset 1", "on x", "union x", "for x", "returning x"])("ends the condition at %s", (clause) => {
    expect(columns(`select * from t where a = $1 ${clause} or w`)).toEqual(["a"])
  })
})

describe("suggestIndex names the tables of a statement", () => {
  it("reads the table an UPDATE writes", () => {
    expect(columns("update t set x = $1 where a = $2")).toEqual(["a"])
    expect(columns("UPDATE t SET x = $1 WHERE a = $2")).toEqual(["a"])
  })

  it.each([
    "select * from t where a = $1 for update of t",
    "select * from t where a = $1 for no key update of t",
    "insert into v select * from t where a = $1 on conflict (id) do update set b = 1",
    "select \"from\" x from t where a = $1",
  ])("takes no table from %s", (sql) => {
    expect(columns(sql)).toEqual(["a"])
  })

  it("keeps a subquery's table out of the outer statement", () => {
    expect(columns("select * from t where a = $1 and b in (select c from u)")).toEqual(["a", "b"])
  })
})

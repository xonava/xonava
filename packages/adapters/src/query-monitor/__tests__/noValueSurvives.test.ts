// @ts-nocheck
import { describe, expect, it } from "vitest"
import type { SqlDialect } from "../lexer"
import { createQueryMonitor } from "../monitor"
import { monitorPg } from "../pg"
import { normaliseSql } from "../shape"

/** A seeded generator, so a failure reproduces. */
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
}

const MARK = "zqv"
const DIGITS = "77031"

/** Every way a dialect writes a literal. Each holds the marker (or the marker digits). */
function literals(dialect: SqlDialect, n: number): string[] {
  const text = `${MARK}${n}`
  const shared = [`'${text}'`, `'a''${text}'`, `''' ${text} '''`, `'-- ${text}'`, `'/* ${text} */'`, `'"${text}"'`, `${DIGITS}${n}`, `${DIGITS}${n}.5`, `.${DIGITS}${n}`, `${DIGITS}${n}e+3`, `-${DIGITS}${n}`, `0x${DIGITS}${n}`, `date '${text}'`, `timestamp '2024-01-01 ${text}'`, `x'${DIGITS}'`, `'x\\ny ${text}'`]
  if (dialect === "postgres") return [...shared, `E'\\'${text}\\\\'`, `e'a''\\'${text}'`, `N'${text}'`, `B'${DIGITS}'`, `U&'${text}'`, `$$${text}$$`, `$tag$ ' ${text} $$ $tag$`, `$é$${text}$é$`]
  if (dialect === "mysql") return [...shared, `"${text}"`, `"a""${text}"`, `"'${text}"`, `N'${text}'`, `_utf8mb4'${text}'`, `0b1${DIGITS}`, `'a\\\\' '${text}'`, `'\\'${text}'`, `"\\"${text}"`]
  return [...shared, `"${text}"`, `"a""${text}"`, `"'${text}"`, `'a\\' || '${text}'`]
}

/** Statements with a `§` at every value position of the dialect's grammar. */
function templates(dialect: SqlDialect): string[] {
  const shared = [
    "select § from t", "select §, a as b from t where c = §", "select a from t where § = c", "select a from t where c=§ and d<>§ or e<=§",
    "select a from t where c like § escape §", "select a from t where c between § and §", "select a from t where c in (§, §, §)", "select a from t where c not in (§)",
    "select a from t where (c, d) in ((§, §), (§, §))", "insert into t (a, b) values (§, §)", "insert into t (a, b) values (§, §), (§, §)", "insert into t values (lower(§), 1), (§, §)",
    "insert into t (a) select § from u where b = §", "update t set a = §, b = b + § where c = §", "delete from t where a = §", "select a from t where b = coalesce(§, §)",
    "select case when a = § then § else § end from t", "select a || § from t order by § limit § offset §", "select a from t group by a having count(*) > §",
    "select cast(§ as char) from t", "select a from t where b is distinct from §", "select substring(§ from §) from t", "set x = §", "call p(§, §)",
    "select a from t -- §\n where b = §", "select a from t /* § */ where b = §", "with c as (select § as v) select v from c union all select §",
  ]
  if (dialect === "postgres") return [...shared, "select a from t where b = any(array[§, §])", "select a from t where b @> §::jsonb", "select a from t where b ? §", "select set_config(§, §, true)", "insert into t (a) values (§) on conflict (a) do update set a = §"]
  if (dialect === "mysql") return [...shared, "select a from t # §\n where b = §", "insert ignore into t (a) values (§) on duplicate key update a = §", "select a from t where match(b) against (§ in boolean mode)"]
  return [...shared, "select a from t where b glob §", "insert or replace into t (a) values (§) returning a, §", "insert into \"t\" (\"a\") values (§) on conflict (\"a\") do update set \"a\" = §"]
}

const fill = (template: string, dialect: SqlDialect, rnd: () => number): string => template.replace(/§/g, () => {
  const all = literals(dialect, Math.floor(rnd() * 1000))
  const literal = all[Math.floor(rnd() * all.length)]!
  // A literal inside a comment must not close it or span the line.
  return template.includes("-- §") || template.includes("# §") || template.includes("/* §") ? literal.replaceAll("*/", "").replaceAll("/*", "") : literal
})

describe.each(["postgres", "mysql", "sqlite"] as const)("no value survives a %s shape", (dialect) => {
  it("in any value position, for any way the literal is written", () => {
    const rnd = random(20240101)
    let readable = 0
    let total = 0
    for (let round = 0; round < 150; round += 1) {
      for (const template of templates(dialect)) {
        const sql = fill(template, dialect, rnd)
        const { shape } = normaliseSql(sql, dialect)
        total += 1
        if (shape !== "unparsable") readable += 1
        expect(shape, sql).not.toContain(MARK)
        expect(shape, sql).not.toContain(DIGITS)
      }
    }
    // The property would hold trivially if everything were refused.
    expect(readable / total).toBeGreaterThan(0.75)
  })

  it("when a statement is cut or glued anywhere", () => {
    const rnd = random(7)
    const list = templates(dialect)
    for (let round = 0; round < 3000; round += 1) {
      const first = fill(list[Math.floor(rnd() * list.length)]!, dialect, rnd)
      const second = fill(list[Math.floor(rnd() * list.length)]!, dialect, rnd)
      // A later part of a statement, after a whole one: what an application that concatenates SQL sends.
      const sql = `${first}; ${second}`
      const { shape } = normaliseSql(sql, dialect)
      expect(shape, sql).not.toContain(MARK)
      expect(shape, sql).not.toContain(DIGITS)
    }
  })
})

describe("no value reaches a snapshot, a callback or the export", () => {
  it("also not through parameters or a driver error", async () => {
    const seen: unknown[] = []
    const monitor = createQueryMonitor({ slowMs: 0, repeatedThreshold: 2, onSlowQuery: (event) => seen.push(event), onRepeatedQuery: (event) => seen.push(event) })
    class Refused extends Error { readonly code = "23505"; readonly detail = `Key (${MARK}1) already exists` }
    const client = monitorPg(monitor, {
      async query(config: string | { text: string }, _values?: unknown[]) {
        const text = typeof config === "string" ? config : config.text
        if (text.includes("insert")) throw new Refused(`duplicate key value ${MARK}2`)
        return { rowCount: 1, rows: [] }
      },
    })
    await monitor.runWithin({ kind: "operation", key: "thing.create" }, async () => {
      for (let i = 0; i < 3; i += 1) {
        await client.query(`select a from t where b = '${MARK}3' and c = ${DIGITS}`, [`${MARK}4`] as never)
        await client.query({ text: `insert into t (a) values ('${MARK}5')`, values: [`${MARK}6`] } as never).catch(() => undefined)
      }
    })
    const all = JSON.stringify([monitor.snapshot(), monitor.exportShapes(), seen])
    expect(seen.length).toBeGreaterThan(0)
    expect(monitor.exportShapes().queries).toHaveLength(1)
    expect(all).toContain("23505")
    expect(all).not.toContain(MARK)
    expect(all).not.toContain(DIGITS)
  })
})

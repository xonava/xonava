import { asc, desc, getTableColumns, type AnyColumn, type SQL } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { DrizzlePredicateCompiler, compileCursorWhere, type PredicateDialect } from "../../../adapters/src/drizzle-shared/predicateCompiler.js"
import { Predicate } from "@xonava/core/domain"
import type { CursorDirection, CursorValue, SortSpec } from "@xonava/core/query"

/** What a database wrapper supplies: a drizzle handle over `items(id, grp, name)` seeded by {@link KEYSET_ROWS}, and its plan text. */
export interface KeysetRowValueHarness {
  readonly dialect: PredicateDialect
  readonly db: { select: () => { from: (table: never) => { where: (where: SQL | undefined) => { orderBy: (...order: never[]) => { limit: (n: number) => { toSQL: () => { sql: string; params: unknown[] } } } } } } }
  readonly table: { id: AnyColumn; grp: AnyColumn; name: AnyColumn }
  readonly run: (query: { sql: string; params: unknown[] }) => Promise<readonly string[]>
  /** The plan of the query, and whether it reads through the composite index with a bounded number of rows. */
  readonly explain: (query: { sql: string; params: unknown[] }) => Promise<{ plan: string; usesIndex: boolean }>
  /** Whether the dialect emits the row-value form (MySQL only where EXPLAIN shows it helps). */
  readonly rowValue: boolean
}

export const KEYSET_ROWS = 30_000
const pad = (value: number, width: number) => String(value).padStart(width, "0")
/** Row `i`: many ties on `grp` and `name`, a unique `id`. */
export const keysetRow = (i: number) => ({ id: `r${pad(i, 6)}`, grp: i % 40, name: `n${pad(i % 250, 4)}` })

const SORTS: ReadonlyArray<readonly [string, ...string[]]> = [["grp", "id"], ["grp", "name", "id"], ["name", "id"]]

export function defineKeysetRowValueSuite(label: string, harness: () => KeysetRowValueHarness): void {
  describe(`${label} row-value keyset comparison`, () => {
    const compilerOf = (h: KeysetRowValueHarness) => new DrizzlePredicateCompiler(h.table as never, { dialect: h.dialect })
    const specs = (fields: readonly string[], direction: "asc" | "desc"): SortSpec[] => fields.map((field) => ({ field, direction }))
    const boundaryValues = (fields: readonly string[], i: number): CursorValue[] => fields.map((field) => keysetRow(i)[field as "id" | "grp" | "name"])
    const query = (h: KeysetRowValueHarness, where: SQL, fields: readonly string[], direction: "asc" | "desc") => {
      const columns = getTableColumns(h.table as never) as Record<string, AnyColumn>
      const order = fields.map((field) => (direction === "asc" ? asc : desc)(columns[field]!))
      return h.db.select().from(h.table as never).where(where).orderBy(...(order as never[])).limit(60).toSQL()
    }
    const idsOf = (rows: readonly string[]) => [...rows].sort()

    it("returns the same rows as the OR-of-AND form for every sort, direction and boundary", async () => {
      const h = harness()
      const compiler = compilerOf(h)
      let rowValueEmitted = 0
      for (const fields of SORTS) {
        for (const direction of ["asc", "desc"] as const) {
          for (const side of ["after", "before"] as const satisfies readonly CursorDirection[]) {
            for (const i of [0, 1, 39, 40, 249, 250, 12_345, 29_998, 29_999]) {
              const sort = specs(fields, direction)
              const boundary = { direction: side, values: boundaryValues(fields, i) }
              const keyset = compileCursorWhere(compiler, undefined, sort, boundary)
              const reference = compileCursorWhere({ compile: (f) => compiler.compile(f), compileWhere: (f) => compiler.compileWhere(f) }, undefined, sort, boundary)
              const viaKeyset = query(h, keyset, fields, direction)
              if (/\) [<>] \(/.test(viaKeyset.sql)) rowValueEmitted++
              expect(idsOf(await h.run(viaKeyset)), `${fields} ${direction} ${side} ${i}`).toEqual(idsOf(await h.run(query(h, reference, fields, direction))))
            }
          }
        }
      }
      expect(rowValueEmitted > 0).toBe(h.rowValue)
    }, 120_000)

    it("keeps the OR-of-AND form when the row-value form could differ", () => {
      const h = harness()
      const compiler = compilerOf(h)
      const sqlOf = (sort: SortSpec[], values: CursorValue[]) => query(h, compileCursorWhere(compiler, undefined, sort, { direction: "after", values }), ["id"], "asc").sql
      const rowForm = /\) [<>] \(/
      expect(sqlOf([{ field: "grp", direction: "asc" }, { field: "id", direction: "desc" }], [1, "r000001"])).not.toMatch(rowForm)
      expect(sqlOf([{ field: "grp", direction: "asc", nulls: "last" }, { field: "id", direction: "asc" }], [1, "r000001"])).not.toMatch(rowForm)
      expect(sqlOf([{ field: "grp", direction: "asc", nulls: "first" }, { field: "id", direction: "asc" }], [null, "r000001"])).not.toMatch(rowForm)
      expect(() => sqlOf([{ field: "grp", direction: "asc" }, { field: "id", direction: "asc" }], [null, "r000001"])).toThrow(/explicit null ordering/)
      expect(sqlOf([{ field: "id", direction: "asc" }], ["r000001"])).not.toMatch(rowForm)
      if (h.dialect === "postgres") expect(sqlOf([{ field: "grp", direction: "asc" }, { field: "id", direction: "asc" }], [1.5, "r000001"])).not.toMatch(rowForm)
      expect(sqlOf([{ field: "grp", direction: "asc" }, { field: "id", direction: "asc" }], ["x", "r000001"])).not.toMatch(rowForm)
    })

    it("combines with the caller's filter and the planner reads the index", async () => {
      const h = harness()
      const compiler = compilerOf(h)
      const sort = specs(["grp", "name", "id"], "asc")
      const boundary = { direction: "after" as const, values: boundaryValues(["grp", "name", "id"], 12_345) }
      const filtered = compileCursorWhere(compiler, Predicate.gte("grp", 0), sort, boundary)
      const plain = query(h, filtered, ["grp", "name", "id"], "asc")
      const reference = compileCursorWhere({ compile: (f) => compiler.compile(f), compileWhere: (f) => compiler.compileWhere(f) }, Predicate.gte("grp", 0), sort, boundary)
      expect(idsOf(await h.run(plain))).toEqual(idsOf(await h.run(query(h, reference, ["grp", "name", "id"], "asc"))))
      const { plan, usesIndex } = await h.explain(query(h, compileCursorWhere(compiler, undefined, sort, boundary), ["grp", "name", "id"], "asc"))
      expect(usesIndex, plan).toBe(true)
    })
  })
}

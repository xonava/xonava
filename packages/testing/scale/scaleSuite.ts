import { describe, expect, it } from "vitest"

/** What a database says about the plan of one statement. */
export interface PlanVerdict {
  /** Reads of a seeded table that touch every row (a sequential scan, `type: ALL`, a bare `SCAN`), or every entry of an index. */
  readonly fullScans: readonly string[]
  /** The plan text, for the failure message. */
  readonly plan: string
}

export interface ScaleStatement { readonly sql: string; readonly params: readonly unknown[] }

export interface ScaleDriver {
  readonly label: "pg" | "mysql" | "d1"
  /** Every statement the real stores issued since `clear()`, in order. */
  recorded(): readonly ScaleStatement[]
  clear(): void
  /** Plans the statement without running it. `ordered` is true for a statement whose `ORDER BY ... LIMIT` an index may serve by walking it. */
  explain(statement: ScaleStatement, allowIndexWalk: boolean): Promise<PlanVerdict>
  /** D1 only: the `rows_read` the driver reported for the statements run since `clear()`. */
  rowsRead?(): number
}

export interface ScaleScenario {
  readonly name: string
  /** Table names a recorded statement must name: the scenario fails if none does, so a store that stops issuing its query cannot pass. `null`: the operation must issue no statement at all (a refusal before any read). */
  readonly touches: RegExp | null
  /** The operation, on the real store. */
  run(): Promise<unknown>
  /** D1: the most rows the whole operation may read. A scan of the seeded table would read at least `seededRows`. */
  readonly rowsReadBudget: number
  /** The statement is a count or a deliberate full-index walk: an index scan without a bound is not a failure. */
  readonly allowIndexWalk?: boolean
  /** A defect found by this suite and not yet fixed: the scenario is expected to fail (`it.fails`), so fixing the query turns the suite red until the marker is removed. */
  readonly knownGap?: string
}

const checked = /^\s*\(?\s*(select|with|update|delete|insert\b(?=[\s\S]*\(\s*select\b))\b/i

/**
 * Every scenario runs its operation on a real store over a seeded table, then asks the database for the plan of each statement the
 * store issued. A plan fails on a full scan of a seeded table; on D1 the rows-read the driver reported must also stay within the
 * scenario's budget, because D1 bills by rows read.
 */
export function defineScaleSuite(driver: ScaleDriver, scenarios: readonly ScaleScenario[], seededRows: number): void {
  describe(`${driver.label}: hot queries at ${seededRows} seeded rows`, () => {
    for (const scenario of scenarios) {
      const register = scenario.knownGap === undefined ? it : it.fails
      register(scenario.name, async () => {
        driver.clear()
        await scenario.run()
        const rowsRead = driver.rowsRead?.()
        const statements = driver.recorded().filter((statement) => checked.test(statement.sql))
        if (scenario.touches === null) { expect(driver.recorded().map((statement) => statement.sql)).toEqual([]); return }
        const touches = scenario.touches
        expect(statements.some((statement) => touches.test(statement.sql)), `no statement named ${touches}: ${statements.map((s) => s.sql).join(" | ")}`).toBe(true)
        for (const statement of statements) {
          const verdict = await driver.explain(statement, scenario.allowIndexWalk === true)
          expect(verdict.fullScans, `${statement.sql}\n${verdict.plan}`).toEqual([])
        }
        if (rowsRead !== undefined) expect(rowsRead, `${scenario.name} read ${rowsRead} rows`).toBeLessThanOrEqual(scenario.rowsReadBudget)
      })
    }
  })
}

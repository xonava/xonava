import { describe, expect, it } from "vitest"
import { checkFrameworkIndexes, frameworkIndexNames, runExplain, type DatabaseInspector } from "@xonava/adapters/cli"

export interface ExplainToolingDriver {
  readonly label: string
  readonly inspector: DatabaseInspector
  /** Every statement text the inspector's connection received, in order. */
  readonly statements: () => readonly string[]
  exec(sql: string): Promise<void>
  /** Counts the rows of a table through a separate path from the inspector. */
  count(table: string): Promise<number>
  /** `n` rows of (id, status, owner): about one in a hundred has the status `open`. Analyzes the table. */
  seed(table: string, rows: number): Promise<void>
  /** Creates the table without rows. */
  create(table: string): Promise<void>
  /** The statement's placeholder: `$1` on PostgreSQL, `?` elsewhere. */
  readonly placeholder: string
  /** Drops one named framework index. */
  dropIndex(name: string): Promise<void>
  /** The names `frameworkIndexNames` and the catalog use for this dialect. */
  readonly migrationDialect: "postgres" | "mysql" | "d1"
  /** Re-reads statistics after rows or an index were added. */
  analyze(): Promise<void>
}

/**
 * `xonava explain` and the `doctor` index checks against a real database: a full scan of a large table is flagged with an index that, once
 * created, makes the same statement pass; a small table is reported as not meaningful; a write is refused before the database sees it; and
 * nothing the command sends is `EXPLAIN ANALYZE` or a write.
 */
export function defineExplainToolingScenarios(driver: ExplainToolingDriver): void {
  const NEEDLE = "needle-4711"
  describe(`explain and doctor on ${driver.label}`, () => {
    const q = (name: string, table: string) => ({ name, sql: `SELECT id FROM ${table} WHERE status = ${driver.placeholder}`, params: ["open"] })

    it("flags a full scan of a large table with the index that fixes it, and the suggested index makes it pass", async () => {
      await driver.create("explain_big"); await driver.seed("explain_big", 3000)
      const first = await runExplain({ inspector: driver.inspector, queries: [q("open orders", "explain_big")], minRows: 1000 })
      expect(first.fullScans).toBe(1)
      const finding = first.queries[0]!.findings[0]!
      expect(finding).toMatchObject({ table: "explain_big", access: "full-scan", meaningful: true })
      expect(finding.suggestion!.columns).toEqual(["status"])
      await driver.exec(finding.suggestion!.statement)
      await driver.analyze()
      const second = await runExplain({ inspector: driver.inspector, queries: [q("open orders", "explain_big")], minRows: 1000 })
      expect(second).toMatchObject({ fullScans: 0, notMeaningful: 0 })
      expect(second.queries[0]!.status).toBe("ok")
    })

    it("says a small table's scan is not meaningful, and suggests nothing for it", async () => {
      await driver.create("explain_small"); await driver.seed("explain_small", 20)
      const report = await runExplain({ inspector: driver.inspector, queries: [q("small", "explain_small")], minRows: 1000 })
      expect(report).toMatchObject({ fullScans: 0, notMeaningful: 1 })
      expect(report.queries[0]!.findings[0]).toMatchObject({ meaningful: false, detail: expect.stringContaining("not meaningful") })
      expect(report.queries[0]!.findings[0]!.suggestion).toBeUndefined()
    })

    it("reads only: a write is refused before the database sees it, nothing is analyzed, no row changes, and no value is printed", async () => {
      await driver.create("explain_rw"); await driver.seed("explain_rw", 1500)
      const before = await driver.count("explain_rw"); const seen = driver.statements().length
      const report = await runExplain({ inspector: driver.inspector, queries: [
        { name: "delete", sql: "DELETE FROM explain_rw" }, { name: "update", sql: `UPDATE explain_rw SET status = ${driver.placeholder}`, params: [NEEDLE] },
        { name: "chained", sql: "SELECT 1; DELETE FROM explain_rw" }, { name: "cte write", sql: "WITH d AS (DELETE FROM explain_rw RETURNING id) SELECT * FROM d" },
        { name: "read", sql: `SELECT id FROM explain_rw WHERE owner = ${driver.placeholder}`, params: [NEEDLE] },
      ], minRows: 100 })
      expect(report.refused).toBe(4)
      expect(await driver.count("explain_rw")).toBe(before)
      const sent = driver.statements().slice(seen).join("\n")
      expect(sent).not.toMatch(/analyze/i)
      expect(sent).not.toMatch(/\b(delete|update|insert|drop|create|truncate)\b/i)
      expect(JSON.stringify(report)).not.toContain(NEEDLE)
    })

    it("doctor: every framework index the shipped migrations create exists, and a dropped one is named with a Fix", async () => {
      const names = await driver.inspector.objectNames()
      expect(checkFrameworkIndexes(driver.inspector, names)).toMatchObject({ status: "pass" })
      const victim = [...frameworkIndexNames(driver.migrationDialect).keys()].find((name) => names.has(name))!
      await driver.dropIndex(victim)
      const check = checkFrameworkIndexes(driver.inspector, await driver.inspector.objectNames())
      expect(check).toMatchObject({ status: "fail", detail: expect.stringContaining(victim) })
      expect(check.fix).toBeTruthy()
    })

    it("doctor: reads the settings of the database it is connected to", async () => {
      const settings = await driver.inspector.settings()
      if (driver.migrationDialect === "postgres") expect(settings).toHaveProperty("statement_timeout")
      else if (driver.migrationDialect === "mysql") expect(settings).toHaveProperty("sql_mode")
      else expect(settings).toEqual({})
    })
  })
}

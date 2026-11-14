import pg from "pg"
import { runScenario } from "./operationBoundaryScenario.mjs"

const [url, prefix, mode, failpoint = "", key = "boundary-key"] = process.argv.slice(2)
if (!url || !prefix || !mode) throw new Error("worker requires PostgreSQL URL, table prefix and mode")
const client = new pg.Client({ connectionString: url })
await client.connect()
const numbered = (sql) => { let n = 0; return sql.replace(/\?/g, () => `$${++n}`) }
const db = {
  query: async (sql, params) => (await client.query(numbered(sql), params)).rows,
  run: async (sql, params) => (await client.query(numbered(sql), params)).rowCount ?? 0,
  async transaction(steps, { beforeCommit }) {
    await client.query("BEGIN")
    try {
      let index = 0
      for (const step of steps) {
        const result = await client.query(numbered(step.sql), step.params)
        if (step.expectRows !== undefined && result.rowCount !== step.expectRows) throw new Error("fenced step affected an unexpected number of rows")
        if (index++ === 0) await beforeCommit()
      }
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    }
  },
}
await runScenario({ db, p: prefix, key, failpoint, mode, out: (line) => process.stdout.write(`${line}\n`) })
await client.end()

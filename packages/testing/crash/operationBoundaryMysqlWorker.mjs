import mysql from "mysql2/promise"
import { runScenario } from "./operationBoundaryScenario.mjs"

const [url, prefix, mode, failpoint = "", key = "boundary-key"] = process.argv.slice(2)
if (!url || !prefix || !mode) throw new Error("worker requires MySQL URL, table prefix and mode")
const connection = await mysql.createConnection(url)
const db = {
  query: async (sql, params) => (await connection.query(sql, params))[0],
  run: async (sql, params) => (await connection.query(sql, params))[0].affectedRows ?? 0,
  async transaction(steps, { beforeCommit }) {
    await connection.beginTransaction()
    try {
      let index = 0
      for (const step of steps) {
        const [result] = await connection.query(step.sql, step.params)
        if (step.expectRows !== undefined && result.affectedRows !== step.expectRows) throw new Error("fenced step affected an unexpected number of rows")
        if (index++ === 0) await beforeCommit()
      }
      await connection.commit()
    } catch (error) {
      await connection.rollback().catch(() => undefined)
      throw error
    }
  },
}
await runScenario({ db, p: prefix, key, failpoint, mode, out: (line) => process.stdout.write(`${line}\n`) })
await connection.end()

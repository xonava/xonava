import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { runScenario } from "./operationBoundaryScenario.mjs"

const [persistPath, prefix, mode, failpoint = "", key = "boundary-key"] = process.argv.slice(2)
if (!persistPath || !prefix || !mode) throw new Error("worker requires D1 persistence path, table prefix and mode")
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: "export default { fetch() { return new Response('framework-d1-boundary-worker') } }",
  compatibilityDate: "2025-09-01",
  d1Databases: { DB: "framework-certification" },
  resourcePersistencePath: persistPath,
}))
const d1 = await mf.getD1Database("DB")
const db = {
  query: async (sql, params) => (await d1.prepare(sql).bind(...params).all()).results,
  run: async (sql, params) => (await d1.prepare(sql).bind(...params).run()).meta.changes ?? 0,
  // D1 has no interactive transactions: the unit is one atomic batch, sent after the failpoint.
  async transaction(steps, { beforeCommit }) {
    await beforeCommit()
    await d1.batch(steps.map((step) => d1.prepare(step.sql).bind(...step.params)))
  },
}
await runScenario({ db, p: prefix, key, failpoint, mode, out: (line) => process.stdout.write(`${line}\n`) })
await mf.dispose()

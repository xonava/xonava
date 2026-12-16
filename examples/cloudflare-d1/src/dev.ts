// Runs the bundled Worker on Miniflare with a local D1 database kept in .state/, migrated on start.
import { Miniflare } from "miniflare"
import { migrate } from "./migrate.js"

const port = Number(process.env.PORT ?? 8787)
const mf = new Miniflare({
  modules: true,
  scriptPath: "dist/worker.js",
  compatibilityDate: "2025-09-01",
  d1Databases: { DB: "example-tasks" },
  d1Persist: ".state/d1",
  port,
})
await mf.ready
await migrate(await mf.getD1Database("DB"))
console.log(`listening on http://localhost:${port}`)
process.on("SIGINT", () => void mf.dispose().then(() => process.exit(0)))

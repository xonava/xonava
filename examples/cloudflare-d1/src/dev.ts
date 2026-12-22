// Runs the bundled Worker on Miniflare with a local D1 database kept in .state/, migrated on start.
import { existsSync } from "node:fs"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { migrate } from "./migrate.js"

// Reads .env when there is one (copy .env.example to .env); a variable already set in the shell wins.
if (existsSync(".env")) process.loadEnvFile(".env")

const port = Number(process.env.PORT ?? 8787)
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  scriptPath: "dist/worker.js",
  compatibilityDate: "2025-09-01",
  d1Databases: { DB: "example-tasks" },
  resourcePersistencePath: ".state",
  port,
}))
await mf.ready
await migrate(await mf.getD1Database("DB"))
console.log(`listening on http://localhost:${port}`)
process.on("SIGINT", () => void mf.dispose().then(() => process.exit(0)))

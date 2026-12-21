/**
 * One side of compareReleases: runs the workloads against the packages installed under `root` (argv[2]) and prints one JSON line of
 * median milliseconds per operation. A workload the release cannot run reports its error text instead of a number.
 */
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { performance } from "node:perf_hooks"

const [root, label, rowsText] = process.argv.slice(2)
const rows = Number(rowsText)
const SCHEMA = `bench_${label}`

/** Imports `spec` from the packages installed under `root` (their `exports` are resolved by hand: the worker lives elsewhere). */
async function load(spec) {
  const [name, ...rest] = spec.split("/")
  const packageName = spec.startsWith("@") ? `${name}/${rest.shift()}` : name
  const packageJson = join(root, "node_modules", packageName, "package.json")
  const manifest = JSON.parse(readFileSync(packageJson, "utf8"))
  const subpath = rest.length === 0 ? "." : `./${rest.join("/")}`
  const entry = manifest.exports?.[subpath]
  const pick = (value) => (typeof value === "string" || value === undefined ? value : pick(value.import ?? value.node ?? value.default))
  const target = pick(entry)
  return import(pathToFileURL(join(dirname(packageJson), target ?? manifest.main)).href)
}

const pg = (await load("pg")).default
const { drizzle } = await load("drizzle-orm/node-postgres")
const { getTableColumns } = await load("drizzle-orm")
const adapters = await load("@xonava/adapters/drizzle-pg")
const { createPgFrameworkSchema } = await load("@xonava/adapters/drizzle-pg/schema")
const adaptersRoot = join(root, "node_modules/@xonava/adapters")

const pool = new pg.Pool({ connectionString: process.env.FRAMEWORK_TEST_PG_URL, max: 4 })
await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`)
const migrations = join(adaptersRoot, "migrations/postgres")
for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) await pool.query(readFileSync(join(migrations, file), "utf8").replaceAll("framework_test", SCHEMA))
await pool.query(`CREATE TABLE ${SCHEMA}.bench_items (id text PRIMARY KEY, grp text NOT NULL, seq int NOT NULL, name text NOT NULL, version int NOT NULL DEFAULT 1)`)
await pool.query(`CREATE INDEX ON ${SCHEMA}.bench_items (grp, seq, id)`)
await pool.query(`INSERT INTO ${SCHEMA}.bench_items SELECT 'it-' || lpad(i::text, 9, '0'), 'g' || (i % 100), i, 'nm' || lpad(i::text, 8, '0') FROM generate_series(1, ${rows}) i`)
// Jobs: mostly finished recently, a few thousand due, a few thousand old enough to prune.
await pool.query(`INSERT INTO ${SCHEMA}.jobs (id, job_type, job_version, scope, payload, status, run_at, idempotency_scope, fingerprint, completed_at)
  SELECT 'job-' || lpad(i::text, 9, '0'), 'bench', 1, 'platform', '{}',
    CASE WHEN i % 50 = 0 THEN 'pending' ELSE 'succeeded' END,
    now() - interval '1 hour',
    'bench', 'f',
    CASE WHEN i % 50 = 0 THEN NULL WHEN i % 10 = 1 THEN now() - interval '90 days' ELSE now() - interval '1 day' END
  FROM generate_series(1, ${rows}) i`)
await pool.query("ANALYZE")

const db = drizzle(pool)
const descriptor = { name: "benchItem", primaryKey: "id", fields: { id: { type: "string" }, grp: { type: "string" }, seq: { type: "number" }, name: { type: "string" } } }
const { pgSchema, text, integer } = await load("drizzle-orm/pg-core")
const items = pgSchema(SCHEMA).table("bench_items", { id: text("id").primaryKey(), grp: text("grp").notNull(), seq: integer("seq").notNull(), name: text("name").notNull() })
const provider = adapters.createDrizzlePersistenceProvider({ db, registry: { get: (name) => (name === "benchItem" ? { table: items, columnMap: { id: items.id, grp: items.grp, seq: items.seq, name: items.name } } : undefined) } })
const repository = provider.repository(descriptor)
const schema = createPgFrameworkSchema({ schema: SCHEMA })
const jobStore = adapters.createDrizzleJobStore(adapters.createPgSession(db), {
  jobsTable: schema.jobs, executionsTable: schema.jobExecutions, columnMap: { jobs: getTableColumns(schema.jobs), executions: getTableColumns(schema.jobExecutions) },
})
const { Predicate } = await load("@xonava/core/domain")
const eq = (field, value) => Predicate.eq(field, value)

/** Median milliseconds of one call over `count` calls after a short warm-up. */
async function time(count, call) {
  for (let warm = 0; warm < Math.min(5, count); warm += 1) await call(warm)
  const samples = []
  for (let n = 0; n < count; n += 1) { const start = performance.now(); await call(n); samples.push(performance.now() - start) }
  samples.sort((a, b) => a - b)
  return samples[Math.floor(samples.length / 2)]
}
const report = {}
async function workload(name, count, call) {
  try { report[name] = await time(count, call) } catch (error) { report[name] = `error: ${String(error?.message ?? error).split("\n")[0].slice(0, 80)}` }
}
const pad = (n) => String(n).padStart(9, "0")

await workload("list: offset page 3 of a filtered group", 200, () => repository.findMany({ filter: eq("grp", "g7"), pagination: { kind: "offset", page: 3, pageSize: 25 }, sort: [{ field: "seq", direction: "asc" }] }))
await workload("list: deep offset page (offset 5000)", 100, () => repository.findMany({ pagination: { kind: "offset", page: 201, pageSize: 25 }, sort: [{ field: "seq", direction: "asc" }] }))
await workload("get by id", 500, (n) => repository.findById(`it-${pad(1 + ((n * 7919) % rows))}`))
await workload("update one row", 300, (n) => repository.update(`it-${pad(1 + ((n * 104729) % rows))}`, { name: `renamed-${n}` }))
await workload("dispatch tick: claim 10 due jobs", 50, () => jobStore.claimDue({ limit: 10, workerId: "bench", leaseDurationMs: 60_000, requester: { scope: "system" }, now: new Date() }))
await workload("prune batch: 100 finished jobs", 20, () => jobStore.prune({ completedTtlMs: 30 * 86_400_000, limit: 100 }))
await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
await pool.end()
console.log(JSON.stringify(report))

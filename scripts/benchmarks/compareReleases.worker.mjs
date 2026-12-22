/**
 * One side of compareReleases. Loads the packages installed under `root` (argv[2]) and answers JSON lines on stdin, one JSON line on
 * stdout each:
 *   {"cmd":"round","operations":[...]|null}  re-seeds the tables (so every round starts from identical data), warms up, times each
 *                                            operation and replies {"ok":true,"report":{operation: median ms | "error: ..."},"data":"<fingerprint>"}
 *   {"cmd":"close"}                           drops the schema and exits
 * The first reply, {"ready":true,"server":"<PostgreSQL version>"}, comes once the schema and migrations are in place.
 * A workload the release cannot run reports its error text instead of a number.
 */
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { performance } from "node:perf_hooks"
import { createInterface } from "node:readline"
import { OPERATIONS } from "./operations.mjs"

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

/** Resets both tables to the same deterministic rows (no randomness: every side and every round starts identical) and fingerprints them. */
async function seed() {
  await pool.query(`TRUNCATE ${SCHEMA}.bench_items, ${SCHEMA}.jobs CASCADE`)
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
  const { rows: [fingerprint] } = await pool.query(`SELECT count(*) AS n, md5(string_agg(id || grp || seq::text || name, ',' ORDER BY id)) AS digest FROM ${SCHEMA}.bench_items`)
  const { rows: [jobs] } = await pool.query(`SELECT count(*) FILTER (WHERE status = 'pending') AS pending, count(*) AS n FROM ${SCHEMA}.jobs`)
  return `${fingerprint.n}:${fingerprint.digest}:${jobs.n}:${jobs.pending}`
}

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
const pad = (n) => String(n).padStart(9, "0")

const calls = {
  "list: offset page 3 of a filtered group": () => repository.findMany({ filter: eq("grp", "g7"), pagination: { kind: "offset", page: 3, pageSize: 25 }, sort: [{ field: "seq", direction: "asc" }] }),
  "list: deep offset page (offset 5000)": () => repository.findMany({ pagination: { kind: "offset", page: 201, pageSize: 25 }, sort: [{ field: "seq", direction: "asc" }] }),
  "get by id": (n) => repository.findById(`it-${pad(1 + ((n * 7919) % rows))}`),
  "update one row": (n) => repository.update(`it-${pad(1 + ((n * 104729) % rows))}`, { name: `renamed-${n}` }),
  "dispatch tick: claim 10 due jobs": () => jobStore.claimDue({ limit: 10, workerId: "bench", leaseDurationMs: 60_000, requester: { scope: "system" }, now: new Date() }),
  "prune batch: 100 finished jobs": () => jobStore.prune({ completedTtlMs: 30 * 86_400_000, limit: 100 }),
}
if (OPERATIONS.some((operation) => calls[operation.name] === undefined) || Object.keys(calls).length !== OPERATIONS.length) throw new Error("operations.mjs and the worker's calls disagree")

async function round(only) {
  const data = await seed()
  const report = {}
  for (const { name, count } of OPERATIONS) {
    if (only && !only.includes(name)) continue
    try { report[name] = await time(count, calls[name]) } catch (error) { report[name] = `error: ${String(error?.message ?? error).split("\n")[0].slice(0, 80)}` }
  }
  return { ok: true, report, data }
}

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
const { rows: [{ server }] } = await pool.query("SELECT version() AS server")
send({ ready: true, server })
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line)
  if (command.cmd === "close") break
  send(command.cmd === "round" ? await round(command.operations ?? undefined) : { ok: false, error: `unknown command ${command.cmd}` })
}
await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
await pool.end()

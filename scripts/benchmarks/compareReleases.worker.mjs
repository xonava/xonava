/**
 * One side of compareReleases. Loads the packages installed under `root` (argv[2]) and answers JSON lines on stdin, one JSON line on
 * stdout each:
 *   {"cmd":"round","operations":[...]|null}  re-seeds the tables (so every round starts from identical data), warms up, times each
 *                                            operation and replies {"ok":true,"report":{operation: median ms | "error: ..."},"data":"<fingerprint>"}
 *   {"cmd":"close"}                           drops the schema and exits
 * The first reply, {"ready":true,"server":"<PostgreSQL version>"}, comes once the schema and migrations are in place.
 * A workload the release cannot run reports its error text instead of a number.
 */
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { createInterface } from "node:readline"
import { DOC_FIELDS, createHttpRoutes, loadFrom } from "./httpRoutes.mjs"
import { OPERATIONS } from "./operations.mjs"

const [root, label, rowsText] = process.argv.slice(2)
const rows = Number(rowsText)
const SCHEMA = `bench_${label}`

const load = loadFrom(root)

const pg = (await load("pg")).default
const { drizzle } = await load("drizzle-orm/node-postgres")
const { getTableColumns } = await load("drizzle-orm")
const adapters = await load("@xonava/adapters/drizzle-pg")
const { createPgFrameworkSchema } = await load("@xonava/adapters/drizzle-pg/schema")
const adaptersRoot = join(root, "node_modules/@xonava/adapters")

const pool = new pg.Pool({ connectionString: process.env.FRAMEWORK_TEST_PG_URL, max: 4 })
await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`)
const migrations = join(adaptersRoot, "migrations/postgres")
// From 0.15 the files are in one directory per domain and the package lists them in order; before, their names give the order.
const shipped = (await load("@xonava/adapters/drizzle-pg/schema")).PG_FRAMEWORK_MIGRATIONS
const files = existsSync(join(migrations, `${shipped[0]}.sql`)) ? shipped.map((id) => `${id}.sql`) : readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()
for (const file of files) await pool.query(readFileSync(join(migrations, file), "utf8").replaceAll("framework_test", SCHEMA))
await pool.query(`CREATE TABLE ${SCHEMA}.bench_items (id text PRIMARY KEY, grp text NOT NULL, seq int NOT NULL, name text NOT NULL, version int NOT NULL DEFAULT 1)`)
await pool.query(`CREATE INDEX ON ${SCHEMA}.bench_items (grp, seq, id)`)
await pool.query(`CREATE TABLE ${SCHEMA}.bench_docs (id text PRIMARY KEY, tenant_id text NOT NULL, version int NOT NULL DEFAULT 1, grp text NOT NULL, seq int NOT NULL, name text NOT NULL, secret text NOT NULL, body text NOT NULL)`)
await pool.query(`CREATE INDEX ON ${SCHEMA}.bench_docs (tenant_id, id)`)

let docsSeeded = false
/** Resets both tables to the same deterministic rows (no randomness: every side and every round starts identical) and fingerprints them. */
async function seed() {
  await pool.query(`TRUNCATE ${SCHEMA}.bench_items, ${SCHEMA}.jobs CASCADE`)
  if (!docsSeeded) {
    await pool.query(`INSERT INTO ${SCHEMA}.bench_docs SELECT 'doc-' || lpad(i::text, 9, '0'), 't1', 1, 'g' || (i % 100), i, 'nm' || lpad(i::text, 8, '0'), 'secret-' || lpad(i::text, 8, '0'), repeat('body ' || i::text || ' ', 12) FROM generate_series(1, ${rows}) i`)
    docsSeeded = true
  } else {
    // Only the updates of the previous round changed anything (a version and a name): put those rows back instead of inserting every row again.
    await pool.query(`UPDATE ${SCHEMA}.bench_docs SET version = 1, name = 'nm' || lpad(seq::text, 8, '0') WHERE version <> 1`)
  }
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
  const { rows: [docs] } = await pool.query(`SELECT count(*) AS n, md5(string_agg(id || version::text || name || secret, ',' ORDER BY id)) AS digest FROM ${SCHEMA}.bench_docs`)
  return `${fingerprint.n}:${fingerprint.digest}:${jobs.n}:${jobs.pending}:${docs.n}:${docs.digest}`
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

// The HTTP path: the CRUD handlers over the same PostgreSQL table (shared with the CPU-only run, see httpRoutes.mjs).
const docs = pgSchema(SCHEMA).table("bench_docs", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), version: integer("version").notNull(), grp: text("grp").notNull(), seq: integer("seq").notNull(), name: text("name").notNull(), secret: text("secret").notNull(), body: text("body").notNull() })
const docProvider = adapters.createDrizzlePersistenceProvider({ db, registry: { get: (entity) => (entity === "benchDoc" ? { table: docs, columnMap: Object.fromEntries(DOC_FIELDS.map((field) => [field, docs[field]])) } : undefined) } })
const { plainRoutes, cursorRoutes, abacRoutes } = await createHttpRoutes({
  load, provider: docProvider, idempotencyPort: adapters.createDrizzlePgIdempotencyStore(adapters.createPgSession(db), schema.idempotencyReceipts),
})
const BASE = "https://bench.test"
const detailParams = (id) => ({ params: Promise.resolve({ id }) })
/** Runs one request and returns its body; anything but a 200 is an error, so a release that cannot serve it reports "not comparable". */
async function answer(call) {
  const response = await call()
  const text = await response.text()
  if (response.status !== 200) throw new Error(`HTTP ${response.status} ${text.slice(0, 400)}`)
  return text
}
let deepCursor
/** A cursor deep into the default order, walked once (the data is the same every round). */
async function deepCursorUrl() {
  if (deepCursor === undefined) {
    let url = `${BASE}/docs?limit=100`
    const pages = Math.max(1, Math.min(150, Math.floor(rows / 100) - 2))
    for (let page = 0; page < pages; page += 1) {
      const body = JSON.parse(await answer(() => cursorRoutes.list(new Request(url))))
      const next = body.pageInfo?.endCursor
      if (typeof next !== "string") throw new Error("the list answered without a next cursor")
      url = `${BASE}/docs?limit=100&cursor=${encodeURIComponent(next)}`
    }
    deepCursor = url
  }
  return deepCursor
}
let updateKey = 0
let updateRow = 0
const FEW_FIELDS = "id,grp,seq,name"
const docId = (n, step) => `doc-${pad(1 + ((n * step) % rows))}`

const calls = {
  "list: offset page 3 of a filtered group": () => repository.findMany({ filter: eq("grp", "g7"), pagination: { kind: "offset", page: 3, pageSize: 25 }, sort: [{ field: "seq", direction: "asc" }] }),
  "list: deep offset page (offset 5000)": () => repository.findMany({ pagination: { kind: "offset", page: 201, pageSize: 25 }, sort: [{ field: "seq", direction: "asc" }] }),
  "get by id": (n) => repository.findById(`it-${pad(1 + ((n * 7919) % rows))}`),
  "update one row": (n) => repository.update(`it-${pad(1 + ((n * 104729) % rows))}`, { name: `renamed-${n}` }),
  "http list: default totals, large table": () => answer(() => plainRoutes.list(new Request(`${BASE}/docs?page=3&pageSize=25`))),
  "http list: deep cursor page": () => answer(async () => cursorRoutes.list(new Request(await deepCursorUrl()))),
  "http list: ABAC masked fields": () => answer(() => abacRoutes.list(new Request(`${BASE}/docs?page=3&pageSize=50`))),
  "http list: ABAC masked fields, 4 of 8 fields": () => answer(() => abacRoutes.list(new Request(`${BASE}/docs?page=3&pageSize=50&fields=${FEW_FIELDS}`))),
  "http detail: ABAC masked fields": (n) => answer(() => abacRoutes.detail(new Request(`${BASE}/docs/${docId(n, 7919)}`), { id: docId(n, 7919) })),
  // Every update hits a row nobody changed since the seed (the version precondition holds), the same sequence of rows in every release.
  "http update one row": () => { const id = docId(updateRow += 1, 104729); return answer(() => plainRoutes.update(new Request(`${BASE}/docs/${id}`, { method: "PATCH", headers: { "content-type": "application/json", "idempotency-key": `bench-${(updateKey += 1)}`, "if-match": '"1"' }, body: JSON.stringify({ name: `renamed-${updateRow}` }) }), detailParams(id))) },
  "dispatch tick: claim 10 due jobs": () => jobStore.claimDue({ limit: 10, workerId: "bench", leaseDurationMs: 60_000, requester: { scope: "system" }, now: new Date() }),
  "prune batch: 100 finished jobs": () => jobStore.prune({ completedTtlMs: 30 * 86_400_000, limit: 100 }),
}
if (OPERATIONS.some((operation) => calls[operation.name] === undefined) || Object.keys(calls).length !== OPERATIONS.length) throw new Error("operations.mjs and the worker's calls disagree")

/** One untimed request per HTTP operation, digested: the harness compares both releases' answers before it trusts a ratio. */
const answered = ["http list: default totals, large table", "http list: deep cursor page", "http list: ABAC masked fields", "http list: ABAC masked fields, 4 of 8 fields", "http detail: ABAC masked fields", "http update one row"]
async function answers(only) {
  const out = {}
  for (const name of answered) {
    if (only && !only.includes(name)) continue
    try { out[name] = createHash("sha256").update(await calls[name](0)).digest("hex") } catch (error) { out[name] = `error: ${String(error?.message ?? error).split("\n")[0].slice(0, 400)}` }
  }
  return out
}

async function round(only) {
  const data = await seed()
  updateRow = 0
  const report = {}
  for (const { name, count } of OPERATIONS) {
    if (only && !only.includes(name)) continue
    try { report[name] = await time(count, calls[name]) } catch (error) { report[name] = `error: ${String(error?.message ?? error).split("\n")[0].slice(0, 400)}` }
  }
  // After the timed calls, on the same sequence of calls in every release, so a mutation's answer is the same on both sides too.
  return { ok: true, report, data, answers: await answers(only) }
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

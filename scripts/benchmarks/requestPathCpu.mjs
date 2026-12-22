#!/usr/bin/env node
/**
 * The framework's own CPU per HTTP request, with the database taken out: the CRUD handlers of `compareReleases` over a store that answers from memory.
 * A request through a real database spends nearly all of its time waiting for it, so a saving in the framework cannot show in `bench:compare`
 * (its rows read "no clear change" or "inconclusive"). This run times only what the framework does between the request and the response.
 *
 *   node scripts/benchmarks/requestPathCpu.mjs [--root workspace|<directory with node_modules>] [--iterations 4000] [--rounds 5]
 *
 * `--root` is a directory where `npm install @xonava/core@<version> @xonava/adapters@<version> zod` was run (compareReleases installs one
 * under the system temporary directory). Run it once per release and compare the medians; both runs use the same machine and the same requests.
 * Reported per operation: the median over the rounds of the mean milliseconds per request, and the spread between the fastest and slowest round.
 * A second table times decisions alone (`decisionOperations.mjs`); `--only decisions` skips the requests.
 */
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { performance } from "node:perf_hooks"
import { createDecisionOperations } from "./decisionOperations.mjs"
import { createHttpRoutes, loadFrom } from "./httpRoutes.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const argument = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index === -1 ? fallback : process.argv[index + 1] }
const rootArgument = argument("root", "workspace")
const root = rootArgument === "workspace" ? resolve(here, "../..") : resolve(rootArgument)
const iterations = Number(argument("iterations", 4000))
const rounds = Number(argument("rounds", 5))
if (![iterations, rounds].every((value) => Number.isInteger(value) && value > 0)) { console.error("--iterations and --rounds must be positive integers"); process.exit(2) }

const ROWS = 2000
const pad = (n) => String(n).padStart(9, "0")
const stored = Array.from({ length: ROWS }, (_, i) => ({ id: `doc-${pad(i + 1)}`, tenantId: "t1", version: 1, grp: `g${i % 100}`, seq: i + 1, name: `nm${pad(i + 1)}`, secret: `secret-${pad(i + 1)}`, body: `body ${i} `.repeat(12) }))
const byId = new Map(stored.map((row) => [row.id, row]))
const repository = {
  findMany: async (query) => {
    const paging = query?.pagination
    const size = paging?.pageSize ?? paging?.limit ?? 25
    const start = ((paging?.page ?? 1) - 1) * size
    const pick = (row) => (query?.projection ? Object.fromEntries(query.projection.fields.map((field) => [field, row[field]])) : { ...row })
    return { rows: stored.slice(start, start + size).map(pick), page: paging?.page ?? 1, pageSize: size, ...(paging?.includeTotal ? { rowCount: ROWS } : {}) }
  },
  countUpTo: async () => ROWS,
  findById: async (id) => byId.get(id) ?? null,
  findOneWhere: async () => stored[0],
}
const provider = {
  dialect: "memory", repository: () => repository,
  capabilities: { interactiveTransactions: false, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 },
}
const { plainRoutes, abacRoutes } = await createHttpRoutes({ load: loadFrom(root), provider, idempotencyPort: undefined })
const BASE = "https://bench.test"
const id = (n) => `doc-${pad(1 + (n % 1000))}`
const operations = {
  "list, 25 rows, no field policy": () => plainRoutes.list(new Request(`${BASE}/docs?page=3&pageSize=25`)),
  "list, 50 rows, masked field": () => abacRoutes.list(new Request(`${BASE}/docs?page=3&pageSize=50`)),
  "list, 50 rows, masked field, 4 of 8 fields": () => abacRoutes.list(new Request(`${BASE}/docs?page=3&pageSize=50&fields=id,grp,seq,name`)),
  "detail, masked field": (n) => abacRoutes.detail(new Request(`${BASE}/docs/${id(n)}`), { id: id(n) }),
}
const run = async (call, count) => { for (let n = 0; n < count; n += 1) { const response = await call(n); const text = await response.text(); if (response.status !== 200) throw new Error(`HTTP ${response.status} ${text.slice(0, 200)}`) } }
// Field encryption (0.10): the same page and insert with and without one encrypted, blind-indexed field. The difference is its cost.
const encryptionModule = await loadFrom(root)("@xonava/core/encryption").catch(() => undefined)
if (encryptionModule) {
  const { createFieldEncryption, withFieldEncryption } = encryptionModule
  const material = new Uint8Array(32).fill(7)
  const key = async () => ({ id: "1", material: new Uint8Array(material) })
  const encryption = createFieldEncryption({ keys: { currentKey: key, keyById: key } })
  const entity = { name: "doc", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, secret: { type: "string", encrypted: { blindIndex: { field: "secretIndex" } } }, secretIndex: { type: "string", nullable: true } } }
  const kept = []
  const sealing = withFieldEncryption({ insert: async (row) => { kept.push(row); return row } }, entity, encryption)
  for (const row of stored.slice(0, 50)) await sealing.insert({ id: row.id, tenantId: row.tenantId, name: row.name, secret: row.secret })
  const page = (rows) => ({ findMany: async () => ({ rows: rows.map((row) => ({ ...row })), page: 1, pageSize: rows.length }), insert: async (row) => row })
  const respond = async (value) => Response.json(await value)
  const plain = page(stored.slice(0, 50))
  const sealed = withFieldEncryption(page(kept.slice(0, 50)), entity, encryption)
  operations["repository page, 50 rows, plain"] = () => respond(plain.findMany())
  operations["repository page, 50 rows, 1 encrypted field"] = () => respond(sealed.findMany())
  operations["repository insert, plain"] = () => respond(plain.insert({ id: "a", tenantId: "t1", secret: "s" }))
  operations["repository insert, 1 encrypted field, blind index"] = () => respond(sealed.insert({ id: "a", tenantId: "t1", secret: "s" }))
}

console.log(`root ${rootArgument}, ${iterations} requests per round, ${rounds} rounds, node ${process.version}`)
for (const [name, call] of argument("only") === "decisions" ? [] : Object.entries(operations)) {
  await run(call, 300)
  const perRound = []
  for (let round = 0; round < rounds; round += 1) { const start = performance.now(); await run(call, iterations); perRound.push((performance.now() - start) / iterations) }
  perRound.sort((a, b) => a - b)
  console.log(`${name.padEnd(46)} median ${perRound[Math.floor(perRound.length / 2)].toFixed(3)} ms/request  (fastest ${perRound[0].toFixed(3)}, slowest ${perRound.at(-1).toFixed(3)})`)
}
// A cold operation consumes inputs that must never have been used before, so it takes no warm-up.
for (const [name, { call, count, cold }] of Object.entries(await createDecisionOperations(loadFrom(root)))) {
  if (!cold) for (let n = 0; n < Math.min(count, 100); n += 1) call()
  const perRound = []
  for (let round = 0; round < rounds; round += 1) { const start = performance.now(); for (let n = 0; n < count; n += 1) call(); perRound.push((performance.now() - start) / count) }
  perRound.sort((a, b) => a - b)
  console.log(`${name.padEnd(48)} median ${perRound[Math.floor(perRound.length / 2)].toFixed(4)} ms  (fastest ${perRound[0].toFixed(4)}, slowest ${perRound.at(-1).toFixed(4)})`)
}

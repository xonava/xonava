import pg from "pg"
import mysql from "mysql2/promise"
import { afterAll, describe, test } from "vitest"
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres"
import { drizzle as drizzleMySql } from "drizzle-orm/mysql2"
import { integer, jsonb, pgSchema, text } from "drizzle-orm/pg-core"
import { int as mysqlInt, json, mysqlTable, text as mysqlText, varchar } from "drizzle-orm/mysql-core"
import { bindAbacSecurityDigest, Predicate, type NormalizedAbacPolicy } from "@xonava/core/domain"
import { defineEntity, type CompiledEntityDefinition } from "@xonava/core/entity"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { InMemoryCacheAdapter } from "../../adapters/src/cache/inMemoryCacheAdapter.js"
import { CRUD } from "../../adapters/src/http/crud.js"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../adapters/src/http/__tests__/canonicalRequest.js"
import { mysqlCertificationUrl } from "../integration/mysql/database.js"
import { pgCertificationUrl } from "../integration/pg/database.js"

/**
 * Projection pushdown on an ABAC list (docs/spec/query.md, "Projection pushdown under ABAC"): an audit-log-style table whose rows
 * carry large JSON columns (`old_value`, `new_value` ~6 KB each, `metadata` ~1 KB) and a wide `message`, read through the real CRUD
 * list handler under an ABAC bundle that masks `message` for one action. The admin table asks for the five narrow columns only.
 * "full" is today's read (every column, trimmed after); "pushdown" is `list: { abacProjection: "pushdown" }`. Same handler, same
 * bundle, same request, byte-identical responses (asserted before any timing). Fixed iteration counts, medians, like the gate.
 *
 * Run: FRAMEWORK_TEST_PG_URL=... FRAMEWORK_TEST_MYSQL_URL=... npm run bench:abac-pushdown -w @xonava/testing
 */
interface AuditRow { id: string; tenantId: string; version: number; actor: string; action: string; resource: string; seq: number; message: string; metadata: unknown; oldValue: unknown; newValue: unknown }
const descriptor: EntityDescriptor<AuditRow> = {
  name: "bench_audit_log", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: {
    id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" }, actor: { type: "string" }, action: { type: "string" }, resource: { type: "string" }, seq: { type: "number" },
    message: { type: "string" }, metadata: { type: "json" }, oldValue: { type: "json" }, newValue: { type: "json" },
  },
}
/** Rows and the size of each of the two large JSON columns; override with BENCH_ROWS and BENCH_BLOB_BYTES. */
const ROWS = Number(process.env.BENCH_ROWS ?? 10_000)
const BLOB_BYTES = Number(process.env.BENCH_BLOB_BYTES ?? 6000)
const PAGE = 50
const ITERATIONS = 150
const BENCH_OPTIONS = { time: 0, warmupTime: 0, warmupIterations: 15, iterations: ITERATIONS } as const
const FIELDS = "id,actor,action,resource,seq"
const columns = ["id", "tenantId", "version", "actor", "action", "resource", "seq", "message", "metadata", "oldValue", "newValue"] as const

let seedState = 12345
const rand = () => { seedState = (Math.imul(seedState, 1103515245) + 12345) >>> 0; return seedState / 0x1_0000_0000 }
/** Incompressible text of about `bytes` characters, so out-of-line storage cannot hide the read behind compression. */
const noise = (bytes: number) => Array.from({ length: Math.ceil(bytes / 8) }, () => Math.floor(rand() * 0xffffffff).toString(16).padStart(8, "0")).join("").slice(0, bytes)
const auditRow = (index: number): AuditRow => ({
  id: `a${String(index).padStart(6, "0")}`, tenantId: "t1", version: 1, actor: `user-${index % 40}`, action: ["create", "update", "delete", "login"][index % 4]!, resource: `doc-${index % 500}`, seq: index,
  message: noise(300), metadata: { ip: `10.0.${index % 255}.${index % 200}`, trace: noise(900) }, oldValue: { blob: noise(BLOB_BYTES) }, newValue: { blob: noise(BLOB_BYTES) },
})

const conditions = { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } }
const grants = { filter: [...columns], search: [...columns], sort: [...columns] }
const policy = (id: string, priority: number, when: NormalizedAbacPolicy["compiledConditions"], fieldAccess?: NormalizedAbacPolicy["payload"]["fieldAccess"]): NormalizedAbacPolicy => ({
  source: { policyId: id, scopeType: "tenant_default" }, moduleKey: "bench.audit", effect: "allow", priority, payload: { actions: ["read"], capabilities: [], conditions, ...(fieldAccess ? { fieldAccess } : {}) }, compiledConditions: when,
})
const allowed = Object.fromEntries(columns.map((column) => [column, "allow" as const]))
const bundle = () => bindAbacSecurityDigest({
  mode: "tenant", moduleKey: "bench.audit", context: {}, defaultEffect: "deny", fieldCatalog: {},
  policies: [policy("rows", 1000, Predicate.alwaysTrue()), policy("grants", 5, Predicate.alwaysTrue(), { query: grants }), policy("mask-delete-message", 10, Predicate.eq("action", "delete"), { read: { ...allowed, message: "mask" } })],
})

function app(provider: PersistenceProvider, mode: "pushdown" | "full") {
  const definition: CompiledEntityDefinition<any, any, any, any, any, any, any> = defineEntity({
    moduleKey: "bench.audit", routes: { create: false, update: false, delete: false }, cache: false, audit: false, validation: {},
    entity: descriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    filterableColumns: ["id", "actor", "action", "seq"], sortableColumns: ["id", "seq"], listDefaults: { sortColumn: "seq", sortDesc: true },
    ...(mode === "pushdown" ? { list: { abacProjection: "pushdown" } } : {}),
  } as never)
  return CRUD(definition, {
    adapterDeps: { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: ({ moduleKey }: { moduleKey: string }) => allowAllModuleFacts({ moduleKey }), resolveAbacBundle: () => bundle() } as never,
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "t1" }), "bench.audit"),
    scope: { scope: "tenant" }, createPersistence: () => provider, getCacheAdapter: () => Promise.resolve(new InMemoryCacheAdapter()),
    resources: [definition], runtimeCapabilities: { deferredExecution: false, cache: false },
  } as never)
}

const queryFor = (page: number) => `https://bench.test/audit?fields=${FIELDS}&pageSize=${PAGE}&page=${page}`

async function define(label: string, provider: PersistenceProvider): Promise<void> {
  const full = app(provider, "full")
  const pushed = app(provider, "pushdown")
  const request = (page: number) => new Request(queryFor(page))
  // Byte-identical responses before any timing: a benchmark of a path that answers differently would measure nothing.
  for (const page of [1, 2, 7]) {
    const expected = await (await full.list(request(page))).text()
    const actual = await (await pushed.list(request(page))).text()
    if (expected !== actual || !expected.includes('"rows"')) throw new Error(`${label}: pushdown answers differently from a full read on page ${page}`)
  }
  const page = { value: 0 }
  const next = () => { page.value = (page.value % Math.min(150, Math.floor(ROWS / PAGE) - 1)) + 1; return request(page.value) }
  describe(`${label}: audit-log list, ${ROWS} rows x 2 JSON columns of ${BLOB_BYTES} bytes, page of ${PAGE}, fields=${FIELDS}`, () => {
    test("full read (default)", { timeout: 300_000 }, async ({ bench }) => { await bench("full read", () => full.list(next()).then((response) => response.text())).run(BENCH_OPTIONS) })
    test("pushdown", { timeout: 300_000 }, async ({ bench }) => { await bench("pushdown", () => pushed.list(next()).then((response) => response.text())).run(BENCH_OPTIONS) })
  })
}

const SCHEMA = "abac_pushdown_bench"
describe("PostgreSQL", async () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  const table = pgSchema(SCHEMA).table("bench_audit_log", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), version: integer("version").notNull(), actor: text("actor").notNull(), action: text("action").notNull(), resource: text("resource").notNull(), seq: integer("seq").notNull(), message: text("message").notNull(), metadata: jsonb("metadata"), oldValue: jsonb("old_value"), newValue: jsonb("new_value") })
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await pool.query(`CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.bench_audit_log(id text primary key, tenant_id text not null, version int not null, actor text not null, action text not null, resource text not null, seq int not null, message text not null, metadata jsonb, old_value jsonb, new_value jsonb); CREATE INDEX ON ${SCHEMA}.bench_audit_log(tenant_id, seq)`)
  for (let start = 0; start < ROWS; start += 500) {
    const values: unknown[] = []
    const tuples = Array.from({ length: Math.min(500, ROWS - start) }, (_, offset) => {
      const row = auditRow(start + offset)
      values.push(row.id, row.tenantId, row.version, row.actor, row.action, row.resource, row.seq, row.message, JSON.stringify(row.metadata), JSON.stringify(row.oldValue), JSON.stringify(row.newValue))
      return `(${Array.from({ length: 11 }, (_, column) => `$${offset * 11 + column + 1}`).join(",")})`
    })
    await pool.query(`INSERT INTO ${SCHEMA}.bench_audit_log VALUES ${tuples.join(",")}`, values)
  }
  await pool.query(`ANALYZE ${SCHEMA}.bench_audit_log`)
  const registry = { get: (name: string) => name === descriptor.name ? { table, columnMap: { id: table.id, tenantId: table.tenantId, version: table.version, actor: table.actor, action: table.action, resource: table.resource, seq: table.seq, message: table.message, metadata: table.metadata, oldValue: table.oldValue, newValue: table.newValue } } : undefined }
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  await define("PostgreSQL", createDrizzlePersistenceProvider({ db: drizzlePg(pool), registry: registry as never }))
})

describe("MySQL", async () => {
  const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 4 })
  const table = mysqlTable("bench_audit_log", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), version: mysqlInt("version").notNull(), actor: varchar("actor", { length: 100 }).notNull(), action: varchar("action", { length: 100 }).notNull(), resource: varchar("resource", { length: 100 }).notNull(), seq: mysqlInt("seq").notNull(), message: mysqlText("message").notNull(), metadata: json("metadata"), oldValue: json("old_value"), newValue: json("new_value") })
  await pool.query("DROP TABLE IF EXISTS bench_audit_log")
  await pool.query("CREATE TABLE bench_audit_log (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, version INT NOT NULL, actor VARCHAR(100) NOT NULL, action VARCHAR(100) NOT NULL, resource VARCHAR(100) NOT NULL, seq INT NOT NULL, message TEXT NOT NULL, metadata JSON, old_value JSON, new_value JSON, KEY (tenant_id, seq)) ENGINE=InnoDB")
  for (let start = 0; start < ROWS; start += 200) {
    const values: unknown[] = []
    const tuples = Array.from({ length: Math.min(200, ROWS - start) }, (_, offset) => {
      const row = auditRow(start + offset)
      values.push(row.id, row.tenantId, row.version, row.actor, row.action, row.resource, row.seq, row.message, JSON.stringify(row.metadata), JSON.stringify(row.oldValue), JSON.stringify(row.newValue))
      return `(${Array.from({ length: 11 }, () => "?").join(",")})`
    })
    await pool.query(`INSERT INTO bench_audit_log VALUES ${tuples.join(",")}`, values)
  }
  await pool.query("ANALYZE TABLE bench_audit_log")
  const registry = new DrizzleMySqlEntityRegistry().register(descriptor, table, { id: table.id, tenantId: table.tenantId, version: table.version, actor: table.actor, action: table.action, resource: table.resource, seq: table.seq, message: table.message, metadata: table.metadata, oldValue: table.oldValue, newValue: table.newValue })
  afterAll(async () => { await pool.query("DROP TABLE IF EXISTS bench_audit_log"); await pool.end() })
  await define("MySQL", createDrizzleMySqlPersistenceProvider({ db: drizzleMySql(pool) as unknown as MySqlDatabaseLike, registry }))
})

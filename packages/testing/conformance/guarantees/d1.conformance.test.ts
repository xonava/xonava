import { afterAll, beforeAll, describe, expect, it as vitestIt } from "vitest"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { drizzle } from "drizzle-orm/d1"
import { integer, numeric, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import {
  D1_IDEMPOTENCY_ASSERTION_CAPABILITY, DrizzleEntityRegistry, assertD1FrameworkSchemaVersion, createDrizzleD1IdempotencyStore, createDrizzlePersistenceProvider,
  type DrizzleD1Command,
} from "@xonava/adapters/drizzle-d1"
import { Predicate } from "@xonava/core/domain"
import type { OutboxRecord } from "@xonava/core/events"
import type { AtomicBatchItem, AtomicBatchPlan, AtomicBatchResult, PersistenceProvider, TenantScopedAtomicBatchCommandEncoder } from "@xonava/core/persistence"
import { openShippedD1Database, type D1Fixture } from "../../integration/d1/database.js"
import { pushdownEntity, type PredicatePushdownDriver, type PushdownColumn } from "./predicatePushdown.js"
import { BEYOND_2_53_VECTORS, BEYOND_INT64_VECTORS, NON_FINITE_VECTORS, NOT_SCALAR_VECTORS, beyondSafeInteger, hasNul, infinite, nonFinite, outsideDecimal15x4, outsideInt32, outsideInt64, rule } from "./pushdownStorability.js"
import { ConformanceEvidenceTracker } from "../../src/conformance/guaranteeEvidence.js"
import {
  assertRunsBuiltAdapter, auditRecordFor, guaranteeRecordEntity, loadAdapterBuild, observeAppliedMigrations, outboxRecordFor, registerGuaranteeScenarios,
  type AtomicWork, type GuaranteeDriver, type Observed,
} from "./adapterGuarantees.js"

assertRunsBuiltAdapter()

// The shipped migrations are applied, as shipped, to a fresh local D1 database. The business, audit, outbox, idempotency,
// assertion and generation tables are deployment-owned (the framework migrations do not create them), so the suite creates
// them beside the framework tables in their documented shapes, including the ownership-fence trigger the adapter verifies.
const records = sqliteTable("guarantee_records", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), status: text("status").notNull(), version: integer("version").notNull() })
const audit = sqliteTable("guarantee_audit", {
  id: text("id").primaryKey(), createdAt: integer("created_at", { mode: "timestamp_ms" }), tenantId: text("tenant_id"), action: text("action").notNull(), resourceType: text("resource_type"), resourceId: text("resource_id"),
  actorId: text("actor_id"), actorType: text("actor_type"), impersonatedByAdminId: text("impersonated_by_admin_id"), oldValue: text("old_value"), newValue: text("new_value"), metadata: text("metadata"),
})
const outbox = sqliteTable("guarantee_outbox", {
  id: text("id").primaryKey(), type: text("type"), payload: text("payload"), idempotencyScope: text("idempotency_scope").notNull(), idempotencyKey: text("idempotency_key").notNull(), eventFingerprint: text("event_fingerprint").notNull(), provenance: text("provenance"),
}, (table) => [uniqueIndex("guarantee_outbox_identity").on(table.idempotencyScope, table.idempotencyKey)])
const idempotency = sqliteTable("guarantee_idempotency", {
  id: text("id").primaryKey(), scope: text("scope"), key: text("key"), fingerprint: text("fingerprint"), token: text("token"), status: text("status"),
  result: text("result"), resourceEntity: text("resource_entity"), resourceId: text("resource_id"), resourceVersion: text("resource_version"),
  pendingInvalidations: text("pending_invalidations"), finalizerClaimOwner: text("finalizer_claim_owner"), finalizerClaimToken: text("finalizer_claim_token"),
  finalizerClaimExpiresAt: integer("finalizer_claim_expires_at"), createdAt: integer("created_at"), completedAt: integer("completed_at"),
})
const assertions = Object.assign(sqliteTable("guarantee_assertions", {
  scope: text("scope"), key: text("key"), fingerprint: text("fingerprint"), token: text("token"),
  expectedAffectedRows: integer("expected_affected_rows"), actualAffectedRows: integer("actual_affected_rows"),
}), { idempotencyAssertionCapability: D1_IDEMPOTENCY_ASSERTION_CAPABILITY })
const generations = sqliteTable("guarantee_tag_generations", { tag: text("tag").primaryKey(), generation: integer("generation").notNull() })

// The business table of the predicate pushdown scenarios. SQLite has no 128-bit or fixed-scale types: DECIMAL is NUMERIC affinity,
// INTEGER holds 64 bits but D1 returns numbers (so integers past 2^53 do not survive the binding), and there is one temporal
// representation, epoch milliseconds.
const pushdownRows = sqliteTable("pushdown_rows", {
  id: integer("id").primaryKey(), t: text("t").notNull(), tn: text("tn"), i: integer("i"), bi: integer("bi"), dec: numeric("dec"), dbl: real("dbl"),
  b: integer("b", { mode: "boolean" }), ts: integer("ts", { mode: "timestamp_ms" }),
})
const PUSHDOWN_COLUMNS: readonly PushdownColumn[] = ["t", "tn", "i", "bi", "dec", "dbl", "b", "ts"]
const pushdown = pushdownEntity(PUSHDOWN_COLUMNS)

const APP_DDL = [
  "CREATE TABLE pushdown_rows (id INTEGER PRIMARY KEY, t TEXT NOT NULL, tn TEXT, i INTEGER, bi INTEGER, dec NUMERIC, dbl REAL, b INTEGER, ts INTEGER)",
  "CREATE TABLE guarantee_records (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL)",
  "CREATE TABLE guarantee_audit (id TEXT PRIMARY KEY, created_at INTEGER, tenant_id TEXT, action TEXT NOT NULL, resource_type TEXT, resource_id TEXT, actor_id TEXT, actor_type TEXT, impersonated_by_admin_id TEXT, old_value TEXT, new_value TEXT, metadata TEXT)",
  "CREATE TABLE guarantee_outbox (id TEXT PRIMARY KEY, type TEXT, payload TEXT, idempotency_scope TEXT NOT NULL, idempotency_key TEXT NOT NULL, event_fingerprint TEXT NOT NULL, provenance TEXT, UNIQUE (idempotency_scope, idempotency_key))",
  "CREATE TABLE guarantee_idempotency (id TEXT PRIMARY KEY, scope TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, token TEXT NOT NULL, status TEXT NOT NULL, result TEXT, resource_entity TEXT, resource_id TEXT, resource_version TEXT, pending_invalidations TEXT, finalizer_claim_owner TEXT, finalizer_claim_token TEXT, finalizer_claim_expires_at INTEGER, created_at INTEGER NOT NULL, completed_at INTEGER, UNIQUE (scope, key))",
  "CREATE TABLE guarantee_assertions (scope TEXT, key TEXT, fingerprint TEXT, token TEXT, expected_affected_rows INTEGER, actual_affected_rows INTEGER, CHECK (expected_affected_rows IS NULL OR expected_affected_rows = actual_affected_rows))",
  "CREATE TRIGGER guarantee_ownership_fence BEFORE INSERT ON guarantee_assertions WHEN NEW.expected_affected_rows IS NULL AND NOT EXISTS (SELECT 1 FROM guarantee_idempotency WHERE scope = NEW.scope AND key = NEW.key AND fingerprint = NEW.fingerprint AND token = NEW.token AND status = 'in-progress') BEGIN SELECT RAISE(ABORT, 'idempotency ownership lost'); END",
  "CREATE TABLE guarantee_tag_generations (tag TEXT PRIMARY KEY, generation INTEGER NOT NULL)",
]
const guarantees = ["transaction.atomicBatch", "persistence.conditionalVersionedMutation", "persistence.conditionalAuthorizedMutation", "idempotency.atomicCommitReceipt", "audit.atomic", "outbox.atomic", "cacheGeneration.atomic", "predicate.pushdownEquivalence"] as const

type AtomicProvider = PersistenceProvider & {
  executeAtomicBatch(plan: AtomicBatchPlan<DrizzleD1Command>): Promise<AtomicBatchResult>
  createTenantScopedCommandEncoder(tenantId: string): TenantScopedAtomicBatchCommandEncoder<DrizzleD1Command>
}

let fixture: D1Fixture
let provider: AtomicProvider
let pushdownRepository: PredicatePushdownDriver["repository"]
let store: ReturnType<typeof createDrizzleD1IdempotencyStore<unknown>>
const all = async <T>(sql: string, ...params: unknown[]) => ((await fixture.db.prepare(sql).bind(...params).all()).results ?? []) as T[]
const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }

// The providers exist only after the database does, so the driver reaches them lazily.
const lazy = <T extends object>(get: () => T): T => new Proxy({} as T, { get: (_target, property) => { const value = (get() as Record<PropertyKey, unknown>)[property]; return typeof value === "function" ? value.bind(get()) : value } })

const driver: GuaranteeDriver = {
  label: "d1",
  mechanism: "atomic-batch",
  invalidationRoute: "in-unit",
  receiptObligations: false,
  provider: lazy(() => provider),
  idempotency: lazy(() => store),
  pushdown: {
    repository: lazy(() => pushdownRepository),
    columns: PUSHDOWN_COLUMNS,
    encode: (column, value) => {
      if (column === "dec") {
        // NUMERIC affinity keeps a string that is not a number as TEXT, which SQLite orders above every number: not a decimal.
        if (typeof value === "number" && !Number.isFinite(value)) throw new Error("SQLite NUMERIC holds finite numbers; NaN and Infinity would be stored as text")
        return String(value)
      }
      if (column === "bi" && typeof value === "bigint") {
        if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("D1 returns integers as JavaScript numbers; beyond 2^53 they are not exact")
        return Number(value)
      }
      return value
    },
    async clear() { await run("DELETE FROM pushdown_rows") },
    unstorable: [
      // The binding is JSON: NaN and the infinities arrive as NULL.
      rule("dbl", "the D1 binding turns NaN and the infinities into NULL", nonFinite),
      rule("dec", "NUMERIC affinity would keep NaN and the infinities as TEXT", nonFinite),
      rule("bi", "D1 returns integers as JavaScript numbers, exact only up to 2^53", beyondSafeInteger),
    ],
    unstorableVectors: [...NOT_SCALAR_VECTORS, ...BEYOND_INT64_VECTORS, ...NON_FINITE_VECTORS, ...BEYOND_2_53_VECTORS],
  },
  async reset() { for (const table of ["guarantee_records", "guarantee_audit", "guarantee_outbox", "guarantee_idempotency", "guarantee_assertions", "guarantee_tag_generations"]) await run(`DELETE FROM ${table}`) },
  async atomically(work: AtomicWork) {
    const items: AtomicBatchItem<DrizzleD1Command>[] = []
    const command = (tenantId: string, body: Record<string, unknown>) => items.push({ kind: "command", command: provider.createTenantScopedCommandEncoder(tenantId).encode({ entity: "GuaranteeRecord", ...body } as never) })
    if (work.update) {
      const filter = work.update.requireStatus === undefined ? Predicate.eq("id", work.update.id) : Predicate.and(Predicate.eq("id", work.update.id), Predicate.eq("status", work.update.requireStatus))
      // A versioned update with an expectedVersion carries an expected row count of one: zero rows aborts the whole batch.
      command(work.update.tenantId, { kind: "update", filter, values: { name: work.update.name }, expectedVersion: work.update.expectedVersion })
    }
    if (work.audit) items.push({ kind: "audit", record: auditRecordFor(work.audit.id, work.audit.resourceId, "tenant-a") })
    if (work.outbox) items.push({ kind: "outbox", record: outboxRecordFor(work.outbox.id, work.outbox.key, work.outbox.n) })
    if (work.receipt) items.push(store.createCommitBatchItem(work.receipt) as AtomicBatchItem<DrizzleD1Command>)
    if (work.invalidate) items.push({ kind: "cache-generation", tag: work.invalidate })
    if (work.insert) command(work.insert.tenantId, { kind: "insert", values: { id: work.insert.id, name: work.insert.name, status: "open" } })
    expect(work.fail === "throw", "an atomic batch has no application code to throw from").toBe(false)
    await provider.executeAtomicBatch({ items })
  },
  async observe(): Promise<Observed> {
    const observed: Observed = { records: {}, audit: [], outbox: [], receipts: [], generations: {} }
    for (const row of await all<{ id: string; tenant_id: string; name: string; status: string; version: number }>("SELECT * FROM guarantee_records ORDER BY id")) observed.records[row.id] = { tenantId: row.tenant_id, name: row.name, status: row.status, version: Number(row.version) }
    observed.audit = (await all<{ id: string }>("SELECT id FROM guarantee_audit ORDER BY id")).map(row => row.id)
    observed.outbox = (await all<{ id: string }>("SELECT id FROM guarantee_outbox ORDER BY id")).map(row => row.id)
    observed.receipts = (await all<{ scope: string; key: string; status: string; pending: number }>("SELECT scope, key, status, pending_invalidations IS NOT NULL AS pending FROM guarantee_idempotency ORDER BY scope, key")).map(row => ({ scope: row.scope, key: row.key, status: row.status, pendingInvalidations: Number(row.pending) === 1 }))
    for (const row of await all<{ tag: string; generation: number }>("SELECT tag, generation FROM guarantee_tag_generations ORDER BY tag")) observed.generations[row.tag] = Number(row.generation)
    return observed
  },
  async tamper({ id, set }) {
    if (set.status !== undefined) await run("UPDATE guarantee_records SET status = ? WHERE id = ?", set.status, id)
    if (set.bumpVersion) await run("UPDATE guarantee_records SET version = version + 1 WHERE id = ?", id)
  },
  // The generation advance is a batch item here: nothing is left for a finalizer.
  async settleInvalidations() { return [] },
}

// A dry registration learns which test exercises which guarantee; the real one below runs them through the tracker.
const { coverage } = registerGuaranteeScenarios(() => undefined, driver)
const evidence = new ConformanceEvidenceTracker({ adapter: "d1", suite: "f2-d1-conformance", sourceFile: fileURLToPath(import.meta.url), guarantees, coverage })
const it = evidence.wrap(vitestIt)

describe("D1 guarantee conformance through the adapter", () => {
  beforeAll(async () => {
    fixture = await openShippedD1Database()
    for (const statement of APP_DDL) await fixture.db.exec(statement)
    const db = drizzle(fixture.db as never)
    const registry = new DrizzleEntityRegistry().register(guaranteeRecordEntity as never, records, { id: records.id, tenantId: records.tenantId, name: records.name, status: records.status, version: records.version })
    provider = createDrizzlePersistenceProvider({
      db, registry, auditTable: audit, outboxTable: outbox, idempotencyTable: idempotency, idempotencyAssertionTable: assertions, mutationAssertionTable: assertions, tagGenerationTable: generations,
      mapOutboxRecord: (record: OutboxRecord) => ({ type: record.type, payload: JSON.stringify(record.payload) }),
    } as never) as AtomicProvider
    registry.register(pushdown as never, pushdownRows, { id: pushdownRows.id, t: pushdownRows.t, tn: pushdownRows.tn, i: pushdownRows.i, bi: pushdownRows.bi, dec: pushdownRows.dec, dbl: pushdownRows.dbl, b: pushdownRows.b, ts: pushdownRows.ts })
    pushdownRepository = provider.repository(pushdown) as PredicatePushdownDriver["repository"]
    store = createDrizzleD1IdempotencyStore<unknown>(db as never, idempotency)
  })

  registerGuaranteeScenarios(it, driver)
})

// D1 does not expose sqlite_version(), so the engine is identified by the local D1 emulator that ran the suite.
const miniflareVersion: string = createRequire(import.meta.url)("miniflare/package.json").version
afterAll(({}, suite) => evidence.finish(suite, async () => {
  try {
    const migration = await observeAppliedMigrations({
      database: "d1",
      source: "xonava_schema_version",
      ledgerIds: (await all<{ migration_id: string }>("SELECT migration_id FROM xonava_schema_version")).map(row => String(row.migration_id)),
      // The adapter's own startup check, with every migration its build names required.
      adapterAccepts: () => assertD1FrameworkSchemaVersion(fixture.db as never),
    })
    return { engine: "d1 (miniflare, local emulator)", version: miniflareVersion, migration, adapterBuild: await loadAdapterBuild("drizzle-d1") }
  } finally {
    await fixture?.close()
  }
}))

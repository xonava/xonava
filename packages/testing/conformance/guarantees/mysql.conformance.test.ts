import { afterAll, beforeAll, describe, expect, it as vitestIt } from "vitest"
import { fileURLToPath } from "node:url"
import mysql from "mysql2/promise"
import type { RowDataPacket } from "mysql2/promise"
import { bigint, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { drizzle } from "drizzle-orm/mysql2"
import {
  DrizzleMySqlEntityRegistry, assertMySqlFrameworkSchemaVersion, createDrizzleMySqlAuditSinkFactory, createDrizzleMySqlIdempotencyStore, createDrizzleMySqlOutboxSinkFactory,
  createDrizzleMySqlPersistenceProvider, createMySqlTagGenerationStore, type MySqlDatabaseLike,
} from "@xonava/adapters/drizzle-mysql"
import { xonavaAudit, xonavaCacheGenerations, xonavaIdempotency, xonavaOutbox } from "@xonava/adapters/drizzle-mysql/schema"
import { createTenantScopedPersistenceProvider } from "@xonava/core/persistence"
import { Predicate } from "@xonava/core/domain"
import { mysqlCertificationUrl } from "../../integration/mysql/database.js"
import { applyShippedMySqlMigrations } from "../../integration/mysql/frameworkMigrations.js"
import { mapNestedOutboxRecord } from "../../integration/shared/nestedDurableEffects.js"
import { ConformanceEvidenceTracker } from "../../src/conformance/guaranteeEvidence.js"
import {
  assertRunsBuiltAdapter, auditRecordFor, guaranteeRecordEntity, loadAdapterBuild, observeAppliedMigrations, outboxRecordFor, registerGuaranteeScenarios,
  type AtomicWork, type GuaranteeDriver, type Observed,
} from "./adapterGuarantees.js"

assertRunsBuiltAdapter()

// The shipped migrations are applied, as shipped, to a database of their own. The audit, outbox, idempotency and cache
// generation tables come from them, mapped with the adapter's own Drizzle definitions (@xonava/adapters/drizzle-mysql/schema).
// Only the business table is deployment-owned and created here.
const DATABASE = "xonava_guarantees_mysql"
const records = mysqlTable("guarantee_records", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), name: varchar("name", { length: 255 }).notNull(), status: varchar("status", { length: 30 }).notNull(), version: bigint("version", { mode: "number" }).notNull() })
const BUSINESS_DDL = "CREATE TABLE guarantee_records (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL, status VARCHAR(30) NOT NULL, version BIGINT NOT NULL) ENGINE=InnoDB"
const guarantees = ["transaction.interactive", "persistence.conditionalVersionedMutation", "persistence.conditionalAuthorizedMutation", "idempotency.atomicCommitReceipt", "audit.atomic", "outbox.atomic", "cacheGeneration.atomic"] as const

const databaseUrl = () => { const url = new URL(mysqlCertificationUrl()); url.pathname = `/${DATABASE}`; return url.toString() }
const pool = mysql.createPool({ uri: databaseUrl(), connectionLimit: 24 })
const db = drizzle(pool) as unknown as MySqlDatabaseLike
const registry = new DrizzleMySqlEntityRegistry().register(guaranteeRecordEntity, records, { id: records.id, tenantId: records.tenantId, name: records.name, status: records.status, version: records.version })
const provider = createDrizzleMySqlPersistenceProvider({ db, registry })
const store = createDrizzleMySqlIdempotencyStore<unknown>(db, xonavaIdempotency)
const auditFactory = createDrizzleMySqlAuditSinkFactory(xonavaAudit)
const outboxFactory = createDrizzleMySqlOutboxSinkFactory(xonavaOutbox, mapNestedOutboxRecord)
const tags = createMySqlTagGenerationStore(pool, "cache_generations")
void xonavaCacheGenerations

const rows = async <T>(sql: string) => (await pool.query<RowDataPacket[]>(sql))[0] as unknown as T[]

const driver: GuaranteeDriver = {
  label: "mysql",
  mechanism: "interactive-transaction",
  // The generation advance runs on the business transaction's session (joinTransaction), as on PostgreSQL. The invalidation
  // obligation route is proven by the receipt-obligation scenarios below, which settle the obligations through claim-fenced finalizers.
  invalidationRoute: "in-unit",
  receiptObligations: true,
  provider,
  idempotency: store,
  async reset() { for (const table of ["guarantee_records", "audit", "outbox", "idempotency", "cache_generations"]) await pool.query(`DELETE FROM \`${table}\``) },
  async atomically(work: AtomicWork) {
    await provider.runInTransaction(async (scoped) => {
      if (work.update) {
        const tenant = createTenantScopedPersistenceProvider(scoped, work.update.tenantId).repository(guaranteeRecordEntity)
        const options = { optimisticConcurrency: { expectedVersion: work.update.expectedVersion } }
        if (work.update.requireStatus === undefined) await tenant.update(work.update.id, { name: work.update.name }, options)
        else {
          const { updatedCount } = await tenant.updateOneWhere!(Predicate.and(Predicate.eq("id", work.update.id), Predicate.eq("status", work.update.requireStatus)), { name: work.update.name }, options)
          expect(updatedCount).toBe(1)
        }
      }
      if (work.audit) await auditFactory.create(scoped).write(auditRecordFor(work.audit.id, work.audit.resourceId, "tenant-a"))
      if (work.outbox) await outboxFactory.create(scoped).append(outboxRecordFor(work.outbox.id, work.outbox.key, work.outbox.n))
      if (work.receipt) await store.markCommittedInTransaction(work.receipt, scoped)
      // The generation store runs on the transaction's own session, so its row is written inside the transaction.
      if (work.invalidate) await tags.joinTransaction(scoped).advanceTagGeneration(work.invalidate)
      if (work.insert) await scoped.repository(guaranteeRecordEntity).insert({ ...work.insert, status: "open", version: 1 })
      if (work.fail === "throw") throw new Error("injected failure")
      await work.beforeCommit?.()
    })
  },
  async observe(): Promise<Observed> {
    const observed: Observed = { records: {}, audit: [], outbox: [], receipts: [], generations: {} }
    for (const row of await rows<{ id: string; tenant_id: string; name: string; status: string; version: number | string }>("SELECT * FROM guarantee_records ORDER BY id")) observed.records[row.id] = { tenantId: row.tenant_id, name: row.name, status: row.status, version: Number(row.version) }
    observed.audit = (await rows<{ id: string }>("SELECT id FROM audit ORDER BY id")).map(row => row.id)
    observed.outbox = (await rows<{ id: string }>("SELECT id FROM outbox ORDER BY id")).map(row => row.id)
    observed.receipts = (await rows<{ scope: string; key: string; status: string; pending: number }>("SELECT `scope`, `key`, status, pending_invalidations IS NOT NULL AS pending FROM idempotency ORDER BY `scope`, `key`")).map(row => ({ scope: row.scope, key: row.key, status: row.status, pendingInvalidations: Number(row.pending) === 1 }))
    for (const row of await rows<{ scope: string; generation: number | string }>("SELECT scope, generation FROM cache_generations ORDER BY scope")) observed.generations[row.scope] = Number(row.generation)
    return observed
  },
  async tamper({ id, set }) {
    if (set.status !== undefined) await pool.query("UPDATE guarantee_records SET status = ? WHERE id = ?", [set.status, id])
    if (set.bumpVersion) await pool.query("UPDATE guarantee_records SET version = version + 1 WHERE id = ?", [id])
  },
  async settleInvalidations(owner) {
    const advanced: string[] = []
    for (;;) {
      const claims = await store.claimPendingInvalidations({ claimOwner: owner, leaseMs: 60_000, limit: 10 })
      if (claims.length === 0) return advanced
      for (const claim of claims) {
        for (const tag of claim.invalidations) { await tags.advanceTagGeneration(tag); advanced.push(tag) }
        await store.ackClaimedInvalidation({ scope: claim.scope, key: claim.key, fingerprint: claim.fingerprint, token: claim.token, claimToken: claim.claimToken })
      }
    }
  },
}

// A dry registration learns which test exercises which guarantee; the real one below runs them through the tracker.
const { coverage } = registerGuaranteeScenarios(() => undefined, driver)
const evidence = new ConformanceEvidenceTracker({ adapter: "mysql", suite: "mysql1-conformance", sourceFile: fileURLToPath(import.meta.url), guarantees, coverage })
const it = evidence.wrap(vitestIt)

describe("MySQL guarantee conformance through the adapter", () => {
  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    await applyShippedMySqlMigrations(pool)
    await pool.query(BUSINESS_DDL)
  })

  registerGuaranteeScenarios(it, driver)
})

afterAll(({}, suite) => evidence.finish(suite, async () => {
  try {
    const version = String((await rows<{ version: string }>("SELECT VERSION() AS version"))[0]?.version)
    const migration = await observeAppliedMigrations({
      database: "mysql",
      source: `${DATABASE}.xonava_schema_version`,
      ledgerIds: (await rows<{ migration_id: string }>("SELECT migration_id FROM xonava_schema_version")).map(row => String(row.migration_id)),
      // The adapter's own startup check, with every migration its build names required.
      adapterAccepts: () => assertMySqlFrameworkSchemaVersion(pool),
    })
    return { engine: "mysql", version, migration, adapterBuild: await loadAdapterBuild("drizzle-mysql") }
  } finally {
    await pool.end()
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 1 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``).catch(() => undefined)
    await admin.end()
  }
}))

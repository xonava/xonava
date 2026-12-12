import { afterAll, beforeAll, describe, expect, it as vitestIt } from "vitest"
import { fileURLToPath } from "node:url"
import mysql from "mysql2/promise"
import type { RowDataPacket } from "mysql2/promise"
import { bigint, boolean, datetime, decimal, double, int, mysqlTable, timestamp, varchar } from "drizzle-orm/mysql-core"
import { drizzle } from "drizzle-orm/mysql2"
import {
  DrizzleMySqlEntityRegistry, assertMySqlFrameworkSchemaVersion, createDrizzleMySqlAuditSinkFactory, createDrizzleMySqlIdempotencyStore, createDrizzleMySqlOutboxSinkFactory,
  createDrizzleMySqlPersistenceProvider, createMySqlTagGenerationStore, DrizzleMySqlSequenceStore, DrizzleMySqlTemporalHistoryStore, type MySqlDatabaseLike,
} from "@xonava/adapters/drizzle-mysql"
import { xonavaAudit, xonavaCacheGenerations, xonavaIdempotency, xonavaOutbox } from "@xonava/adapters/drizzle-mysql/schema"
import { createTenantScopedPersistenceProvider } from "@xonava/core/persistence"
import { Predicate } from "@xonava/core/domain"
import { mysqlCertificationUrl } from "../../integration/mysql/database.js"
import { applyShippedMySqlMigrations } from "../../integration/mysql/frameworkMigrations.js"
import { mapNestedOutboxRecord } from "../../integration/shared/nestedDurableEffects.js"
import { pushdownEntity, readsWideDecimal, type PredicatePushdownDriver, type PushdownColumn } from "./predicatePushdown.js"
import { BEYOND_2_53_VECTORS, BEYOND_INT64_VECTORS, NON_FINITE_VECTORS, NOT_SCALAR_VECTORS, beyondSafeInteger, hasNul, infinite, nonFinite, outsideDecimal15x4, outsideInt32, outsideInt64, rule } from "./pushdownStorability.js"
import { ConformanceEvidenceTracker } from "../../src/conformance/guaranteeEvidence.js"
import {
  assertRunsBuiltAdapter, auditRecordFor, guaranteeRecordEntity, loadAdapterBuild, observeAppliedMigrations, outboxRecordFor, registerGuaranteeScenarios, STORE_CHECK_IDS,
  type AtomicWork, type GuaranteeDriver, type Observed,
} from "./adapterGuarantees.js"

assertRunsBuiltAdapter()

// The shipped migrations are applied, as shipped, to a database of their own. The audit, outbox, idempotency and cache
// generation tables come from them, mapped with the adapter's own Drizzle definitions (@xonava/adapters/drizzle-mysql/schema).
// Only the business table is deployment-owned and created here.
const DATABASE = "xonava_guarantees_mysql"
const records = mysqlTable("guarantee_records", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), name: varchar("name", { length: 255 }).notNull(), status: varchar("status", { length: 30 }).notNull(), version: bigint("version", { mode: "number" }).notNull() })
// The business table of the predicate pushdown scenarios: every column kind a predicate can compare.
const pushdownRows = mysqlTable("pushdown_rows", {
  id: int("id").primaryKey(), t: varchar("t", { length: 255 }).notNull(), tn: varchar("tn", { length: 255 }), i: int("i"), bi: bigint("bi", { mode: "bigint" }), dec: decimal("dec", { precision: 15, scale: 4 }), decw: decimal("decw", { precision: 24, scale: 4 }), dbl: double("dbl"),
  b: boolean("b"), ts: datetime("ts", { mode: "date", fsp: 3 }), ts2: timestamp("ts2", { mode: "date", fsp: 3 }),
})
const PUSHDOWN_COLUMNS: readonly PushdownColumn[] = ["t", "tn", "i", "bi", "dec", "decw", "dbl", "b", "ts", "ts2"]
const pushdown = pushdownEntity(PUSHDOWN_COLUMNS)
const PUSHDOWN_DDL = "CREATE TABLE pushdown_rows (`id` INT PRIMARY KEY, `t` VARCHAR(255) NOT NULL, `tn` VARCHAR(255) NULL, `i` INT NULL, `bi` BIGINT NULL, `dec` DECIMAL(15,4) NULL, `decw` DECIMAL(24,4) NULL, `dbl` DOUBLE NULL, `b` BOOLEAN NULL, `ts` DATETIME(3) NULL, `ts2` TIMESTAMP(3) NULL DEFAULT NULL) ENGINE=InnoDB"
const BUSINESS_DDL = "CREATE TABLE guarantee_records (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL, status VARCHAR(30) NOT NULL, version BIGINT NOT NULL) ENGINE=InnoDB"
const guarantees = ["transaction.interactive", "transaction.savepoint", "persistence.conditionalVersionedMutation", "persistence.conditionalAuthorizedMutation", "idempotency.atomicCommitReceipt", "audit.atomic", "outbox.atomic", "cacheGeneration.atomic", "predicate.pushdownEquivalence"] as const
const checks = STORE_CHECK_IDS

const databaseUrl = () => { const url = new URL(mysqlCertificationUrl()); url.pathname = `/${DATABASE}`; return url.toString() }
// BIGINT values past 2^53 come back as exact strings (not rounded numbers), which the bigint column maps to a bigint.
const pool = mysql.createPool({ uri: databaseUrl(), connectionLimit: 24, supportBigNumbers: true })
const db = drizzle(pool) as unknown as MySqlDatabaseLike
const registry = new DrizzleMySqlEntityRegistry().register(guaranteeRecordEntity, records, { id: records.id, tenantId: records.tenantId, name: records.name, status: records.status, version: records.version })
registry.register(pushdown, pushdownRows, { id: pushdownRows.id, t: pushdownRows.t, tn: pushdownRows.tn, i: pushdownRows.i, bi: pushdownRows.bi, dec: pushdownRows.dec, decw: pushdownRows.decw, dbl: pushdownRows.dbl, b: pushdownRows.b, ts: pushdownRows.ts, ts2: pushdownRows.ts2 })
const store = createDrizzleMySqlIdempotencyStore<unknown>(db, xonavaIdempotency)
const auditFactory = createDrizzleMySqlAuditSinkFactory(xonavaAudit)
const outboxFactory = createDrizzleMySqlOutboxSinkFactory(xonavaOutbox, mapNestedOutboxRecord)
const tags = createMySqlTagGenerationStore(pool, "cache_generations")
const provider = createDrizzleMySqlPersistenceProvider({ db, registry, auditTable: xonavaAudit, outboxTable: xonavaOutbox, mapOutboxRecord: mapNestedOutboxRecord, idempotencyTable: xonavaIdempotency, tagGenerationStore: tags })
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
  // The temporal and sequence stores run on the shipped tables, over the pool: every statement and append commits on its own connection.
  stores: {
    conflictErrors: true,
    temporal: new DrizzleMySqlTemporalHistoryStore(pool as never),
    sequence: new DrizzleMySqlSequenceStore(pool as never),
    async reset() { for (const table of ["temporal_snapshots", "temporal_revisions", "temporal_heads", "sequences"]) await pool.query(`DELETE FROM \`${table}\``) },
  },
  pushdown: {
    repository: provider.repository(pushdown) as PredicatePushdownDriver["repository"],
    columns: PUSHDOWN_COLUMNS,
    encode: (column, value) => (column === "dec" || column === "decw" ? String(value) : value),
    async clear() { await pool.query("DELETE FROM `pushdown_rows`") },
    expectedRefusals: [{ message: /more than 15 digits of precision/, when: readsWideDecimal }],
    async rawExactDecimalCount(literal) { const [found] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS c FROM `pushdown_rows` WHERE `decw` = CAST(? AS DECIMAL(24,4))", [String(literal)]); return Number(found[0]!.c) },
    unstorable: [
      rule("i", "INT is 32 bits", outsideInt32),
      rule("bi", "BIGINT is 64 bits", outsideInt64),
      rule("dbl", "DOUBLE holds neither NaN nor an infinity", nonFinite),
      rule("dec", "DECIMAL(15, 4) holds no NaN or infinity, 11 integer digits and 4 decimals", value => nonFinite(value) || outsideDecimal15x4(value)),
      rule("ts2", "TIMESTAMP holds 1970-01-01 00:00:01 to 2038-01-19 03:14:07 UTC", value => value instanceof Date && (value.getTime() < 1000 || value.getTime() > 2147483647999)),
    ],
    unstorableVectors: [...NOT_SCALAR_VECTORS, ...BEYOND_INT64_VECTORS, ...NON_FINITE_VECTORS],
  },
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
const evidence = new ConformanceEvidenceTracker({ adapter: "mysql", suite: "mysql1-conformance", sourceFile: fileURLToPath(import.meta.url), guarantees, checks, coverage })
const it = evidence.wrap(vitestIt)

describe("MySQL guarantee conformance through the adapter", () => {
  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    await applyShippedMySqlMigrations(pool)
    await pool.query(BUSINESS_DDL)
    await pool.query(PUSHDOWN_DDL)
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

import { afterAll, beforeAll, describe, expect, it as vitestIt } from "vitest"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { drizzle } from "drizzle-orm/node-postgres"
import { bigint, boolean, doublePrecision, integer, numeric, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import {
  DrizzleEntityRegistry, assertPgFrameworkSchemaVersion, createDrizzleAuditSinkFactory, createDrizzleOutboxSinkFactory,
  createDrizzlePersistenceProvider, createDrizzlePgIdempotencyStore, DrizzlePgSequenceStore, DrizzlePgTemporalHistoryStore, getDrizzleSession,
} from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { createDbTagGenerationStore } from "@xonava/adapters/cache"
import { createTenantScopedPersistenceProvider, type InteractiveTransactionProvider } from "@xonava/core/persistence"
import { Predicate } from "@xonava/core/domain"
import { pgCertificationUrl } from "../../integration/pg/database.js"
import { applyShippedPgMigrations } from "../../integration/pg/frameworkMigrations.js"
import { mapNestedOutboxRecord } from "../../integration/shared/nestedDurableEffects.js"
import { hasNulText, pushdownEntity, readsWideDecimal, type PredicatePushdownDriver, type PushdownColumn } from "./predicatePushdown.js"
import { BEYOND_2_53_VECTORS, BEYOND_INT64_VECTORS, NON_FINITE_VECTORS, NOT_SCALAR_VECTORS, beyondSafeInteger, hasNul, infinite, nonFinite, outsideDecimal15x4, outsideInt32, outsideInt64, rule } from "./pushdownStorability.js"
import { ConformanceEvidenceTracker } from "../../src/conformance/guaranteeEvidence.js"
import {
  assertRunsBuiltAdapter, auditRecordFor, guaranteeRecordEntity, loadAdapterBuild, observeAppliedMigrations, outboxRecordFor, registerGuaranteeScenarios, STORE_CHECK_IDS,
  type AtomicWork, type GuaranteeDriver, type Observed,
} from "./adapterGuarantees.js"

assertRunsBuiltAdapter()

// The shipped migrations are applied, as shipped, to a schema of their own. The audit, outbox, idempotency and tag generation tables
// come from them, mapped with the adapter's own Drizzle definitions (@xonava/adapters/drizzle-pg/schema). Only the business tables
// are deployment-owned and created here.
const FRAMEWORK_SCHEMA = "xonava_guarantee_framework"
const APP_SCHEMA = "xonava_guarantee_app"
const app = pgSchema(APP_SCHEMA)
const records = app.table("records", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), status: text("status").notNull(), version: integer("version").notNull() })
const framework = createPgFrameworkSchema({ schema: FRAMEWORK_SCHEMA })
const { auditRecords: audit, outboxEvents: outbox, idempotencyReceipts: idempotency, tagGenerations: generations } = framework

// The business table of the predicate pushdown scenarios: every column kind a predicate can compare.
const pushdownRows = app.table("pushdown_rows", {
  id: integer("id").primaryKey(), t: text("t").notNull(), tn: text("tn"), i: integer("i"), bi: bigint("bi", { mode: "bigint" }), dec: numeric("dec", { precision: 15, scale: 4 }), decw: numeric("decw", { precision: 24, scale: 4 }), dbl: doublePrecision("dbl"),
  b: boolean("b"), ts: timestamp("ts", { withTimezone: true, precision: 3, mode: "date" }), ts2: timestamp("ts2", { precision: 3, mode: "date" }),
})
const PUSHDOWN_COLUMNS: readonly PushdownColumn[] = ["t", "tn", "i", "bi", "dec", "decw", "dbl", "b", "ts", "ts2"]
const pushdown = pushdownEntity(PUSHDOWN_COLUMNS)

const APP_DDL = `
CREATE SCHEMA ${APP_SCHEMA};
CREATE TABLE ${APP_SCHEMA}.records (id text PRIMARY KEY, tenant_id text NOT NULL, name text NOT NULL, status text NOT NULL, version integer NOT NULL);
CREATE TABLE ${APP_SCHEMA}.pushdown_rows (id integer PRIMARY KEY, t text NOT NULL, tn text, i integer, bi bigint, dec numeric(15,4), decw numeric(24,4), dbl double precision, b boolean, ts timestamptz(3), ts2 timestamp(3));`

// Evidence is written only when every test below passes; see ConformanceEvidenceTracker.
const guarantees = ["transaction.interactive", "transaction.savepoint", "persistence.conditionalVersionedMutation", "persistence.conditionalAuthorizedMutation", "idempotency.atomicCommitReceipt", "audit.atomic", "outbox.atomic", "cacheGeneration.atomic", "predicate.pushdownEquivalence"] as const
const checks = STORE_CHECK_IDS
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 24 })
const db = drizzle(pool)
const registry = new DrizzleEntityRegistry().register(guaranteeRecordEntity, records, { id: records.id, tenantId: records.tenantId, name: records.name, status: records.status, version: records.version })
registry.register(pushdown, pushdownRows, { id: pushdownRows.id, t: pushdownRows.t, tn: pushdownRows.tn, i: pushdownRows.i, bi: pushdownRows.bi, dec: pushdownRows.dec, decw: pushdownRows.decw, dbl: pushdownRows.dbl, b: pushdownRows.b, ts: pushdownRows.ts, ts2: pushdownRows.ts2 })
const provider: InteractiveTransactionProvider = createDrizzlePersistenceProvider({
  db, registry, auditTable: audit, outboxTable: outbox, mapOutboxRecord: mapNestedOutboxRecord, idempotencyTable: idempotency, tagGenerationTable: generations,
})
const store = createDrizzlePgIdempotencyStore<unknown>(db as never, idempotency)
const auditFactory = createDrizzleAuditSinkFactory(audit)
const outboxFactory = createDrizzleOutboxSinkFactory(outbox, mapNestedOutboxRecord)
const tagStore = createDbTagGenerationStore({ db: db as never, table: generations })

const rows = async <T>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as T[]

const driver: GuaranteeDriver = {
  label: "postgresql",
  mechanism: "interactive-transaction",
  invalidationRoute: "in-unit",
  receiptObligations: true,
  provider,
  idempotency: store,
  // The temporal and sequence stores run on the shipped tables of the framework schema.
  stores: {
    conflictErrors: true,
    temporal: new DrizzlePgTemporalHistoryStore(pool, FRAMEWORK_SCHEMA),
    sequence: new DrizzlePgSequenceStore(pool, FRAMEWORK_SCHEMA),
    async reset() { await pool.query(`TRUNCATE ${FRAMEWORK_SCHEMA}.sequences, ${FRAMEWORK_SCHEMA}.temporal_heads, ${FRAMEWORK_SCHEMA}.temporal_revisions, ${FRAMEWORK_SCHEMA}.temporal_snapshots`) },
  },
  pushdown: {
    repository: provider.repository(pushdown) as PredicatePushdownDriver["repository"],
    columns: PUSHDOWN_COLUMNS,
    encode: (column, value) => (column === "dec" || column === "decw" ? String(value) : value),
    async clear() { await pool.query(`DELETE FROM ${APP_SCHEMA}.pushdown_rows`) },
    // PostgreSQL text cannot hold U+0000, so a predicate carrying it is refused instead of answered by a guess.
    expectedRefusals: [{ message: /U\+0000/, when: hasNulText }, { message: /more than 15 digits of precision/, when: readsWideDecimal }],
    async rawExactDecimalCount(literal) { return Number((await pool.query(`SELECT count(*)::int AS c FROM ${APP_SCHEMA}.pushdown_rows WHERE decw = $1`, [String(literal)])).rows[0].c) },
    unstorable: [
      rule("t", "PostgreSQL text cannot hold U+0000", hasNul),
      rule("tn", "PostgreSQL text cannot hold U+0000", hasNul),
      rule("i", "integer is 32 bits", outsideInt32),
      rule("bi", "bigint is 64 bits", outsideInt64),
      // numeric(24, 4) stores NaN but not an infinity, and rounds to four decimals.
      rule("dec", "numeric(15, 4) holds no infinity, 11 integer digits and 4 decimals", value => infinite(value) || outsideDecimal15x4(value)),
      // The pg driver parses a two-digit-or-fewer year of a timestamp as 19xx/20xx, and year 0 does not exist.
      rule("ts", "years 0000-0099 do not round-trip through the driver", value => value instanceof Date && value.getUTCFullYear() < 100),
      rule("ts2", "years 0000-0099 do not round-trip through the driver", value => value instanceof Date && value.getUTCFullYear() < 100),
    ],
    unstorableVectors: [...NOT_SCALAR_VECTORS, ...BEYOND_INT64_VECTORS],
  },
  async reset() { await pool.query(`TRUNCATE ${APP_SCHEMA}.records, ${FRAMEWORK_SCHEMA}.audit_records, ${FRAMEWORK_SCHEMA}.outbox_events, ${FRAMEWORK_SCHEMA}.idempotency_receipts, ${FRAMEWORK_SCHEMA}.tag_generations`) },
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
      if (work.invalidate) await createDbTagGenerationStore({ db: getDrizzleSession(scoped) as never, table: generations }).advanceTagGeneration(work.invalidate)
      if (work.insert) await scoped.repository(guaranteeRecordEntity).insert({ ...work.insert, status: "open", version: 1 })
      if (work.fail === "throw") throw new Error("injected failure")
      await work.beforeCommit?.()
    })
  },
  async observe(): Promise<Observed> {
    const observed: Observed = { records: {}, audit: [], outbox: [], receipts: [], generations: {} }
    for (const row of await rows<{ id: string; tenant_id: string; name: string; status: string; version: number }>(`SELECT * FROM ${APP_SCHEMA}.records ORDER BY id`)) observed.records[row.id] = { tenantId: row.tenant_id, name: row.name, status: row.status, version: Number(row.version) }
    observed.audit = (await rows<{ id: string }>(`SELECT id FROM ${FRAMEWORK_SCHEMA}.audit_records ORDER BY id`)).map(row => row.id)
    observed.outbox = (await rows<{ id: string }>(`SELECT id FROM ${FRAMEWORK_SCHEMA}.outbox_events ORDER BY id`)).map(row => row.id)
    observed.receipts = (await rows<{ scope: string; key: string; status: string; pending: boolean }>(`SELECT scope, key, status, pending_invalidations IS NOT NULL AS pending FROM ${FRAMEWORK_SCHEMA}.idempotency_receipts ORDER BY scope, key`)).map(row => ({ scope: row.scope, key: row.key, status: row.status, pendingInvalidations: row.pending }))
    for (const row of await rows<{ tag: string; generation: number }>(`SELECT tag, generation FROM ${FRAMEWORK_SCHEMA}.tag_generations ORDER BY tag`)) observed.generations[row.tag] = Number(row.generation)
    return observed
  },
  async tamper({ id, set }) {
    if (set.status !== undefined) await pool.query(`UPDATE ${APP_SCHEMA}.records SET status = $2 WHERE id = $1`, [id, set.status])
    if (set.bumpVersion) await pool.query(`UPDATE ${APP_SCHEMA}.records SET version = version + 1 WHERE id = $1`, [id])
  },
  async settleInvalidations(owner) {
    const advanced: string[] = []
    for (;;) {
      const claims = await store.claimPendingInvalidations({ claimOwner: owner, leaseMs: 60_000, limit: 10 })
      if (claims.length === 0) return advanced
      for (const claim of claims) {
        for (const tag of claim.invalidations) { await tagStore.advanceTagGeneration(tag); advanced.push(tag) }
        await store.ackClaimedInvalidation({ scope: claim.scope, key: claim.key, fingerprint: claim.fingerprint, token: claim.token, claimToken: claim.claimToken })
      }
    }
  },
}

// A dry registration learns which test exercises which guarantee; the real one below runs them through the tracker.
const { coverage } = registerGuaranteeScenarios(() => undefined, driver)
const evidence = new ConformanceEvidenceTracker({ adapter: "pg", suite: "f2-pg-conformance", sourceFile: fileURLToPath(import.meta.url), guarantees, checks, coverage })
const it = evidence.wrap(vitestIt)

describe("PostgreSQL guarantee conformance through the adapter", () => {
  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${APP_SCHEMA} CASCADE; DROP SCHEMA IF EXISTS ${FRAMEWORK_SCHEMA} CASCADE`)
    await applyShippedPgMigrations(pool, FRAMEWORK_SCHEMA)
    await pool.query(APP_DDL)
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${APP_SCHEMA} CASCADE`).catch(() => undefined) })

  registerGuaranteeScenarios(it, driver)
})

afterAll(({}, suite) => evidence.finish(suite, async () => {
  const client = await pool.connect()
  try {
    const version = String((await client.query("SHOW server_version")).rows[0]?.server_version)
    const migration = await observeAppliedMigrations({
      database: "postgres",
      source: `${FRAMEWORK_SCHEMA}.xonava_schema_version`,
      ledgerIds: (await client.query(`SELECT migration_id FROM ${FRAMEWORK_SCHEMA}.xonava_schema_version`)).rows.map(row => String(row.migration_id)),
      // The adapter's own startup check, with every migration its build names required.
      adapterAccepts: () => assertPgFrameworkSchemaVersion(client, { schema: FRAMEWORK_SCHEMA }),
    })
    return { engine: "postgresql", version, migration, adapterBuild: await loadAdapterBuild("drizzle-pg") }
  } finally {
    client.release()
    await pool.query(`DROP SCHEMA IF EXISTS ${FRAMEWORK_SCHEMA} CASCADE`)
    await pool.end()
  }
}))

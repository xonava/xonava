import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzleJobStore, createDrizzlePersistenceProvider, createDrizzlePgIdempotencyStore, createPgLegacyIdempotencyScopeCheck, createPgSession, migrateLegacyIdempotencyScopes } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineLegacyIdempotencyScopeScenarios, type LegacyScopeDriver } from "../shared/legacyIdempotencyScopes.js"

// The tables are the shipped ones: the reference migrations applied to a schema of their own, mapped with the adapter's Drizzle schema.
const SCHEMA = "lg_idempotency_scopes"
const { jobs, jobExecutions: execs, idempotencyReceipts } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL: legacy idempotency scope migration", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  const db = drizzle(pool)
  const jobStore = createDrizzleJobStore(createPgSession(db as never), { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })
  const idempotency = createDrizzlePgIdempotencyStore<unknown>(db as never, idempotencyReceipts as never)
  const provider = createDrizzlePersistenceProvider({ db, registry: { get: () => undefined } as never })
  const rows = async (sql: string) => (await pool.query(sql)).rows as Record<string, unknown>[]
  const driver: LegacyScopeDriver = {
    adapter: "@xonava/adapters/drizzle-pg",
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.idempotency_receipts, ${SCHEMA}.job_executions, ${SCHEMA}.jobs`) },
    acquire: (request) => idempotency.acquire(request),
    commit: (item) => provider.runInTransaction((transaction) => idempotency.markCommittedInTransaction(item, transaction)),
    complete: (completion) => idempotency.complete(completion),
    enqueue: async (job) => (await jobStore.enqueue({ job: { jobType: "probe", jobVersion: 1, payload: {}, runAt: new Date("2026-01-01T00:00:00.000Z"), ...job } as never, requester: { scope: "system" } })).id,
    lookup: async (requester, key) => (await jobStore.getByIdempotencyKey({ key, requester }))?.id ?? null,
    setJobIdempotency: async (id, change) => { await pool.query(`UPDATE ${SCHEMA}.jobs SET idempotency_scope = $1, idempotency_key = COALESCE($2, idempotency_key) WHERE id = $3`, [change.scope, change.key ?? null, id]) },
    receipts: async () => (await rows(`SELECT scope, key, fingerprint FROM ${SCHEMA}.idempotency_receipts`)).map((row) => ({ scope: row.scope as string, key: row.key as string, fingerprint: row.fingerprint as string })),
    jobs: async () => Object.fromEntries((await rows(`SELECT id, idempotency_scope, idempotency_key FROM ${SCHEMA}.jobs`)).map((row) => [row.id as string, { idempotencyScope: row.idempotency_scope as string, idempotencyKey: row.idempotency_key as string | null }])),
    migrate: (options) => migrateLegacyIdempotencyScopes(pool, { schema: SCHEMA, ...options }),
    check: (datasourceKey) => createPgLegacyIdempotencyScopeCheck(pool, { schema: SCHEMA, datasourceKey }),
  }

  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  defineLegacyIdempotencyScopeScenarios(driver)
})

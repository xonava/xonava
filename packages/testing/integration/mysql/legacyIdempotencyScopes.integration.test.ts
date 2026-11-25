import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { afterAll, beforeAll, describe } from "vitest"
import { createDrizzleMySqlIdempotencyStore, createDrizzleMySqlPersistenceProvider, createMySqlLegacyIdempotencyScopeCheck, DrizzleMySqlEntityRegistry, DrizzleMySqlJobStore, migrateLegacyIdempotencyScopes } from "@xonava/adapters/drizzle-mysql"
import { mysqlIdempotency } from "../../fixtures/mysql/schema.js"
import { mysqlCertificationUrl } from "./database.js"
import { applyShippedMySqlMigrations, mysqlPoolFor } from "./frameworkMigrations.js"
import { defineLegacyIdempotencyScopeScenarios, type LegacyScopeDriver } from "../shared/legacyIdempotencyScopes.js"

// A throwaway database migrated with the shipped reference files; other suites use the regular test database concurrently.
const DATABASE = `lg_idempotency_scopes_${process.pid}`

describe("MySQL: legacy idempotency scope migration", () => {
  const pool: Pool = mysqlPoolFor(DATABASE)
  const jobStore = new DrizzleMySqlJobStore(pool)
  const db = drizzle(pool)
  const idempotency = createDrizzleMySqlIdempotencyStore<unknown>(db as never, mysqlIdempotency)
  const provider = createDrizzleMySqlPersistenceProvider({ db: db as never, registry: new DrizzleMySqlEntityRegistry() })
  const rows = async (sql: string) => (await pool.query<RowDataPacket[]>(sql))[0] as Record<string, unknown>[]
  const driver: LegacyScopeDriver = {
    adapter: "@xonava/adapters/drizzle-mysql",
    reset: async () => { await pool.query("DELETE FROM job_executions"); await pool.query("DELETE FROM jobs"); await pool.query("DELETE FROM idempotency") },
    acquire: (request) => idempotency.acquire(request),
    commit: (item) => provider.runInTransaction((transaction) => idempotency.markCommittedInTransaction(item, transaction)),
    complete: (completion) => idempotency.complete(completion),
    enqueue: async (job) => (await jobStore.enqueue({ job: { jobType: "probe", jobVersion: 1, payload: {}, runAt: new Date("2026-01-01T00:00:00.000Z"), ...job } as never, requester: { scope: "system" } })).id,
    lookup: async (requester, key) => (await jobStore.getByIdempotencyKey({ key, requester }))?.id ?? null,
    setJobIdempotency: async (id, change) => { await pool.query("UPDATE jobs SET idempotency_scope = ?, idempotency_key = COALESCE(?, idempotency_key) WHERE id = ?", [change.scope, change.key ?? null, id]) },
    receipts: async () => (await rows("SELECT `scope`, `key`, fingerprint FROM idempotency")).map((row) => ({ scope: row.scope as string, key: row.key as string, fingerprint: row.fingerprint as string })),
    jobs: async () => Object.fromEntries((await rows("SELECT id, idempotency_scope, idempotency_key FROM jobs")).map((row) => [row.id as string, { idempotencyScope: row.idempotency_scope as string, idempotencyKey: row.idempotency_key as string | null }])),
    migrate: (options) => migrateLegacyIdempotencyScopes(pool, options),
    check: (datasourceKey) => createMySqlLegacyIdempotencyScopeCheck(pool, { datasourceKey }),
  }

  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    await applyShippedMySqlMigrations(pool)
  })
  afterAll(async () => {
    await pool.end()
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.end()
  })

  defineLegacyIdempotencyScopeScenarios(driver)
})

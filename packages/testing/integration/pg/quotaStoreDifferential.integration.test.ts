import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzlePgQuotaStore, postgresQuotaSchemaSql } from "@xonava/adapters/drizzle-pg"
import { runQuotaStoreContractTests } from "../../src/index.js"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineQuotaDifferential, type QuotaDifferentialDriver } from "../shared/quotaStoreDifferential.js"

const SCHEMA = "df_quota"
const DDL_SCHEMA = "df_quota_ddl"

describe("PostgreSQL quota store", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 24 })
  const strictPools: pg.Pool[] = []
  const store = new DrizzlePgQuotaStore(pool, SCHEMA)
  const rows = async (sql: string) => (await pool.query(sql)).rows as Record<string, unknown>[]
  const driver: QuotaDifferentialDriver = {
    label: "postgres", store,
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.quota_windows, ${SCHEMA}.quota_receipts`) },
    windows: () => rows(`SELECT bucket, used, reset_at_ms FROM ${SCHEMA}.quota_windows`),
    receipts: () => rows(`SELECT receipt_key, released FROM ${SCHEMA}.quota_receipts`),
    nowMs: async () => Number((await rows("SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now"))[0]!.now),
  }
  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; DROP SCHEMA IF EXISTS ${DDL_SCHEMA} CASCADE; CREATE SCHEMA ${DDL_SCHEMA}; ${postgresQuotaSchemaSql(DDL_SCHEMA)}`)
    await applyShippedPgMigrations(pool, SCHEMA, ["quotas"])
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; DROP SCHEMA IF EXISTS ${DDL_SCHEMA} CASCADE`); await pool.end() })

  runQuotaStoreContractTests({ name: "postgres", create: () => store, parallel: 120 })
  runQuotaStoreContractTests({ name: "postgres with the store's own DDL and serializable transactions", parallel: 24, supports: { prune: false }, create: () => {
    const strict = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4, options: "-c default_transaction_isolation=serializable" })
    strictPools.push(strict)
    const inner = new DrizzlePgQuotaStore(strict, DDL_SCHEMA)
    return { consume: (request) => inner.consume(request), inspect: (request) => inner.inspect(request), release: (request) => inner.release(request) }
  } })
  afterAll(async () => { await Promise.all(strictPools.map((strict) => strict.end())) })
  defineQuotaDifferential(driver)
})

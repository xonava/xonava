import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzlePersistenceProvider, createDrizzlePgIdempotencyStore } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineConcurrentAcquireRaces, defineConcurrentFinalizerClaims, defineConcurrentOwnershipRaces, defineConcurrentPruneRaces } from "../shared/idempotencyStoreDifferentialConcurrency.js"
import { canonicalJson } from "../shared/idempotencyStoreDifferentialModel.js"
import { defineIdempotencyDifferential, defineIdempotencyPruneScenarios, defineIdempotencyRegressions, printCoverage, type IdempotencyDifferentialDriver, type RawIdempotencyRow } from "../shared/idempotencyStoreDifferential.js"

const SCHEMA = "df_idempotency"
// The table is the shipped one: the reference migrations applied to a schema of their own, mapped with the adapter's Drizzle schema.
const { idempotencyReceipts: table } = createPgFrameworkSchema({ schema: SCHEMA })

/** The adapter stores JSON text in text columns, so a string holds the logical JSON document. */
function canonicalOf(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== "string") return canonicalJson(raw)
  try { return canonicalJson(JSON.parse(raw)) } catch { return canonicalJson(raw) }
}

describe("PostgreSQL idempotency store differential", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 12 })
  const db = drizzle(pool)
  const store = createDrizzlePgIdempotencyStore<unknown>(db as never, table as never)
  const provider = createDrizzlePersistenceProvider({ db, registry: { get: () => undefined } as never })
  const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Record<string, unknown>[]
  const driver: IdempotencyDifferentialDriver = {
    label: "postgres",
    store,
    commit: (item) => provider.runInTransaction((transaction) => store.markCommittedInTransaction(item, transaction)),
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.idempotency_receipts`) },
    expireLease: async (scope, key) => { await pool.query(`UPDATE ${SCHEMA}.idempotency_receipts SET created_at = LEAST(created_at, now() - interval '2 hours') WHERE scope = $1 AND key = $2`, [scope, key]) },
    expireClaim: async (scope, key) => { await pool.query(`UPDATE ${SCHEMA}.idempotency_receipts SET finalizer_claim_expires_at = now() - interval '1 hour' WHERE scope = $1 AND key = $2 AND finalizer_claim_token IS NOT NULL`, [scope, key]) },
    age: async (scope, key) => { await pool.query(`UPDATE ${SCHEMA}.idempotency_receipts SET created_at = now() - interval '3 days', completed_at = CASE WHEN completed_at IS NULL THEN NULL ELSE now() - interval '3 days' END WHERE scope = $1 AND key = $2`, [scope, key]) },
    corruptInvalidations: async (scope, key) => { await pool.query(`UPDATE ${SCHEMA}.idempotency_receipts SET pending_invalidations = 'not json' WHERE scope = $1 AND key = $2`, [scope, key]) },
    dump: async (): Promise<RawIdempotencyRow[]> => (await q(`SELECT * FROM ${SCHEMA}.idempotency_receipts`)).map((r) => ({
      scope: r.scope as string, key: r.key as string, fingerprint: r.fingerprint as string, token: r.token as string, status: r.status as string,
      result: canonicalOf(r.result), resourceEntity: r.resource_entity as string | null, resourceId: r.resource_id as string | null,
      resourceVersion: r.resource_version === null ? null : (JSON.parse(r.resource_version as string) as { value: number }).value,
      pendingInvalidations: canonicalOf(r.pending_invalidations), finalizerClaimOwner: r.finalizer_claim_owner as string | null,
      finalizerClaimToken: r.finalizer_claim_token as string | null, hasClaimExpiry: r.finalizer_claim_expires_at !== null, hasCompletedAt: r.completed_at !== null,
    })),
  }

  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["idempotency"]) })
  afterAll(async () => { printCoverage("pg"); await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  defineIdempotencyRegressions(driver)
  defineIdempotencyDifferential(driver)
  defineConcurrentAcquireRaces(driver)
  defineConcurrentOwnershipRaces(driver)
  defineConcurrentFinalizerClaims(driver)
  defineIdempotencyPruneScenarios(driver)
  defineConcurrentPruneRaces(driver)
})

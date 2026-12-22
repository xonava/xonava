import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzlePgAuditChain, createDrizzlePgAuditRetention, DrizzleAuditSink } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import type { AuditKeyring } from "@xonava/core/events"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineAuditChainScenarios } from "../shared/auditChain.js"

const SCHEMA = "df_audit_chain"
const { auditRecords: audit, auditChainMarkers: markers } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL tamper-evident audit chain", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 16 })
  const db = drizzle(pool)
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  const text = (statement: string) => { let n = 0; return statement.replaceAll("{audit}", `${SCHEMA}.audit_records`).replaceAll("{markers}", `${SCHEMA}.audit_chain_markers`).replace(/\?/g, () => `$${++n}`) }
  defineAuditChainScenarios({
    label: "postgres",
    chain: (keyring: AuditKeyring) => createDrizzlePgAuditChain({ db, table: audit, markers, keyring }),
    retention: (keyring) => createDrizzlePgAuditRetention(db as never, audit, keyring ? { keyring, markers } : undefined),
    write: async (record, sealer) => { await db.transaction(async (tx) => { await new DrizzleAuditSink(tx as never, audit, sealer).write(record) }) },
    writeThenRollBack: async (record, sealer) => { await db.transaction(async (tx) => { await new DrizzleAuditSink(tx as never, audit, sealer).write(record); throw new Error("business rule failed") }) },
    exec: async (statement, params = []) => { await pool.query(text(statement), params) },
    query: async (statement, params = []) => (await pool.query(text(statement), params)).rows,
    legacy: async (id, ageMs) => { await pool.query(`INSERT INTO ${SCHEMA}.audit_records (id, created_at, action, resource_type, resource_id, actor_id, actor_type) VALUES ($1, now() - ($2 * interval '1 millisecond'), 'update', 'item', 'item-1', 'actor-1', 'human')`, [id, ageMs]) },
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.audit_records, ${SCHEMA}.audit_chain_markers`) },
  })
})

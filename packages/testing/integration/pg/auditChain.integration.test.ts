import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzlePgAuditChain, createDrizzlePgAuditRetention, createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import type { AuditKeyring, AuditSealer } from "@xonava/core/events"
import { auditCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineAuditChainScenarios } from "../shared/auditChain.js"

const SCHEMA = "df_audit_chain"
const { auditRecords: audit, auditChainMarkers: markers } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL tamper-evident audit chain", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 16 })
  const db = drizzle(pool)
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["audit"]) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  // Records reach PostgreSQL through the persistence provider's semantic batch, the path an operation takes; the sealer is the provider's.
  const providers = new Map<AuditSealer | undefined, SemanticAtomicBatchProvider>()
  const provider = (sealer: AuditSealer | undefined) => {
    let found = providers.get(sealer)
    if (!found) { found = createDrizzlePersistenceProvider({ db, registry: new DrizzleEntityRegistry(), auditTable: audit, ...(sealer ? { auditSealer: sealer } : {}) } as never) as never; providers.set(sealer, found) }
    return found
  }
  const text = (statement: string) => { let n = 0; return statement.replaceAll("{audit}", `${SCHEMA}.audit_records`).replaceAll("{markers}", `${SCHEMA}.audit_chain_markers`).replace(/\?/g, () => `$${++n}`) }
  defineAuditChainScenarios({
    label: "postgres",
    chain: (keyring: AuditKeyring) => createDrizzlePgAuditChain({ db, table: audit, markers, keyring }),
    retention: (keyring) => createDrizzlePgAuditRetention(db as never, audit, keyring ? { keyring, markers } : undefined),
    write: async (record, sealer) => { await provider(sealer).executeSemanticAtomicBatch([auditCommand(record)]) },
    // A second audit record with the same id fails the transaction after the first insert: the whole batch rolls back.
    writeThenRollBack: async (record, sealer) => { await provider(sealer).executeSemanticAtomicBatch([auditCommand(record), auditCommand(record)]) },
    exec: async (statement, params = []) => { await pool.query(text(statement), params) },
    query: async (statement, params = []) => (await pool.query(text(statement), params)).rows,
    legacy: async (id, ageMs) => { await pool.query(`INSERT INTO ${SCHEMA}.audit_records (id, created_at, action, resource_type, resource_id, actor_id, actor_type) VALUES ($1, now() - ($2 * interval '1 millisecond'), 'update', 'item', 'item-1', 'actor-1', 'human')`, [id, ageMs]) },
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.audit_records, ${SCHEMA}.audit_chain_markers`) },
  })
})

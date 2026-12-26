import mysql from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlAuditChain, createDrizzleMySqlAuditRetention, createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry } from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import type { AuditKeyring, AuditSealer } from "@xonava/core/events"
import { auditCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { mysqlCertificationUrl, openMySqlFixture, useOnlyMySqlDomains } from "./database.js"
import { defineAuditChainScenarios } from "../shared/auditChain.js"

useOnlyMySqlDomains(["audit"])

const { audit, auditChainMarkers: markers } = createMySqlFrameworkSchema()

describe("MySQL tamper-evident audit chain", () => {
  // The fixture applies the shipped reference migrations (0017 included) to this run's own database; the pool used for the scenarios runs in UTC.
  const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 16, timezone: "Z" })
  const db = drizzle(pool)
  let fixturePool: Awaited<ReturnType<typeof openMySqlFixture>>["pool"]
  beforeAll(async () => { fixturePool = (await openMySqlFixture()).pool })
  afterAll(async () => { await pool.query("DELETE FROM audit"); await pool.query("DELETE FROM audit_chain_markers"); await pool.end(); await fixturePool.end() })
  // Records reach MySQL through the persistence provider's semantic batch, the path an operation takes; the sealer is the provider's.
  const providers = new Map<AuditSealer | undefined, SemanticAtomicBatchProvider>()
  const provider = (sealer: AuditSealer | undefined) => {
    let found = providers.get(sealer)
    if (!found) { found = createDrizzleMySqlPersistenceProvider({ db, registry: new DrizzleMySqlEntityRegistry(), auditTable: audit, ...(sealer ? { auditSealer: sealer } : {}) } as never) as never; providers.set(sealer, found) }
    return found
  }
  const text = (statement: string) => statement.replaceAll("{audit}", "audit").replaceAll("{markers}", "audit_chain_markers")
  defineAuditChainScenarios({
    label: "mysql",
    chain: (keyring: AuditKeyring) => createDrizzleMySqlAuditChain({ db, table: audit, markers, keyring }),
    retention: (keyring) => createDrizzleMySqlAuditRetention(db as never, audit, keyring ? { keyring, markers } : undefined),
    write: async (record, sealer) => { await provider(sealer).executeSemanticAtomicBatch([auditCommand(record)]) },
    // A second audit record with the same id fails the transaction after the first insert: the whole batch rolls back.
    writeThenRollBack: async (record, sealer) => { await provider(sealer).executeSemanticAtomicBatch([auditCommand(record), auditCommand(record)]) },
    exec: async (statement, params = []) => { await pool.query(text(statement), params) },
    query: async (statement, params = []) => (await pool.query(text(statement), params))[0] as Record<string, unknown>[],
    legacy: async (id, ageMs) => { await pool.query("INSERT INTO audit (id, created_at, action, resource_type, resource_id, actor_id, actor_type) VALUES (?, TIMESTAMPADD(MICROSECOND, ? * -1000, UTC_TIMESTAMP(3)), 'update', 'item', 'item-1', 'actor-1', 'human')", [id, ageMs]) },
    reset: async () => { await pool.query("DELETE FROM audit"); await pool.query("DELETE FROM audit_chain_markers") },
  })
})

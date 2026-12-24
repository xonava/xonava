import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import {
  createDrizzlePersistenceProvider, createDrizzlePgAuditChain, createDrizzlePgGovernanceRequestStore, createDrizzlePgGovernanceScrubber, registerPgGovernanceEntities, createDrizzlePgLegalHoldStore, createDrizzlePgSubjectKeyStore, DrizzleEntityRegistry,
} from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { CARTS, ORDERS, registerGovernanceSubjectTests, type SubjectHarness } from "../shared/governanceSubject.js"

const SCHEMA = "df_governance_subject"
const tables = createPgFrameworkSchema({ schema: SCHEMA })
const s = pgSchema(SCHEMA)
const orders = s.table("gov_orders", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), customerId: text("customer_id").notNull(), email: text("email").notNull(), note: text("note"), secret: text("secret") })
const carts = s.table("gov_carts", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), customerId: text("customer_id").notNull(), label: text("label"), createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull() })
const invoices = s.table("gov_invoices", { id: text("id").primaryKey(), cartId: text("cart_id").notNull() })

describe("PostgreSQL subject export, erasure and retention", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const db = drizzle(pool)
  const registry = new DrizzleEntityRegistry()
  registry.register(ORDERS, orders, getTableColumns(orders) as never)
  registry.register(CARTS, carts, getTableColumns(carts) as never)
  registerPgGovernanceEntities(registry, tables)
  const inserts = { idempotency: tables.idempotencyReceipts, outbox: tables.outboxEvents, jobs: tables.jobs, temporalRevisions: tables.temporalRevisions, invoices }
  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    await applyShippedPgMigrations(pool, SCHEMA)
    await pool.query(`CREATE TABLE ${SCHEMA}.gov_orders (id text PRIMARY KEY, tenant_id text NOT NULL, customer_id text NOT NULL, email text NOT NULL, note text, secret text);
      CREATE TABLE ${SCHEMA}.gov_carts (id text PRIMARY KEY, tenant_id text NOT NULL, customer_id text NOT NULL, label text, created_at timestamptz NOT NULL);
      CREATE TABLE ${SCHEMA}.gov_invoices (id text PRIMARY KEY, cart_id text NOT NULL REFERENCES ${SCHEMA}.gov_carts(id))`)
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  const names = async () => (await pool.query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1", [SCHEMA])).rows.map((row) => `${SCHEMA}.${String(row.name)}`)
  const harness: SubjectHarness = {
    dialect: "pg",
    provider: (sealer) => createDrizzlePersistenceProvider({ db, registry, auditTable: tables.auditRecords, auditSealer: sealer } as never),
    holds: createDrizzlePgLegalHoldStore(db, tables.governanceHolds),
    requests: createDrizzlePgGovernanceRequestStore(db, tables.governanceRequests),
    keys: createDrizzlePgSubjectKeyStore(db, tables.governanceSubjectKeys),
    scrubber: (auditKeyring) => createDrizzlePgGovernanceScrubber(db, { audit: tables.auditRecords, outbox: tables.outboxEvents, idempotency: tables.idempotencyReceipts, jobs: tables.jobs, temporalHeads: tables.temporalHeads, temporalRevisions: tables.temporalRevisions, temporalSnapshots: tables.temporalSnapshots }, { auditKeyring }),
    chain: (keyring) => createDrizzlePgAuditChain({ db, table: tables.auditRecords, markers: tables.auditChainMarkers, keyring }),
    insert: async (table, row) => { await db.insert(inserts[table]).values(row as never) },
    dump: async () => JSON.stringify(await Promise.all((await names()).map(async (name) => (await pool.query(`SELECT * FROM ${name}`)).rows))),
    reset: async () => { await pool.query(`TRUNCATE ${(await names()).filter((name) => !/schema_version|governance_gate/.test(name)).join(", ")} CASCADE`) },
  }
  registerGovernanceSubjectTests(() => harness)
})

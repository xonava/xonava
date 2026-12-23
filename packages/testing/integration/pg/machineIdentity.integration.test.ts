import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { DrizzleEntityRegistry, createDrizzlePersistenceProvider, registerMachineIdentityEntities } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { createMachineIdentityStore, type MachineIdentityStore } from "@xonava/core/machine-identity"
import { runMachineIdentityContractTests } from "../../src/index.js"
import { readPostgresMigration } from "../../fixtures/postgres/bootstrap.js"
import { POSTGRES_FIXTURE_MIGRATIONS } from "../../fixtures/postgres/schema.js"
import { pgCertificationUrl } from "./database.js"

// Own schema, built by the migration files; the tables are reached through the framework's Drizzle definitions.
const SCHEMA = "machine_identity_it"
const TABLES = ["service_accounts", "api_keys", "machine_identity_claims", "audit_records"]
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
let store: MachineIdentityStore

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  for (const name of POSTGRES_FIXTURE_MIGRATIONS) await pool.query(await readPostgresMigration(name, SCHEMA))
  const schema = createPgFrameworkSchema({ schema: SCHEMA })
  const registry = new DrizzleEntityRegistry()
  registerMachineIdentityEntities(registry, schema)
  store = createMachineIdentityStore(createDrizzlePersistenceProvider({ db: drizzle(pool), registry, auditTable: schema.auditRecords }) as never)
})
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined)
  await pool.end()
})

runMachineIdentityContractTests("PostgreSQL", {
  store: () => store,
  reset: async () => { for (const table of TABLES) await pool.query(`DELETE FROM ${SCHEMA}.${table}`) },
  dump: async () => Promise.all(TABLES.map(async (table) => (await pool.query(`SELECT * FROM ${SCHEMA}.${table}`)).rows)),
})

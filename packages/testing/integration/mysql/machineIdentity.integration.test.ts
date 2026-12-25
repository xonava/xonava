import { afterAll, beforeAll } from "vitest"
import { DrizzleMySqlEntityRegistry, createDrizzleMySqlPersistenceProvider, registerMachineIdentityEntities } from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { createMachineIdentityStore, type MachineIdentityStore } from "@xonava/core/machine-identity"
import { runMachineIdentityContractTests } from "../../src/index.js"
import { openMySqlFixture, useOnlyMySqlDomains } from "./database.js"

useOnlyMySqlDomains(["machine-identity", "audit"])

const TABLES = ["service_accounts", "api_keys", "machine_identity_claims", "audit"]
let fixture: Awaited<ReturnType<typeof openMySqlFixture>>
let store: MachineIdentityStore

beforeAll(async () => {
  fixture = await openMySqlFixture()
  const schema = createMySqlFrameworkSchema()
  const registry = new DrizzleMySqlEntityRegistry()
  registerMachineIdentityEntities(registry, schema)
  store = createMachineIdentityStore(createDrizzleMySqlPersistenceProvider({ db: fixture.db, registry, auditTable: schema.audit }) as never)
})
afterAll(async () => { await fixture?.pool.end() })

runMachineIdentityContractTests("MySQL", {
  store: () => store,
  reset: async () => { for (const table of TABLES) await fixture.pool.query(`DELETE FROM ${table}`) },
  dump: async () => Promise.all(TABLES.map(async (table) => (await fixture.pool.query(`SELECT * FROM ${table}`))[0])),
})

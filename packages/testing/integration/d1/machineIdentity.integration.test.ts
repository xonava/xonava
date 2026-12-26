import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { DrizzleEntityRegistry, createDrizzlePersistenceProvider, registerMachineIdentityEntities } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema, xonavaAuditRecords, xonavaIdempotencyAssertions } from "@xonava/adapters/drizzle-d1/schema"
import { createMachineIdentityStore, type MachineIdentityStore } from "@xonava/core/machine-identity"
import { runMachineIdentityContractTests } from "../../src/index.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

// Migrated with the files shipped in @xonava/adapters/migrations/d1.
const TABLES = ["service_accounts", "api_keys", "machine_identity_claims", "audit_records"]
let fixture: D1Fixture
let store: MachineIdentityStore

beforeAll(async () => {
  fixture = await openShippedD1Database(["machine-identity", "audit"])
  const registry = new DrizzleEntityRegistry()
  registerMachineIdentityEntities(registry, createD1FrameworkSchema())
  store = createMachineIdentityStore(createDrizzlePersistenceProvider({
    db: drizzle(fixture.db as never), registry, auditTable: xonavaAuditRecords, mutationAssertionTable: xonavaIdempotencyAssertions,
  } as never) as never)
})
afterAll(async () => { await fixture?.close() })

runMachineIdentityContractTests("D1", {
  store: () => store,
  reset: async () => { for (const table of TABLES) await fixture.db.prepare(`DELETE FROM ${table}`).run() },
  dump: async () => Promise.all(TABLES.map(async (table) => (await fixture.db.prepare(`SELECT * FROM ${table}`).all()).results)),
})

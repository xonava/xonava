import { afterAll, beforeAll, describe } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import {
  createDrizzleD1AuditChain, createDrizzleD1GovernanceRequestStore, createDrizzleD1GovernanceScrubber, registerD1GovernanceEntities, createDrizzleD1LegalHoldStore, createDrizzleD1SubjectKeyStore, createDrizzlePersistenceProvider, DrizzleEntityRegistry,
} from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { temporaryD1Fixture } from "./database.js"
import { CARTS, ORDERS, registerGovernanceSubjectTests, type SubjectHarness } from "../shared/governanceSubject.js"

const tables = createD1FrameworkSchema()
const orders = sqliteTable("gov_orders", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), customerId: text("customer_id").notNull(), email: text("email").notNull(), note: text("note"), secret: text("secret") })
const carts = sqliteTable("gov_carts", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), customerId: text("customer_id").notNull(), label: text("label"), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull() })
const invoices = sqliteTable("gov_invoices", { id: text("id").primaryKey(), cartId: text("cart_id").notNull() })

describe("D1 subject export, erasure and retention", () => {
  let fixture: Awaited<ReturnType<typeof temporaryD1Fixture>>
  let harness: SubjectHarness
  beforeAll(async () => {
    fixture = await temporaryD1Fixture()
    const raw = fixture.db as unknown as { exec(sql: string): Promise<unknown>; prepare(sql: string): { all(): Promise<{ results: Record<string, unknown>[] }>; run(): Promise<unknown> } }
    await raw.exec("CREATE TABLE gov_orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, customer_id TEXT NOT NULL, email TEXT NOT NULL, note TEXT, secret TEXT)")
    await raw.exec("CREATE TABLE gov_carts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, customer_id TEXT NOT NULL, label TEXT, created_at INTEGER NOT NULL)")
    await raw.exec("CREATE TABLE gov_invoices (id TEXT PRIMARY KEY, cart_id TEXT NOT NULL REFERENCES gov_carts(id))")
    const db = drizzle(fixture.db as never)
    const registry = new DrizzleEntityRegistry()
    registry.register(ORDERS, orders, getTableColumns(orders) as never)
    registry.register(CARTS, carts, getTableColumns(carts) as never)
    registerD1GovernanceEntities(registry, tables)
    const inserts = { idempotency: tables.idempotencyReceipts, outbox: tables.outboxEvents, jobs: tables.jobs, temporalRevisions: tables.temporalRevisions, invoices }
    const names = async () => (await raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND name NOT LIKE '_cf%'").all()).results.map((row) => String(row.name))
    harness = {
      dialect: "d1",
      provider: (sealer) => createDrizzlePersistenceProvider({ db: db as never, registry, auditTable: tables.auditRecords, auditSealer: sealer, mutationAssertionTable: tables.idempotencyAssertions } as never),
      holds: createDrizzleD1LegalHoldStore(db, tables.governanceHolds),
      requests: createDrizzleD1GovernanceRequestStore(db, tables.governanceRequests),
      keys: createDrizzleD1SubjectKeyStore(db, tables.governanceSubjectKeys),
      scrubber: (auditKeyring) => createDrizzleD1GovernanceScrubber(db, { audit: tables.auditRecords, outbox: tables.outboxEvents, idempotency: tables.idempotencyReceipts, jobs: tables.jobs, temporalHeads: tables.temporalHeads, temporalRevisions: tables.temporalRevisions, temporalSnapshots: tables.temporalSnapshots }, { auditKeyring }),
      chain: (keyring) => createDrizzleD1AuditChain({ db: db as never, table: tables.auditRecords, markers: tables.auditChainMarkers, keyring } as never),
      insert: async (table, row) => { await db.insert(inserts[table]).values(row as never) },
      dump: async () => JSON.stringify(await Promise.all((await names()).map(async (name) => (await raw.prepare(`SELECT * FROM "${name}"`).all()).results))),
      reset: async () => {
        for (const name of ["gov_invoices", "gov_carts", "gov_orders", "framework_workflow_signals", "framework_workflows", tables.jobs, tables.idempotencyReceipts, tables.auditRecords, tables.auditChainMarkers, tables.outboxEvents, tables.temporalRevisions, tables.temporalHeads, tables.temporalSnapshots, tables.governanceHolds, tables.governanceRequests, tables.governanceSubjectKeys]) {
          if (typeof name === "string") await raw.prepare(`DELETE FROM ${name}`).run()
          else await db.delete(name)
        }
      },
    }
  }, 120_000)
  afterAll(async () => { await fixture.close(); await fixture.cleanup() })
  registerGovernanceSubjectTests(() => harness)
})

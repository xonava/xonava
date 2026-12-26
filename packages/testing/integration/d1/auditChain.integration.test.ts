import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import type { AuditKeyring, AuditSealer } from "@xonava/core/events"
import { auditCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { DrizzleEntityRegistry, createDrizzleD1AuditChain, createDrizzleD1AuditRetention, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineAuditChainScenarios } from "../shared/auditChain.js"

const { auditRecords: audit, auditChainMarkers: markers } = createD1FrameworkSchema()

describe("D1 tamper-evident audit chain", () => {
  let fixture: D1Fixture
  let db: ReturnType<typeof drizzle>
  // Records reach D1 through the persistence provider's atomic batch, the path an operation takes; the sealer is the provider's.
  // The scenarios build their chain handles while the file is collected, before the database is open.
  const lazyDb = new Proxy({}, { get: (_target, property) => (db as never)[property as never] })
  const providers = new Map<AuditSealer | undefined, SemanticAtomicBatchProvider>()
  const provider = (sealer: AuditSealer | undefined) => {
    let found = providers.get(sealer)
    if (!found) { found = createDrizzlePersistenceProvider({ db, registry: new DrizzleEntityRegistry(), auditTable: audit, ...(sealer ? { auditSealer: sealer } : {}) } as never) as never; providers.set(sealer, found) }
    return found
  }
  beforeAll(async () => { fixture = await openShippedD1Database(["audit"]); db = drizzle(fixture.db as never) })
  afterAll(async () => { await fixture?.close() })
  const text = (statement: string) => statement.replaceAll("{audit}", "audit_records").replaceAll("{markers}", "audit_chain_markers")
  const all = async (statement: string, params: unknown[] = []) => ((await fixture.db.prepare(text(statement)).bind(...params).all()).results ?? []) as Record<string, unknown>[]
  defineAuditChainScenarios({
    label: "d1",
    chain: (keyring: AuditKeyring) => createDrizzleD1AuditChain({ db: lazyDb, table: audit, markers, keyring }),
    retention: (keyring) => createDrizzleD1AuditRetention(db as never, audit, keyring ? { keyring, markers } : undefined),
    write: async (record, sealer) => { await provider(sealer).executeSemanticAtomicBatch([auditCommand(record)]) },
    // A second audit record with the same id fails the batch after the first insert: D1 rolls the whole batch back.
    writeThenRollBack: async (record, sealer) => { await provider(sealer).executeSemanticAtomicBatch([auditCommand(record), auditCommand(record)]) },
    exec: async (statement, params = []) => { await fixture.db.prepare(text(statement)).bind(...params).run() },
    query: all,
    legacy: async (id, ageMs) => { await fixture.db.prepare("INSERT INTO audit_records (id, created_at, action, resource_type, resource_id, actor_id, actor_type) VALUES (?, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - ?, 'update', 'item', 'item-1', 'actor-1', 'human')").bind(id, ageMs).run() },
    reset: async () => { await fixture.db.prepare("DELETE FROM audit_records").run(); await fixture.db.prepare("DELETE FROM audit_chain_markers").run() },
  })
})

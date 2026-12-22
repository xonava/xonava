import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/sqlite-proxy"
import type { AuditKeyring, AuditSealer } from "@xonava/core/events"
import { auditCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { DrizzleEntityRegistry, createDrizzlePersistenceProvider } from "../drizzlePersistenceProvider"
import { createDrizzleD1AuditChain } from "../drizzleAuditChain"
import { createDrizzleD1AuditRetention } from "../drizzleAuditRetention"
import { createD1FrameworkSchema } from "../schema/frameworkSchema"
import { defineAuditChainScenarios } from "../../../../testing/integration/shared/auditChain"

/**
 * The audit chain's shared scenarios on a real SQLite engine (node:sqlite behind Drizzle's sqlite-proxy), so the shared store, the D1
 * dialect, the D1 retention and the provider's audit path run against real SQL on every unit run. The PostgreSQL, MySQL and D1 (Miniflare)
 * suites in packages/testing run the same scenarios on the real servers.
 */
const { auditRecords: audit, auditChainMarkers: markers } = createD1FrameworkSchema()

describe("audit chain on SQLite (unit)", () => {
  const sqlite = new DatabaseSync(":memory:")
  const run = (query: string, params: unknown[], method: string) => {
    const statement = sqlite.prepare(query)
    statement.setReadBigInts(false)
    if (method === "run") { const info = statement.run(...(params as never[])); return { rows: [] as unknown[][], changes: Number(info.changes) } }
    const rows = statement.all(...(params as never[])) as Record<string, unknown>[]
    const columns = statement.columns().map((column) => column.name)
    return { rows: (method === "get" ? rows.slice(0, 1) : rows).map((row) => columns.map((name) => row[name])) }
  }
  const db = drizzle(async (query, params, method) => run(query, params, method), async (queries) => {
    sqlite.exec("BEGIN")
    try { const results = queries.map((entry) => run(entry.sql, entry.params, entry.method)); sqlite.exec("COMMIT"); return results } catch (error) { sqlite.exec("ROLLBACK"); throw error }
  })
  const providers = new Map<AuditSealer | undefined, SemanticAtomicBatchProvider>()
  const provider = (sealer: AuditSealer | undefined) => {
    let found = providers.get(sealer)
    if (!found) { found = createDrizzlePersistenceProvider({ db, registry: new DrizzleEntityRegistry(), auditTable: audit, ...(sealer ? { auditSealer: sealer } : {}) } as never) as never; providers.set(sealer, found) }
    return found
  }
  beforeAll(() => {
    const directory = join(import.meta.dirname, "../../../migrations/d1")
    for (const file of readdirSync(directory).sort()) {
      for (const statement of readFileSync(join(directory, file), "utf8").split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("--"))) {
        try { sqlite.exec(statement) } catch (error) { if (!/no such table: (main\.)?(jobs|schedules)/i.test(String((error as Error).message))) throw error }
      }
    }
  })
  afterAll(() => { sqlite.close() })
  const text = (statement: string) => statement.replaceAll("{audit}", "audit_records").replaceAll("{markers}", "audit_chain_markers")
  defineAuditChainScenarios({
    label: "sqlite",
    chain: (keyring: AuditKeyring) => createDrizzleD1AuditChain({ db, table: audit, markers, keyring }),
    retention: (keyring) => createDrizzleD1AuditRetention(db as never, audit, keyring ? { keyring, markers } : undefined),
    write: async (record, sealer) => { await provider(sealer).executeSemanticAtomicBatch([auditCommand(record)]) },
    writeThenRollBack: async (record, sealer) => { await provider(sealer).executeSemanticAtomicBatch([auditCommand(record), auditCommand(record)]) },
    exec: async (statement, params = []) => { sqlite.prepare(text(statement)).run(...(params as never[])) },
    query: async (statement, params = []) => sqlite.prepare(text(statement)).all(...(params as never[])) as Record<string, unknown>[],
    legacy: async (id, ageMs) => { sqlite.prepare("INSERT INTO audit_records (id, created_at, action, resource_type, resource_id, actor_id, actor_type) VALUES (?, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - ?, 'update', 'item', 'item-1', 'actor-1', 'human')").run(id, ageMs) },
    reset: async () => { sqlite.exec("DELETE FROM audit_records"); sqlite.exec("DELETE FROM audit_chain_markers") },
  })
})

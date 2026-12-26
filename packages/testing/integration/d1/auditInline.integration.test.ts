import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { DrizzleEntityRegistry, createDrizzleD1AuditChain, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { auditCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineAuditInlineScenarios, inlineKeyring, inlineSealer } from "../shared/auditInline.js"

const { auditRecords: audit, auditChainMarkers: markers } = createD1FrameworkSchema()

describe("D1 audit linking in the batch", () => {
  let fixture: D1Fixture
  let provider: SemanticAtomicBatchProvider
  let chain: ReturnType<typeof createDrizzleD1AuditChain>
  beforeAll(async () => {
    fixture = await openShippedD1Database(["audit"])
    const db = drizzle(fixture.db as never)
    provider = createDrizzlePersistenceProvider({ db, registry: new DrizzleEntityRegistry(), auditTable: audit, auditSealer: inlineSealer, auditInline: { keyring: inlineKeyring, markers } } as never) as never
    chain = createDrizzleD1AuditChain({ db, table: audit, markers, keyring: inlineKeyring })
  })
  afterAll(async () => { await fixture?.close() })
  const text = (statement: string) => statement.replaceAll("{audit}", "audit_records")

  defineAuditInlineScenarios({
    label: "d1",
    write: async (records) => { await provider.executeSemanticAtomicBatch(records.map(auditCommand)) },
    // The same record twice fails the second insert, and D1 rolls the whole batch back.
    writeThenFail: async (records) => { await provider.executeSemanticAtomicBatch([...records, ...records].map(auditCommand)) },
    link: () => chain.link(),
    verify: () => chain.verify(),
    exec: async (statement, params = []) => { await fixture.db.prepare(text(statement)).bind(...params).run() },
    query: async (statement, params = []) => ((await fixture.db.prepare(text(statement)).bind(...params).all()).results ?? []) as Record<string, unknown>[],
    reset: async () => { for (const table of ["audit_records", "audit_chain_markers"]) await fixture.db.prepare(`DELETE FROM ${table}`).run() },
  })
})

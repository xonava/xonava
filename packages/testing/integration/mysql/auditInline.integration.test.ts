import mysql from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlAuditChain, createDrizzleMySqlAuditSinkFactory, createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry } from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { auditCommand, type InteractiveTransactionProvider, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { mysqlCertificationUrl, openMySqlFixture, useOnlyMySqlDomains } from "./database.js"
import { defineAuditInlineScenarios, inlineKeyring, inlineSealer } from "../shared/auditInline.js"

useOnlyMySqlDomains(["audit"])

const { audit, auditChainMarkers: markers, auditChainHeads: heads } = createMySqlFrameworkSchema()

describe("MySQL audit linking in the transaction", () => {
  const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 24, timezone: "Z" })
  const db = drizzle(pool)
  const inline = { keyring: inlineKeyring, markers, heads }
  const provider = createDrizzleMySqlPersistenceProvider({ db, registry: new DrizzleMySqlEntityRegistry(), auditTable: audit, auditSealer: inlineSealer, auditInline: inline } as never) as unknown as InteractiveTransactionProvider & SemanticAtomicBatchProvider
  const factory = createDrizzleMySqlAuditSinkFactory(audit, inlineSealer, inline)
  const chain = createDrizzleMySqlAuditChain({ db, table: audit, markers, heads, keyring: inlineKeyring })
  let fixturePool: Awaited<ReturnType<typeof openMySqlFixture>>["pool"]
  const reset = async () => { for (const table of ["audit", "audit_chain_markers", "audit_chain_heads"]) await pool.query(`DELETE FROM ${table}`) }
  beforeAll(async () => { fixturePool = (await openMySqlFixture()).pool })
  afterAll(async () => { await reset(); await pool.end(); await fixturePool.end() })
  const text = (statement: string) => statement.replaceAll("{audit}", "audit")

  defineAuditInlineScenarios({
    label: "mysql",
    write: async (records) => { await provider.executeSemanticAtomicBatch(records.map(auditCommand)) },
    writeThenFail: async (records) => { await provider.runInTransaction(async (scoped) => { for (const record of records) await factory.create(scoped).write(record); throw new Error("business failure") }) },
    link: () => chain.link(),
    verify: () => chain.verify(),
    exec: async (statement, params = []) => { await pool.query(text(statement), params) },
    query: async (statement, params = []) => (await pool.query(text(statement), params))[0] as Record<string, unknown>[],
    reset,
  })
})

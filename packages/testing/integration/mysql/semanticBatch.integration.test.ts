import mysql from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { bigint, customType, datetime, int, json, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { ConfigurationError, ConflictError } from "@xonava/core/domain"
import { cacheGenerationCommand, deleteCommand, insertCommand, updateCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { DrizzleMySqlEntityRegistry, createDrizzleMySqlPersistenceProvider, createMySqlTagGenerationStore } from "@xonava/adapters/drizzle-mysql"
import { SEMANTIC_BATCH_CONTRACT_ENTITY, runSemanticAtomicBatchContractTests, runSemanticAtomicBatchTypedTests } from "../../src/index.js"
import { mysqlAudit } from "../../fixtures/mysql/schema.js"
import { readThroughRepository, semanticContractDescriptor, semanticTypedDescriptor } from "../shared/semanticBatchEntities.js"
import { mysqlCertificationUrl, openMySqlFixture } from "./database.js"

const blob = customType<{ data: Uint8Array; driverData: Buffer }>({ dataType: () => "blob", toDriver: (value) => Buffer.from(value), fromDriver: (value) => new Uint8Array(value) })
const contractRows = mysqlTable("semantic_batch_contract_rows", { id: varchar("id", { length: 100 }).primaryKey(), status: varchar("status", { length: 100 }).notNull(), ownerId: varchar("owner_id", { length: 100 }).notNull(), version: int("version").notNull() })
const typedRows = mysqlTable("semantic_batch_typed_rows", {
  id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), label: varchar("label", { length: 255 }).notNull(), bornAt: datetime("born_at", { mode: "date", fsp: 3 }),
  big: bigint("big", { mode: "bigint" }), doc: json("doc"), note: varchar("note", { length: 255 }), blob: blob("blob"), version: int("version").notNull(),
})

let fixture: Awaited<ReturnType<typeof openMySqlFixture>>
// BIGINT values past 2^53 come back as exact strings (not rounded numbers) only with supportBigNumbers, as in the conformance suite.
let pool: mysql.Pool
let provider: ReturnType<typeof createDrizzleMySqlPersistenceProvider> & SemanticAtomicBatchProvider
let bare: ReturnType<typeof createDrizzleMySqlPersistenceProvider> & SemanticAtomicBatchProvider
const query = async <T>(sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as unknown as T[]
const run = async (sql: string, params: unknown[] = []) => { await pool.query(sql, params) }

beforeAll(async () => {
  fixture = await openMySqlFixture()
  pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 8, supportBigNumbers: true })
  const db = drizzle(pool)
  await run("DROP TABLE IF EXISTS semantic_batch_contract_rows")
  await run("DROP TABLE IF EXISTS semantic_batch_typed_rows")
  await run("CREATE TABLE semantic_batch_contract_rows (id VARCHAR(100) PRIMARY KEY, status VARCHAR(100) NOT NULL, owner_id VARCHAR(100) NOT NULL, version INT NOT NULL) ENGINE=InnoDB")
  await run("CREATE TABLE semantic_batch_typed_rows (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, label VARCHAR(255) NOT NULL, born_at DATETIME(3) NULL, big BIGINT NULL, doc JSON NULL, note VARCHAR(255) NULL, `blob` BLOB NULL, version INT NOT NULL) ENGINE=InnoDB")
  const registry = new DrizzleMySqlEntityRegistry()
    .register(semanticContractDescriptor, contractRows, { id: contractRows.id, status: contractRows.status, ownerId: contractRows.ownerId, version: contractRows.version })
    .register(semanticTypedDescriptor, typedRows, { id: typedRows.id, tenantId: typedRows.tenantId, label: typedRows.label, bornAt: typedRows.bornAt, big: typedRows.big, doc: typedRows.doc, note: typedRows.note, blob: typedRows.blob, version: typedRows.version })
  provider = createDrizzleMySqlPersistenceProvider({ db, registry, auditTable: mysqlAudit, tagGenerationStore: createMySqlTagGenerationStore(pool, "cache_generations") }) as never
  bare = createDrizzleMySqlPersistenceProvider({ db, registry }) as never
})
afterAll(async () => {
  await run("DROP TABLE IF EXISTS semantic_batch_contract_rows").catch(() => undefined)
  await run("DROP TABLE IF EXISTS semantic_batch_typed_rows").catch(() => undefined)
  await pool?.end()
  await fixture?.pool.end()
})

const reset = async (table: string) => { await run(`DELETE FROM ${table}`); await run("DELETE FROM audit"); await run("DELETE FROM cache_generations") }
const auditIds = async () => (await query<{ id: string }>("SELECT id FROM audit")).map((row) => row.id)

runSemanticAtomicBatchContractTests("MySQL", {
  createHarness: () => ({
    provider,
    async seed(rows) {
      await reset("semantic_batch_contract_rows")
      for (const row of rows) await run("INSERT INTO semantic_batch_contract_rows (id, status, owner_id, version) VALUES (?, ?, ?, ?)", [row.id, row.status, row.ownerId, row.version])
    },
    async readRows() { return (await query<{ id: string; status: string; owner_id: string; version: number }>("SELECT * FROM semantic_batch_contract_rows ORDER BY id")).map((row) => ({ id: row.id, status: row.status, ownerId: row.owner_id, version: row.version })) },
    readAuditIds: auditIds,
  }),
})

runSemanticAtomicBatchTypedTests("MySQL", {
  createHarness: () => ({
    provider,
    async seed(rows) {
      await reset("semantic_batch_typed_rows")
      const repository = provider.repository(semanticTypedDescriptor)
      for (const row of rows) await repository.insert(row)
    },
    readRows: () => readThroughRepository(provider.repository(semanticTypedDescriptor) as never),
    readAuditIds: auditIds,
  }),
})

describe("MySQL semantic atomic batch: transaction", () => {
  const entity = SEMANTIC_BATCH_CONTRACT_ENTITY
  const seed = async () => {
    await reset("semantic_batch_contract_rows")
    await run("INSERT INTO semantic_batch_contract_rows VALUES ('a', 'open', 'u1', 1)")
  }

  it("is offered by the provider outside a transaction only", async () => {
    expect(provider.capabilities.semanticAtomicBatch).toBe(true)
    expect(provider.capabilities).toMatchObject({ interactiveTransactions: true, atomicBatch: false })
    await (provider as never as { runInTransaction(work: (scoped: { capabilities: { semanticAtomicBatch?: boolean }; executeSemanticAtomicBatch?: unknown }) => Promise<void>): Promise<void> }).runInTransaction(async (scoped) => {
      expect(scoped.capabilities.semanticAtomicBatch).toBeUndefined()
      expect(scoped.executeSemanticAtomicBatch).toBeUndefined()
    })
  })

  it("advances a cache generation on the batch's own transaction, and a miss rolls the advance back", async () => {
    await seed()
    await provider.executeSemanticAtomicBatch([updateCommand({ entity, id: "a", values: { status: "x" } }), cacheGenerationCommand("tag:one")])
    await provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag:one")])
    expect(await query("SELECT scope, generation FROM cache_generations")).toEqual([{ scope: "tag:one", generation: 2 }])
    await expect(provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag:two"), deleteCommand({ entity, id: "missing" })])).rejects.toBeInstanceOf(ConflictError)
    expect(await query("SELECT scope FROM cache_generations")).toEqual([{ scope: "tag:one" }])
  })

  it("needs the store a command kind writes, and refuses a bare provider", async () => {
    await seed()
    await expect(bare.executeSemanticAtomicBatch([updateCommand({ entity, id: "a", values: { status: "x" } }), cacheGenerationCommand("t")])).rejects.toBeInstanceOf(ConfigurationError)
    expect(await query("SELECT status FROM semantic_batch_contract_rows")).toEqual([{ status: "open" }])
  })

  it("serializes concurrent batches fenced on the same version: exactly one commits", async () => {
    await seed()
    const outcomes = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => provider.executeSemanticAtomicBatch([updateCommand({ entity, id: "a", expectedVersion: 1, values: { status: `w${index}` } })])))
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
    for (const outcome of outcomes.filter((candidate) => candidate.status === "rejected")) expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError)
    expect(await query("SELECT version FROM semantic_batch_contract_rows")).toEqual([{ version: 2 }])
  })

  it("counts an update that changes nothing as a match, not a miss", async () => {
    await seed()
    await expect(provider.executeSemanticAtomicBatch([updateCommand({ entity, id: "a", values: { status: "open" } })])).resolves.toEqual([{ kind: "update", result: { affectedRows: 1 } }])
  })

  it("reports a duplicate key as ConflictError without the index or table name", async () => {
    await seed()
    const error = await provider.executeSemanticAtomicBatch([insertCommand({ entity, values: { id: "a", status: "dup", ownerId: "u1", version: 1 } })]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConflictError)
    expect(JSON.stringify((error as ConflictError).details)).not.toContain("semantic_batch")
  })
})

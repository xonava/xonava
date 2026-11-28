import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { bigint, customType, integer, jsonb, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { ConfigurationError, ConflictError } from "@xonava/core/domain"
import { cacheGenerationCommand, deleteCommand, insertCommand, updateCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { DrizzleEntityRegistry, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { SEMANTIC_BATCH_CONTRACT_ENTITY, runSemanticAtomicBatchContractTests, runSemanticAtomicBatchTypedTests } from "../../src/index.js"
import { readThroughRepository, semanticContractDescriptor, semanticTypedDescriptor } from "../shared/semanticBatchEntities.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "semantic_batch_it"
const schema = pgSchema(SCHEMA)
const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({ dataType: () => "bytea", toDriver: (value) => Buffer.from(value), fromDriver: (value) => new Uint8Array(value) })
const contractRows = schema.table("contract_rows", { id: text("id").primaryKey(), status: text("status").notNull(), ownerId: text("owner_id").notNull(), version: integer("version").notNull() })
const typedRows = schema.table("typed_rows", {
  id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), label: text("label").notNull(), bornAt: timestamp("born_at", { withTimezone: true, precision: 3, mode: "date" }),
  big: bigint("big", { mode: "bigint" }), doc: jsonb("doc"), note: text("note"), blob: bytea("blob"), version: integer("version").notNull(),
})
const audit = schema.table("audit", {
  id: text("id").primaryKey(), createdAt: timestamp("created_at", { withTimezone: true }).notNull(), tenantId: text("tenant_id"), action: text("action").notNull(), resourceType: text("resource_type").notNull(),
  resourceId: text("resource_id").notNull(), actorId: text("actor_id").notNull(), actorType: text("actor_type").notNull(), impersonatedByAdminId: text("impersonated_by_admin_id"),
  oldValue: text("old_value"), newValue: text("new_value"), metadata: text("metadata"),
})
const generations = schema.table("tag_generations", { tag: text("tag").primaryKey(), generation: integer("generation").notNull() })

const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
let provider: ReturnType<typeof createDrizzlePersistenceProvider> & SemanticAtomicBatchProvider
let bare: ReturnType<typeof createDrizzlePersistenceProvider> & SemanticAtomicBatchProvider

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await pool.query(`CREATE SCHEMA ${SCHEMA}`)
  await pool.query(`CREATE TABLE ${SCHEMA}.contract_rows (id text PRIMARY KEY, status text NOT NULL, owner_id text NOT NULL, version integer NOT NULL)`)
  await pool.query(`CREATE TABLE ${SCHEMA}.typed_rows (id text PRIMARY KEY, tenant_id text NOT NULL, label text NOT NULL, born_at timestamptz(3), big bigint, doc jsonb, note text, blob bytea, version integer NOT NULL)`)
  await pool.query(`CREATE TABLE ${SCHEMA}.audit (id text PRIMARY KEY, created_at timestamptz NOT NULL, tenant_id text, action text NOT NULL, resource_type text NOT NULL, resource_id text NOT NULL, actor_id text NOT NULL, actor_type text NOT NULL, impersonated_by_admin_id text, old_value text, new_value text, metadata text)`)
  await pool.query(`CREATE TABLE ${SCHEMA}.tag_generations (tag text PRIMARY KEY, generation integer NOT NULL)`)
  const registry = new DrizzleEntityRegistry()
    .register(semanticContractDescriptor, contractRows, { id: contractRows.id, status: contractRows.status, ownerId: contractRows.ownerId, version: contractRows.version })
    .register(semanticTypedDescriptor, typedRows, { id: typedRows.id, tenantId: typedRows.tenantId, label: typedRows.label, bornAt: typedRows.bornAt, big: typedRows.big, doc: typedRows.doc, note: typedRows.note, blob: typedRows.blob, version: typedRows.version })
  provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry, auditTable: audit, tagGenerationTable: generations }) as never
  bare = createDrizzlePersistenceProvider({ db: drizzle(pool), registry }) as never
})
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined)
  await pool.end()
})

const auditIds = async () => (await pool.query<{ id: string }>(`SELECT id FROM ${SCHEMA}.audit`)).rows.map((row) => row.id)

runSemanticAtomicBatchContractTests("PostgreSQL", {
  createHarness: () => ({
    provider,
    async seed(rows) {
      await pool.query(`TRUNCATE ${SCHEMA}.contract_rows, ${SCHEMA}.audit, ${SCHEMA}.tag_generations`)
      for (const row of rows) await pool.query(`INSERT INTO ${SCHEMA}.contract_rows (id, status, owner_id, version) VALUES ($1, $2, $3, $4)`, [row.id, row.status, row.ownerId, row.version])
    },
    async readRows() { return (await pool.query<{ id: string; status: string; owner_id: string; version: number }>(`SELECT * FROM ${SCHEMA}.contract_rows ORDER BY id`)).rows.map((row) => ({ id: row.id, status: row.status, ownerId: row.owner_id, version: row.version })) },
    readAuditIds: auditIds,
  }),
})

runSemanticAtomicBatchTypedTests("PostgreSQL", {
  createHarness: () => ({
    provider,
    async seed(rows) {
      await pool.query(`TRUNCATE ${SCHEMA}.typed_rows, ${SCHEMA}.audit, ${SCHEMA}.tag_generations`)
      const repository = provider.repository(semanticTypedDescriptor)
      for (const row of rows) await repository.insert(row)
    },
    readRows: () => readThroughRepository(provider.repository(semanticTypedDescriptor) as never),
    readAuditIds: auditIds,
  }),
})

describe("PostgreSQL semantic atomic batch: transaction", () => {
  const entity = SEMANTIC_BATCH_CONTRACT_ENTITY
  const seed = async () => {
    await pool.query(`TRUNCATE ${SCHEMA}.contract_rows, ${SCHEMA}.audit, ${SCHEMA}.tag_generations`)
    await pool.query(`INSERT INTO ${SCHEMA}.contract_rows VALUES ('a', 'open', 'u1', 1)`)
  }

  it("is offered by the provider outside a transaction only", async () => {
    expect(provider.capabilities.semanticAtomicBatch).toBe(true)
    expect(provider.capabilities).toMatchObject({ interactiveTransactions: true, atomicBatch: false })
    await (provider as never as { runInTransaction(work: (scoped: { capabilities: { semanticAtomicBatch?: boolean }; executeSemanticAtomicBatch?: unknown }) => Promise<void>): Promise<void> }).runInTransaction(async (scoped) => {
      expect(scoped.capabilities.semanticAtomicBatch).toBeUndefined()
      expect(scoped.executeSemanticAtomicBatch).toBeUndefined()
    })
  })

  it("advances a cache generation in the same transaction, and a miss rolls the advance back", async () => {
    await seed()
    await provider.executeSemanticAtomicBatch([updateCommand({ entity, id: "a", values: { status: "x" } }), cacheGenerationCommand("tag:one")])
    await provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag:one")])
    expect((await pool.query(`SELECT tag, generation FROM ${SCHEMA}.tag_generations`)).rows).toEqual([{ tag: "tag:one", generation: 2 }])
    await expect(provider.executeSemanticAtomicBatch([cacheGenerationCommand("tag:two"), deleteCommand({ entity, id: "missing" })])).rejects.toBeInstanceOf(ConflictError)
    expect((await pool.query(`SELECT tag FROM ${SCHEMA}.tag_generations`)).rows).toEqual([{ tag: "tag:one" }])
  })

  it("needs the table a command kind writes, and says so before opening a transaction for the others", async () => {
    await seed()
    await expect(bare.executeSemanticAtomicBatch([updateCommand({ entity, id: "a", values: { status: "x" } }), cacheGenerationCommand("t")])).rejects.toBeInstanceOf(ConfigurationError)
    expect((await pool.query(`SELECT status FROM ${SCHEMA}.contract_rows`)).rows).toEqual([{ status: "open" }])
  })

  it("serializes two concurrent batches fenced on the same version: exactly one commits", async () => {
    await seed()
    const outcomes = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => provider.executeSemanticAtomicBatch([updateCommand({ entity, id: "a", expectedVersion: 1, values: { status: `w${index}` } })])))
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
    for (const outcome of outcomes.filter((candidate) => candidate.status === "rejected")) expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError)
    expect((await pool.query(`SELECT version FROM ${SCHEMA}.contract_rows`)).rows).toEqual([{ version: 2 }])
  })

  it("reports a unique violation as ConflictError carrying the mapped field only", async () => {
    await seed()
    const error = await provider.executeSemanticAtomicBatch([insertCommand({ entity, values: { id: "a", status: "dup", ownerId: "u1", version: 1 } })]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConflictError)
    expect(JSON.stringify((error as ConflictError).details)).not.toContain("contract_rows")
  })
})

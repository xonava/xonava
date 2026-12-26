import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { pgSchema, text as text_ } from "drizzle-orm/pg-core"
import { createDrizzleAuditSinkFactory, createDrizzlePersistenceProvider, createDrizzlePgAuditChain } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { createOperationContext, runOperation, type StandardMutationOperationDefinition } from "@xonava/core/operation"
import { auditCommand, type InteractiveTransactionProvider, type SemanticAtomicBatchProvider, type UnversionedEntityDescriptor } from "@xonava/core/persistence"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineAuditInlineScenarios, inlineKeyring, inlineRecord, inlineSealer } from "../shared/auditInline.js"
import { allowUnrestricted } from "../shared/allowUnrestricted.js"

const SCHEMA = "df_audit_inline"
const items = pgSchema(SCHEMA).table("items", { id: text_("id").primaryKey() })
const item: UnversionedEntityDescriptor<{ id: string }> = { name: "item", primaryKey: "id", fields: { id: { type: "string" } } }
const { auditRecords: audit, auditChainMarkers: markers, auditChainHeads: heads } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL audit linking in the transaction", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 24 })
  const db = drizzle(pool)
  const inline = { keyring: inlineKeyring, markers, heads }
  const registry = { get: (name: string) => (name === "item" ? { table: items, columnMap: { id: items.id } } : undefined) }
  const provider = createDrizzlePersistenceProvider({ db, registry, auditTable: audit, auditSealer: inlineSealer, auditInline: inline } as never) as unknown as InteractiveTransactionProvider & SemanticAtomicBatchProvider
  const factory = createDrizzleAuditSinkFactory(audit, inlineSealer, inline)
  const chain = createDrizzlePgAuditChain({ db, table: audit, markers, heads, keyring: inlineKeyring })
  const text = (statement: string) => { let n = 0; return statement.replaceAll("{audit}", `${SCHEMA}.audit_records`).replace(/\?/g, () => `$${++n}`) }
  const reset = async () => { await pool.query(`TRUNCATE ${SCHEMA}.audit_records, ${SCHEMA}.audit_chain_markers, ${SCHEMA}.audit_chain_heads`) }
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["audit"]); await pool.query(`CREATE TABLE ${SCHEMA}.items (id text PRIMARY KEY)`) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  defineAuditInlineScenarios({
    label: "postgres",
    write: async (records) => { await provider.executeSemanticAtomicBatch(records.map(auditCommand)) },
    writeThenFail: async (records) => { await provider.runInTransaction(async (scoped) => { for (const record of records) await factory.create(scoped).write(record); throw new Error("business failure") }) },
    link: () => chain.link(),
    verify: () => chain.verify(),
    exec: async (statement, params = []) => { await pool.query(text(statement), params) },
    query: async (statement, params = []) => (await pool.query(text(statement), params)).rows,
    reset,
  })

  const scope = { kind: "tenant" as const, tenantId: "acme" }
  const actor = { id: "user-1", kind: "human" as const, authentication: { kind: "authenticated" as const, method: "session" as const, authenticatedAt: "2026-09-10T00:00:00.000Z" } }
  const environment = (auditSinkFactory = factory) => ({
    ...createOperationContext({ persistence: provider, runtimeCapabilities: { deferredExecution: false, cache: false }, auditSinkFactory }),
    request: { requestId: "req-1", correlationId: "cor-1", identity: { actor, subject: actor }, scope, scopeId: encodeExecutionScopeId(scope) } as never,
  })
  const audited = (key: string, extra: Partial<StandardMutationOperationDefinition<Record<string, never>, string>> = {}): StandardMutationOperationDefinition<Record<string, never>, string> => ({
    key, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allowUnrestricted("id"), atomicity: { kind: "standard", mode: "required" },
    audit: { action: `${key}.done`, resourceType: "item", auditGuarantee: "atomic", required: true, link: "transaction", resolveResourceId: () => "item-1" },
    execute: async () => "ok",
    ...extra,
  })
  const actions = async () => (await pool.query(`SELECT action, chain_seq FROM ${SCHEMA}.audit_records ORDER BY chain_seq`)).rows.map((row) => [row.action as string, Number(row.chain_seq)])

  it("an operation links after its own work, savepoints and nested operations included, and a rolled back step is not linked", async () => {
    await reset()
    const child = audited("child")
    await runOperation({
      operation: environment(),
      definition: audited("parent", {
        atomicity: { kind: "standard", mode: "required", savepoints: true },
        execute: async ({ operation }) => {
          await operation.invoke(child, {})
          await operation.savepoint(async (step) => { await step.invoke(audited("dropped"), {}); throw new Error("undo the step") }).catch(() => undefined)
          // Nothing is linked while the operation still runs: the head lock is not held during its work.
          expect((await pool.query(`SELECT count(*) AS n FROM ${SCHEMA}.audit_chain_heads`)).rows[0].n).toBe("0")
          return "ok"
        },
      }),
      input: {},
    })
    expect(await actions()).toEqual([["child.done", 1], ["parent.done", 2]])
    expect(await chain.verify()).toMatchObject({ status: "verified", findings: [] })
  })

  it("a lost serialization race is run again by the whole-operation retry, and both records are linked", async () => {
    await reset()
    let arrived = 0
    let release!: () => void
    const both = new Promise<void>((resolve) => { release = resolve })
    let attempts = 0
    const operation = audited("serial", {
      atomicity: { kind: "standard", mode: "required", transactionOptions: { isolationLevel: "serializable" }, retry: { maxAttempts: 5, on: ["serialization_failure", "deadlock"], backoff: { initialMs: 10, maxMs: 100 } } },
      execute: async ({ operation: context }) => {
        attempts += 1
        // Both take their snapshot before either links.
        await context.persistence.repository(item).findById("item-1")
        if (++arrived === 2) release()
        await both
        return "ok"
      },
    })
    await Promise.all([runOperation({ operation: environment(), definition: operation, input: {} }), runOperation({ operation: environment(), definition: operation, input: {} })])
    expect((await actions()).map(([, seq]) => seq)).toEqual([1, 2])
    expect(attempts).toBeGreaterThanOrEqual(2)
  })

  it("is refused before the business write when the sink cannot link, and by a sink outside a transaction", async () => {
    await reset()
    let ran = false
    const operation = audited("unlinkable", { execute: async () => { ran = true; return "ok" } })
    await expect(runOperation({ operation: environment(createDrizzleAuditSinkFactory(audit, inlineSealer)), definition: operation, input: {} })).rejects.toThrow(/does not link/)
    expect(ran).toBe(false)
    await expect(factory.create(provider).write(inlineRecord("outside", "acme"))).rejects.toThrow(/inside a transaction/)
    expect(() => createDrizzleAuditSinkFactory(audit, undefined, inline)).toThrow(/needs a sealer/)
    expect((await pool.query(`SELECT count(*) AS n FROM ${SCHEMA}.audit_records`)).rows[0].n).toBe("0")
  })
})

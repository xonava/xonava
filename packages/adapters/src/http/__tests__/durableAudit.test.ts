import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { defineEntity } from "@xonava/core/entity"
import { evaluatePredicate, type PredicateNode } from "@xonava/core/domain"
import type { OutboxRecord } from "@xonava/core/events"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { CRUD } from "../crud"
import { setRequestErrorReporter } from "../requestErrorReporter"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { grantingIdempotencyPort } from "./testIdempotency"

type Row = { id: string; tenantId: string; name: string; version: number }

function app(interactive: boolean, audit: Record<string, unknown> = {}) {
  const rows = new Map<string, Row>()
  const staged: OutboxRecord[] = []
  const best: string[] = []
  const select = (filter?: PredicateNode) => [...rows.values()].filter(row => !filter || evaluatePredicate(row, filter))
  const repository = {
    findById: async (id: string) => rows.get(id) ?? null,
    findOneWhere: async (filter: PredicateNode) => select(filter)[0] ?? null,
    findMany: async ({ filter }: { filter?: PredicateNode }) => ({ rows: select(filter), rowCount: select(filter).length, page: 1, pageSize: 20 }),
    insert: async (data: Row) => { rows.set(data.id, { ...data }); return { ...data } },
    updateOneWhereReturning: async (filter: PredicateNode, patch: Partial<Row>) => {
      const current = select(filter)[0]
      if (!current) return null
      const updated = { ...current, ...patch, version: current.version + 1 }
      rows.set(updated.id, updated)
      return { ...updated }
    },
    deleteWhere: async (filter: PredicateNode) => {
      const matches = select(filter)
      for (const row of matches) rows.delete(row.id)
      return { deletedCount: matches.length }
    },
  }
  const batch = vi.fn(async (plan: { commands: readonly unknown[] }) => { void plan; rows.set("batched", { id: "batched", tenantId: "tenant-1", name: "n", version: 1 }) })
  const persistence = {
    dialect: "test",
    capabilities: { interactiveTransactions: interactive, atomicBatch: !interactive, semanticAtomicBatch: !interactive, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 },
    repository: () => repository,
    ...(interactive ? { runInTransaction: async (work: (provider: PersistenceProvider) => Promise<unknown>) => work(persistence) } : { atomicBatch: batch, executeSemanticAtomicBatch: async (commands: { commands: readonly unknown[] }) => { await batch(commands); return { results: [] } } }),
  } as unknown as PersistenceProvider
  const entity = defineEntity<Row, { name: string }, { name: string }>({
    moduleKey: "durable.people",
    entity: { name: "person", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    cache: false, audit: { auditGuarantee: "durable", ...audit },
    validation: { createBody: z.object({ name: z.string() }), updateBody: z.object({ name: z.string() }), idParams: z.object({ id: z.string() }) },
  } as never)
  const handlers = CRUD(entity as never, {
    adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: grantingIdempotencyPort, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: async ({ moduleKey }) => allowAllAbacBundle(moduleKey) },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "tenant-1" }), "durable.people"),
    scope: { scope: "tenant" },
    createPersistence: () => persistence,
    getCacheAdapter: vi.fn(),
    auditSinkFactory: () => ({ write: async (record) => { best.push(record.action) } }),
    outboxSinkFactory: () => ({ append: async (record) => { staged.push(record) } }),
  })
  const errors: unknown[] = []
  const send = async (method: "create" | "update" | "delete", body?: unknown, id?: string) => {
    const request = new Request(`https://durable.test/people${id ? `/${id}` : ""}`, {
      method: method === "create" ? "POST" : method === "update" ? "PATCH" : "DELETE",
      headers: { "content-type": "application/json", "idempotency-key": `${method}-1`, ...(id ? { "if-match": method === "update" ? "1" : "2" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    setRequestErrorReporter(request, ((error: unknown) => { errors.push(error) }) as never)
    return method === "create" ? handlers.create(request) : handlers[method](request, { params: Promise.resolve({ id: id! }) })
  }
  return { send, rows, staged, best, batch, errors }
}

describe("durable audit on generated writes", () => {
  it("stages create, update and delete in the outbox on a provider with transactions", async () => {
    const people = app(true)
    const created = await people.send("create", { name: "Ann" })
    expect(created.status).toBe(201)
    const { id } = await created.json() as Row
    expect((await people.send("update", { name: "Anna" }, id)).status).toBe(200)
    expect((await people.send("delete", undefined, id)).status).toBeLessThan(300)
    expect(people.rows.size).toBe(0)
    expect(people.staged.map(record => (record.payload as { action: string }).action)).toEqual(["person.created", "person.updated", "person.deleted"])
    expect(people.best).toEqual([])
  })

  it("refuses with what, why and fix on a provider without transactions, writing nothing", async () => {
    const people = app(false)
    const response = await people.send("create", { name: "Ann" })
    expect(response.status).toBe(500)
    expect(people.errors).toHaveLength(1)
    expect(String(people.errors[0])).toMatch(/Entity "person".*durable audit.*no interactive transactions.*Fix: use the "atomic"/)
    expect(people.batch).not.toHaveBeenCalled()
    expect(people.staged).toEqual([])
    expect(people.rows.size).toBe(0)
  })

  it("takes the declared best-effort fallback of an optional durable audit on a provider without transactions", async () => {
    const people = app(false, { required: false, fallbackAuditGuarantee: "best-effort" })
    await people.send("create", { name: "Ann" })
    // The write reached the batch (the fake returns no results for it; the shared integration suite proves the whole path).
    expect(people.errors.map(String).join()).not.toMatch(/durable audit|Atomic-batch fallback/)
    expect(people.batch).toHaveBeenCalledTimes(1)
    // The batch carries the entry itself, so the fallback drops nothing.
    expect(JSON.stringify(people.batch.mock.calls)).toContain("person.created")
    expect(people.staged).toEqual([])
  })
})

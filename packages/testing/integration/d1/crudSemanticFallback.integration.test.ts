import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { z } from "zod"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { defineEntity } from "@xonava/core/entity"
import type { VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createTenantScopedPersistenceProvider } from "@xonava/core/persistence"
import { DrizzleEntityRegistry, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-d1"
import { xonavaIdempotencyAssertions } from "@xonava/adapters/drizzle-d1/schema"
import { CRUD } from "../../../adapters/src/http/crud.js"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { inMemoryIdempotencyPort } from "../../tests/inMemoryIdempotencyPort.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

type Item = { id: string; tenantId: string; name: string; version: number }
const items = sqliteTable("csf_items", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), version: integer("version").notNull() })
const descriptor: VersionedEntityDescriptor<Item> = { name: "csfItem", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } } }
const bodies = { createBody: z.object({ name: z.string() }), updateBody: z.object({ name: z.string() }), idParams: z.object({ id: z.string() }) }

let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>
const rows = async () => ((await fixture.db.prepare("SELECT id, tenant_id AS tenantId, name, version FROM csf_items ORDER BY id").all()).results ?? []) as Item[]
const run = async (sql: string, ...params: unknown[]) => { await fixture.db.prepare(sql).bind(...params).run() }

beforeAll(async () => {
  fixture = await openShippedD1Database()
  await fixture.db.exec("CREATE TABLE csf_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL)")
  const registry = new DrizzleEntityRegistry().register(descriptor, items, { id: items.id, tenantId: items.tenantId, name: items.name, version: items.version })
  provider = createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry, mutationAssertionTable: xonavaIdempotencyAssertions } as never)
})
afterAll(async () => { await fixture?.close() })
beforeEach(async () => { await run("DELETE FROM csf_items") })

function handlers(crud: Record<string, unknown> = {}) {
  const moduleKey = "csf.items"
  const runtime = {
    adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: inMemoryIdempotencyPort, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey: key }: { moduleKey: string }) => allowAllAbacBundle(key) },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "tenant-1" }), moduleKey),
    scope: { scope: "tenant" } as const,
    // The tenant-scoped provider, as the HTTP layer hands it out.
    createPersistence: () => createTenantScopedPersistenceProvider(provider, "tenant-1"),
    getCacheAdapter: () => Promise.reject(new Error("cache is disabled")),
  }
  return CRUD(defineEntity<Item, { name: string }, { name: string }>({
    moduleKey, entity: descriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, validation: bodies, ...(Object.keys(crud).length > 0 ? { crud } : {}),
  } as never), runtime as never)
}
let keys = 0
const request = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request("https://example.test/items", { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { ...(method === "GET" ? {} : { "idempotency-key": `csf-${++keys}` }), "content-type": "application/json", ...headers } })
const params = (id: string) => ({ params: Promise.resolve({ id }) })
const seed = (id: string, tenantId = "tenant-1", version = 1) => run("INSERT INTO csf_items VALUES (?, ?, 'before', ?)", id, tenantId, version)

describe("D1: the CRUD handlers run on semantic atomic-batch commands", () => {
  it("creates, updates and deletes through the semantic batch with the framework's own version handling", async () => {
    const h = handlers()
    const created = await h.create(request("POST", { name: "one" }))
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    expect(await rows()).toEqual([{ id, tenantId: "tenant-1", name: "one", version: 1 }])
    const updated = await h.update(request("PATCH", { name: "two" }, { "if-match": '"1"' }), params(id))
    expect(updated.status).toBe(200)
    expect(await updated.json()).toMatchObject({ id, name: "two", version: 2 })
    const deleted = await h.delete(request("DELETE", undefined, { "if-match": '"2"' }), params(id))
    expect(deleted.status).toBe(200)
    expect(await rows()).toEqual([])
  })

  describe("delete keeps its HTTP semantics", () => {
    it("answers 404 for a row that does not exist", async () => {
      const response = await handlers().delete(request("DELETE", undefined, { "if-match": '"1"' }), params("missing"))
      expect(response.status).toBe(404)
    })

    it("answers 404 for another tenant's row and leaves it alone", async () => {
      await seed("theirs", "tenant-2")
      const response = await handlers().delete(request("DELETE", undefined, { "if-match": '"1"' }), params("theirs"))
      expect(response.status).toBe(404)
      expect(await rows()).toHaveLength(1)
    })

    it("answers 409 for a stale If-Match and leaves the row alone", async () => {
      await seed("a", "tenant-1", 3)
      const response = await handlers().delete(request("DELETE", undefined, { "if-match": '"2"' }), params("a"))
      expect(response.status).toBe(409)
      expect(await rows()).toEqual([{ id: "a", tenantId: "tenant-1", name: "before", version: 3 }])
    })

    it("answers 428 without an If-Match for a versioned entity", async () => {
      await seed("a")
      const response = await handlers().delete(request("DELETE"), params("a"))
      expect(response.status).toBe(428)
      expect(await rows()).toHaveLength(1)
    })

    it("answers 409 when the row disappears between the read and the batch: the guard fails the batch, as the opaque batch's did", async () => {
      await seed("a")
      const h = handlers({ delete: { beforeDelete: async () => { await run("DELETE FROM csf_items WHERE id = 'a'") } } })
      const response = await h.delete(request("DELETE", undefined, { "if-match": '"1"' }), params("a"))
      expect(response.status).toBe(409)
    })

    it("answers 409 when another writer bumps the version between the read and the batch", async () => {
      await seed("a")
      const h = handlers({ delete: { beforeDelete: async () => { await run("UPDATE csf_items SET version = version + 1 WHERE id = 'a'") } } })
      const response = await h.delete(request("DELETE", undefined, { "if-match": '"1"' }), params("a"))
      expect(response.status).toBe(409)
      expect(await rows()).toEqual([{ id: "a", tenantId: "tenant-1", name: "before", version: 2 }])
    })
  })

  describe("update", () => {
    it("answers 409 for a stale If-Match and 404 for another tenant's row, writing nothing", async () => {
      await seed("a", "tenant-1", 2)
      await seed("theirs", "tenant-2")
      const h = handlers()
      expect((await h.update(request("PATCH", { name: "x" }, { "if-match": '"1"' }), params("a"))).status).toBe(409)
      expect((await h.update(request("PATCH", { name: "x" }, { "if-match": '"1"' }), params("theirs"))).status).toBe(404)
      expect((await rows()).map((row) => row.name)).toEqual(["before", "before"])
    })

    it("answers 409 when the row changes between the read and the batch", async () => {
      await seed("a")
      const h = handlers({ update: { transformInput: async ({ input }: { input: object }) => { await run("UPDATE csf_items SET version = version + 1 WHERE id = 'a'"); return input } } })
      expect((await h.update(request("PATCH", { name: "x" }, { "if-match": '"1"' }), params("a"))).status).toBe(409)
      expect((await rows())[0]).toMatchObject({ name: "before", version: 2 })
    })
  })

  describe("writable fields are enforced on D1 as on every provider", () => {
    it("refuses a create whose transformed body writes a field the entity does not declare, and writes nothing", async () => {
      const h = handlers({ create: { transformInput: async ({ input }: { input: object }) => ({ ...input, notDeclared: "x" }) } })
      const response = await h.create(request("POST", { name: "one" }))
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(response.status).toBeLessThan(500)
      expect(await rows()).toEqual([])
    })

    it("refuses an update whose transformed patch writes a field the entity does not declare, and writes nothing", async () => {
      await seed("a")
      const h = handlers({ update: { transformInput: async ({ input }: { input: object }) => ({ ...input, notDeclared: "x" }) } })
      const response = await h.update(request("PATCH", { name: "x" }, { "if-match": '"1"' }), params("a"))
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(response.status).toBeLessThan(500)
      expect(await rows()).toEqual([{ id: "a", tenantId: "tenant-1", name: "before", version: 1 }])
    })
  })
})

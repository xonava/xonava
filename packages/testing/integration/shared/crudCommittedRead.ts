import { describe, expect, it } from "vitest"
import { z } from "zod"
import { defineEntity } from "@xonava/core/entity"
import type { EntityDescriptor, PersistenceProvider, VersionedEntityDescriptor } from "@xonava/core/persistence"
import { CRUD } from "../../../adapters/src/http/crud.js"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { Predicate } from "@xonava/core/domain"
import type { IdempotencyPort } from "@xonava/core/events"
import { inMemoryIdempotencyPort } from "../../tests/inMemoryIdempotencyPort"

/**
 * Built-in CRUD create/update must answer with the committed row. The initial
 * response is built inside the operation's transaction, so a driver that gives
 * each connection its own transaction visibility (PostgreSQL, MySQL) must
 * still return the row, for tenant-scoped and platform-scoped entities alike.
 */
export type CrudCommittedReadDriver = {
  /** Provider whose registry maps the entities "ccrTenantItem" and "ccrPlatformItem" to tables (id, [tenant_id], name, version). */
  provider(): PersistenceProvider
  /** The dialect's real idempotency store. Without it the suite uses the accept-everything port, which replays nothing. */
  idempotencyPort?(): IdempotencyPort<unknown>
}

type TenantRow = { id: string; tenantId: string; name: string; version: number }
type PlatformRow = { id: string; name: string; version: number }

const tenantFields = { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } } as const
const platformFields = { id: { type: "string" }, name: { type: "string" }, version: { type: "number" } } as const
const bodies = {
  createBody: z.object({ name: z.string() }),
  updateBody: z.object({ name: z.string() }),
  idParams: z.object({ id: z.string() }),
}

export const CRUD_COMMITTED_READ_TENANT_ENTITY = "ccrTenantItem"
export const CRUD_COMMITTED_READ_PLATFORM_ENTITY = "ccrPlatformItem"
export const crudCommittedReadTenantDescriptor: EntityDescriptor<TenantRow> = { name: CRUD_COMMITTED_READ_TENANT_ENTITY, primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: tenantFields }
export const crudCommittedReadPlatformDescriptor: EntityDescriptor<PlatformRow> = { name: CRUD_COMMITTED_READ_PLATFORM_ENTITY, primaryKey: "id", versionField: "version", fields: platformFields }

type NamedRow = { id: string; name: string }

/**
 * A `projectCommittedResult` hook that re-reads the written row through its
 * context persistence and returns a field derived from what it read. The field
 * is absent from the response unless the hook saw the just-written row.
 */
const projectHookSawRow = async ({ result, context }: { result: NamedRow; context: { persistence: { repository: (entity: never) => { findById: (id: string) => Promise<NamedRow | null> } } } }, descriptor: unknown) => {
  const reread = await context.persistence.repository(descriptor as never).findById(result.id)
  return { ...result, hookSaw: reread ? `saw:${reread.name}` : "missing" }
}

export function crudCommittedReadHandlers(driver: CrudCommittedReadDriver, kind: "tenant" | "platform") { return handlersFor(driver, kind) }

function handlersFor(driver: CrudCommittedReadDriver, kind: "tenant" | "platform", withHook = false, validation: typeof bodies = bodies) {
  const session = kind === "tenant" ? trustedSession({ kind: "tenant", tenantId: "tenant-1" }) : trustedSession({ kind: "platform", platformKey: "test" })
  const moduleKey = `ccr.${kind}`
  const runtime = {
    adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: (driver.idempotencyPort ?? inMemoryIdempotencyPort) as never, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey: key }: { moduleKey: string }) => allowAllAbacBundle(key) },
    requestNormalization: canonicalRequestNormalization(session, moduleKey),
    scope: { scope: kind } as const,
    createPersistence: () => driver.provider(),
    getCacheAdapter: () => Promise.reject(new Error("cache is disabled")),
  }
  return kind === "tenant"
    ? CRUD(defineEntity<TenantRow, { name: string }, { name: string }>({
        moduleKey,
        entity: crudCommittedReadTenantDescriptor,
        entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, validation,
        ...(withHook ? { entity: { ...crudCommittedReadTenantDescriptor, fields: { ...tenantFields, hookSaw: { type: "string" } } } as never, crud: { create: { projectCommittedResult: (args: never) => projectHookSawRow(args, crudCommittedReadTenantDescriptor) }, update: { projectCommittedResult: (args: never) => projectHookSawRow(args, crudCommittedReadTenantDescriptor) } } as never } : {}),
      }), runtime as never)
    : CRUD(defineEntity<PlatformRow, { name: string }, { name: string }>({
        moduleKey,
        entity: crudCommittedReadPlatformDescriptor,
        entityScope: { kind: "platform", acknowledged: true }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, validation,
        ...(withHook ? { entity: { ...crudCommittedReadPlatformDescriptor, fields: { ...platformFields, hookSaw: { type: "string" } } } as never, crud: { create: { projectCommittedResult: (args: never) => projectHookSawRow(args, crudCommittedReadPlatformDescriptor) }, update: { projectCommittedResult: (args: never) => projectHookSawRow(args, crudCommittedReadPlatformDescriptor) } } as never } : {}),
      }), runtime as never)
}

export const crudJson = (method: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://example.test/items", { method, body: JSON.stringify(body), headers: { ...(method === "GET" ? {} : { "idempotency-key": crypto.randomUUID() }), "content-type": "application/json", ...headers } })

export function defineCrudCommittedReadSuite(label: string, driver: CrudCommittedReadDriver): void {
  describe(`${label}: built-in CRUD reads the committed row inside the writing transaction`, () => {
    for (const kind of ["tenant", "platform"] as const) {
      it(`create answers the created ${kind}-scoped row`, async () => {
        const handlers = handlersFor(driver, kind)
        const response = await handlers.create(crudJson("POST", { name: "created" }))
        const body = await response.json() as Record<string, unknown>
        expect(body).not.toHaveProperty("error")
        expect(response.status).toBe(201)
        expect(body).not.toHaveProperty("reason")
        expect(body).toMatchObject({ name: "created", version: 1 })
        expect(typeof body.id).toBe("string")
      })

      it(`update answers the updated ${kind}-scoped row`, async () => {
        const handlers = handlersFor(driver, kind)
        // Seed directly so the update test does not depend on create's response.
        const seed = kind === "tenant" ? { id: `seed-${kind}-${crypto.randomUUID()}`, tenantId: "tenant-1", name: "before", version: 1 } : { id: `seed-${kind}-${crypto.randomUUID()}`, name: "before", version: 1 }
        const created = { id: seed.id }
        await driver.provider().repository((kind === "tenant" ? crudCommittedReadTenantDescriptor : crudCommittedReadPlatformDescriptor) as VersionedEntityDescriptor<Record<string, unknown>>).insert(seed as never)
        const response = await handlers.update(crudJson("PATCH", { name: "after" }, { "if-match": '"1"' }), { params: Promise.resolve({ id: created.id }) })
        const body = await response.json() as Record<string, unknown>
        expect(body).not.toHaveProperty("error")
        expect(response.status).toBe(200)
        expect(body).not.toHaveProperty("reason")
        expect(body).toMatchObject({ id: created.id, name: "after", version: 2 })
      })

      it(`update with nothing to change is refused with 400 before any write (${kind}-scoped)`, async () => {
        const handlers = handlersFor(driver, kind, false, { ...bodies, updateBody: z.object({ name: z.string().optional() }) as never })
        const seed = kind === "tenant" ? { id: `empty-${kind}-${crypto.randomUUID()}`, tenantId: "tenant-1", name: "before", version: 1 } : { id: `empty-${kind}-${crypto.randomUUID()}`, name: "before", version: 1 }
        const descriptor = (kind === "tenant" ? crudCommittedReadTenantDescriptor : crudCommittedReadPlatformDescriptor) as VersionedEntityDescriptor<Record<string, unknown>>
        await driver.provider().repository(descriptor).insert(seed as never)
        // `{}`, a body whose only field is undefined (dropped by JSON) and a body of fields the schema strips.
        for (const body of [{}, { name: undefined }, { unknown: 1 }]) {
          const response = await handlers.update(crudJson("PATCH", body, { "if-match": '"1"' }), { params: Promise.resolve({ id: seed.id }) })
          const payload = await response.json() as Record<string, unknown>
          expect(response.status).toBe(400)
          expect(payload).toMatchObject({ code: "VALIDATION_ERROR" })
        }
        expect(await driver.provider().repository(descriptor).findById(seed.id as never)).toMatchObject({ name: "before", version: 1 })
      })

      it(`create projectCommittedResult hook reads the just-created ${kind}-scoped row through its context persistence`, async () => {
        const handlers = handlersFor(driver, kind, true)
        const response = await handlers.create(crudJson("POST", { name: "hooked" }))
        const body = await response.json() as Record<string, unknown>
        expect(body).not.toHaveProperty("error")
        expect(response.status).toBe(201)
        expect(body).toMatchObject({ name: "hooked", version: 1, hookSaw: "saw:hooked" })
        expect(body).not.toHaveProperty("hookPersistence")
      })

      it(`update projectCommittedResult hook reads the just-updated ${kind}-scoped row through its context persistence`, async () => {
        const handlers = handlersFor(driver, kind, true)
        const seed = kind === "tenant" ? { id: `hook-${kind}-${crypto.randomUUID()}`, tenantId: "tenant-1", name: "before", version: 1 } : { id: `hook-${kind}-${crypto.randomUUID()}`, name: "before", version: 1 }
        await driver.provider().repository((kind === "tenant" ? crudCommittedReadTenantDescriptor : crudCommittedReadPlatformDescriptor) as VersionedEntityDescriptor<Record<string, unknown>>).insert(seed as never)
        const response = await handlers.update(crudJson("PATCH", { name: "after" }, { "if-match": '"1"' }), { params: Promise.resolve({ id: seed.id }) })
        const body = await response.json() as Record<string, unknown>
        expect(body).not.toHaveProperty("error")
        expect(response.status).toBe(200)
        expect(body).toMatchObject({ id: seed.id, name: "after", version: 2, hookSaw: "saw:after" })
        expect(body).not.toHaveProperty("hookPersistence")
      })
    }
  })
}

/**
 * With the dialect's REAL idempotency store wired in, a create, update and delete through `CRUD()` commit their receipt inside
 * the operation's transaction, and a replay of the same key answers the same response without running the mutation again.
 * Tenant-scoped entities reach the store through the tenant-scoped (and guarded) transaction provider; platform-scoped ones
 * through the bare adapter provider.
 */
export function defineCrudIdempotencyReplaySuite(label: string, driver: CrudCommittedReadDriver): void {
  describe(`${label}: built-in CRUD with the real idempotency store`, () => {
    for (const kind of ["tenant", "platform"] as const) {
      const descriptor = (kind === "tenant" ? crudCommittedReadTenantDescriptor : crudCommittedReadPlatformDescriptor) as VersionedEntityDescriptor<Record<string, unknown>>
      const seed = (prefix: string) => {
        const id = `${prefix}-${kind}-${crypto.randomUUID()}`
        const row = kind === "tenant" ? { id, tenantId: "tenant-1", name: "before", version: 1 } : { id, name: "before", version: 1 }
        return driver.provider().repository(descriptor).insert(row as never).then(() => id)
      }
      const request = (method: string, body: unknown, key: string, extra: Record<string, string> = {}) => crudJson(method, body, { "idempotency-key": key, ...extra })

      it(`create commits its receipt and a replay answers the same response without a second insert (${kind}-scoped)`, async () => {
        const handlers = crudCommittedReadHandlers(driver, kind)
        const key = crypto.randomUUID()
        const name = `replay-${crypto.randomUUID()}`
        const first = await handlers.create(request("POST", { name }, key))
        const firstBody = await first.json() as Record<string, unknown>
        expect(first.status).toBe(201)
        expect(firstBody).toMatchObject({ name, version: 1 })
        const second = await handlers.create(request("POST", { name }, key))
        expect(second.status).toBe(201)
        expect(await second.json()).toEqual(firstBody)
        const rows = await driver.provider().repository(descriptor).findMany({ filter: Predicate.eq("name", name) } as never) as { rows: unknown[] }
        expect(rows.rows).toHaveLength(1)
      })

      it(`update commits its receipt and a replay answers the same response without a second write (${kind}-scoped)`, async () => {
        const handlers = crudCommittedReadHandlers(driver, kind)
        const id = await seed("idem-update")
        const key = crypto.randomUUID()
        const first = await handlers.update(request("PATCH", { name: "after" }, key, { "if-match": '"1"' }), { params: Promise.resolve({ id }) })
        const firstBody = await first.json() as Record<string, unknown>
        expect(first.status).toBe(200)
        expect(firstBody).toMatchObject({ id, name: "after", version: 2 })
        const second = await handlers.update(request("PATCH", { name: "after" }, key, { "if-match": '"1"' }), { params: Promise.resolve({ id }) })
        expect(second.status).toBe(200)
        expect(await second.json()).toEqual(firstBody)
        expect(await driver.provider().repository(descriptor).findById(id as never)).toMatchObject({ name: "after", version: 2 })
      })

      it(`delete commits its receipt and a replay answers the first outcome although the row is gone (${kind}-scoped)`, async () => {
        const handlers = crudCommittedReadHandlers(driver, kind)
        const id = await seed("idem-delete")
        const key = crypto.randomUUID()
        const first = await handlers.delete(request("DELETE", undefined, key, { "if-match": '"1"' }), { params: Promise.resolve({ id }) })
        expect(first.status).toBeLessThan(300)
        expect(await driver.provider().repository(descriptor).findById(id as never)).toBeNull()
        const second = await handlers.delete(request("DELETE", undefined, key, { "if-match": '"1"' }), { params: Promise.resolve({ id }) })
        expect(second.status).toBe(first.status)
      })
    }
  })
}

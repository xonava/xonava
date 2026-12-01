import { describe, expect, it } from "vitest"
import { Predicate } from "@xonava/core/domain"
import type { CompiledEntityDefinition } from "@xonava/core/entity"
import type { PersistenceProvider, VersionedEntityDescriptor } from "@xonava/core/persistence"
import { CRUD } from "../../../adapters/src/http/crud.js"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { inMemoryIdempotencyPort } from "../../tests/inMemoryIdempotencyPort"

/**
 * An entity declared once with `defineDrizzleEntity` (no hand-written descriptor, column map or validation)
 * served through the built-in CRUD routes on a real database. Each runner declares the same table, in its dialect:
 * `id` (text primary key), `tenantId`, `name` (NOT NULL), `note` (nullable), `priority` (integer NOT NULL
 * DEFAULT 0) and `version` (integer NOT NULL), registered for a tenant scope as {@link DDE_ENTITY}.
 */
export type DdeRow = { id: string; tenantId: string; name: string; note: string | null; priority: number; version: number }

export const DDE_ENTITY = "ddeItem"
export const DDE_MODULE_KEY = "dde.items"
/** Every option the runners pass besides `entity.name` and the registry: no validation, so the defaults apply. */
export const ddeOptions = {
  moduleKey: DDE_MODULE_KEY,
  entityScope: { kind: "tenant" },
  policy: { skipCapabilityCheck: true },
  cache: false,
  audit: false,
} as const

export interface DefineDrizzleEntityDriver {
  /** The compiled entity the runner built with its dialect's `defineDrizzleEntity`. */
  definition: Pick<CompiledEntityDefinition<DdeRow>, "entity">
  /** Provider whose registry was filled by `defineDrizzleEntity`. */
  provider(): PersistenceProvider
}

const json = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request("https://example.test/items", { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { ...(method === "GET" ? {} : { "idempotency-key": "integration-key" }), "content-type": "application/json", ...headers } })
const params = (id: string) => ({ params: Promise.resolve({ id }) })

export function defineDrizzleEntityCrudSuite(label: string, driver: DefineDrizzleEntityDriver): void {
  const handlers = (tenantId: string) => CRUD(driver.definition as never, {
    adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: inMemoryIdempotencyPort, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey }: { moduleKey: string }) => allowAllAbacBundle(moduleKey) },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId }), DDE_MODULE_KEY),
    scope: { scope: "tenant" },
    createPersistence: () => driver.provider(),
    getCacheAdapter: () => Promise.reject(new Error("cache is disabled")),
  } as never)
  const repository = () => driver.provider().repository<DdeRow>(driver.definition.entity as VersionedEntityDescriptor<DdeRow>)
  const storedByName = async (name: string) => (await repository().findMany({ filter: Predicate.eq("name", name), pagination: { kind: "offset", page: 1, pageSize: 10 } })).rows

  describe(`${label}: an entity declared once with defineDrizzleEntity`, () => {
    it("creates, reads, lists, updates and deletes through the built-in CRUD routes", async () => {
      const tenant = `tenant-${crypto.randomUUID()}`
      const crud = handlers(tenant)
      const name = `item-${crypto.randomUUID()}`

      const created = await crud.create(json("POST", { name }))
      expect(created.status, await created.clone().text()).toBe(201)
      const [row] = await storedByName(name)
      expect(row).toEqual({ id: expect.any(String), tenantId: tenant, name, note: null, priority: 0, version: 1 })

      const detail = await crud.detail(json("GET"), { id: row!.id })
      expect(detail.status, await detail.clone().text()).toBe(200)
      expect(await detail.json()).toMatchObject({ id: row!.id, name, priority: 0, version: 1 })

      const list = await crud.list(json("GET"))
      expect(list.status, await list.clone().text()).toBe(200)
      const listed = await list.json() as { data?: DdeRow[]; rows?: DdeRow[] }
      expect((listed.data ?? listed.rows ?? []).map((item) => item.id)).toEqual([row!.id])

      const updated = await crud.update(json("PATCH", { note: "noted", priority: 3 }, { "if-match": '"1"' }), params(row!.id))
      expect(updated.status, await updated.clone().text()).toBe(200)
      expect(await updated.json()).toMatchObject({ id: row!.id, name, note: "noted", priority: 3, version: 2 })
      const stale = await crud.update(json("PATCH", { name: "stale" }, { "if-match": '"1"' }), params(row!.id))
      expect(stale.status).toBe(409)

      expect((await crud.delete(json("DELETE", undefined, { "if-match": '"2"' }), params(row!.id))).status).toBeLessThan(300)
      expect(await repository().findById(row!.id)).toBeNull()
      expect((await crud.detail(json("GET"), { id: row!.id })).status).toBe(404)
    })

    it("refuses bodies the derived validation does not accept, and writes nothing", async () => {
      const crud = handlers(`tenant-${crypto.randomUUID()}`)
      const name = `refused-${crypto.randomUUID()}`
      for (const body of [{}, { name: 1 }, { name, priority: 1.5 }, { name, extra: true }, { name, version: 9 }, { name, tenantId: "other" }, { name, id: "chosen" }]) {
        const response = await crud.create(json("POST", body))
        expect(response.status, JSON.stringify(body)).toBe(400)
      }
      expect(await storedByName(name)).toEqual([])
    })

    it("keeps tenants apart through the derived tenant field", async () => {
      const first = handlers(`tenant-${crypto.randomUUID()}`)
      const second = handlers(`tenant-${crypto.randomUUID()}`)
      const name = `isolated-${crypto.randomUUID()}`
      expect((await first.create(json("POST", { name }))).status).toBe(201)
      const [row] = await storedByName(name)
      expect((await second.detail(json("GET"), { id: row!.id })).status).toBe(404)
      const listed = await (await second.list(json("GET"))).json() as { data?: DdeRow[]; rows?: DdeRow[] }
      expect(listed.data ?? listed.rows ?? []).toEqual([])
    })
  })
}

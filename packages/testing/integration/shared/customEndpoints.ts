import { describe, expect, it } from "vitest"
import { z } from "zod"
import { bindAbacSecurityDigest, Predicate } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { createInMemoryQuotaStore, createQuota } from "@xonava/core/quota"
import { createVerifiedScopeResolution } from "@xonava/core/security"
import { updateCommand, type PersistenceProvider } from "@xonava/core/persistence"
import { contractSchema as s } from "../../../adapters/src/openapi/contractSchema.js"
import { defineRouteContract } from "../../../adapters/src/openapi/routeContract.js"
import { createMutationHandler } from "../../../adapters/src/http/createMutationHandler.js"
import { createReadHandler } from "../../../adapters/src/http/createReadHandler.js"
import { defineMutation } from "../../../adapters/src/http/defineMutation.js"
import { createApplication, type ApplicationRuntime } from "../../../adapters/src/http/createApplication.js"
import { CRUD, type CrudRuntime } from "../../../adapters/src/http/crud.js"
import { defineRead } from "../../../adapters/src/http/defineRead.js"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { SharedCache, withRoute } from "../../../adapters/src/http/__tests__/customReadFixture.js"
import { allowUnrestricted } from "./allowUnrestricted.js"
import { widgetDescriptor, type CrudOpenApiDriver } from "./crudOpenApi.js"

const MODULE = "ce.widgets"
type WidgetRow = { id: string; tenantId: string; name: string; status: string; quantity: number; active: boolean; note: string | null; version: number }

/** Everyone reads rows that are not held; the note is masked while a widget is closed, and always when `strict`. */
const bundle = (strict: boolean) => {
  const conditions = { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } }
  const actions = ["read", "create", "update", "delete", "close"]
  const others = Object.fromEntries(Object.keys(widgetDescriptor.fields).map((name) => [name, "allow"]))
  return bindAbacSecurityDigest({
    mode: "tenant", moduleKey: MODULE, context: {}, defaultEffect: "deny", fieldCatalog: {}, cacheScopeKey: "widgets",
    policies: [
      { source: { policyId: "rows", scopeType: "tenant_default" }, moduleKey: MODULE, effect: "allow", priority: 100, payload: { actions, capabilities: [], conditions }, compiledConditions: Predicate.neq("status", "held") },
      { source: { policyId: "note", scopeType: "tenant_default" }, moduleKey: MODULE, effect: "allow", priority: 10, payload: { actions: ["read"], capabilities: [], conditions, fieldAccess: { read: { ...others, note: "mask" } } }, compiledConditions: strict ? Predicate.alwaysTrue() : Predicate.eq("status", "closed") },
    ],
  } as never)
}

/**
 * The custom endpoints on a real database and its real idempotency store: a declared read gives what the entity's own list gives,
 * its cached answer is retired by generated and custom writes, and a write that stops after its commit still clears it when retried.
 */
export function defineCustomEndpointsSuite(label: string, driver: CrudOpenApiDriver): void {
  describe(`${label}: custom endpoints`, () => {
    const cache = new SharedCache()
    let strict = false
    let loads = 0
    let failCache = false
    const advance = cache.advanceTagGeneration!.bind(cache)
    cache.advanceTagGeneration = (tag: string) => failCache ? Promise.reject(new Error("the cache is down")) : advance(tag)

    const widgets = defineEntity<WidgetRow, { name: string; status: string }, { name: string }>({
      moduleKey: MODULE, entity: widgetDescriptor as never, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, audit: false, cache: { tag: "ce-widgets", keyPrefix: "ce-widgets" },
      filterableColumns: [], sortableColumns: ["id", "name"], listDefaults: { sortColumn: "id" },
      validation: { createBody: z.object({ name: z.string(), status: z.string(), quantity: z.number(), active: z.boolean() }) as never, updateBody: z.object({ name: z.string() }), idParams: z.object({ id: z.string() }) },
    })
    const record = s.object({ id: s.string(), name: s.string(), status: s.string(), quantity: s.integer(), active: s.boolean(), note: s.string().nullable(), version: s.integer(), tenantId: s.string() })
    const read = defineRead({
      contract: defineRouteContract({ operationId: "widgetsByStatus", method: "GET", path: "/custom/byStatus", query: { status: s.string().optional() }, output: s.object({ items: s.array(record) }) }),
      moduleKey: MODULE, action: "read", skipCapabilityCheck: true, returns: { entity: widgets, at: "items" }, cache: { reads: [widgets] },
      load: async ({ input, persistence, readScope }) => {
        loads += 1
        const { rows } = await persistence.repository(widgetDescriptor as never).findMany({
          filter: input.query.status === undefined ? readScope! : Predicate.and(readScope!, Predicate.eq("status", input.query.status)),
          sort: [{ field: "id", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: 50 },
        } as never)
        return { items: rows }
      },
    })

    const app = (tenantId: string) => {
      const runtime = withRoute({
        adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: driver.idempotencyPort as never, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: () => bundle(strict) },
        requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId }), MODULE),
        scope: { scope: "tenant" }, createPersistence: () => driver.provider(), getCacheAdapter: () => Promise.resolve(cache), runtimeCapabilities: { deferredExecution: false, cache: true },
      } as CrudRuntime, read.contract)
      const batch = !driver.provider().capabilities.interactiveTransactions
      const closing = { id: "", version: 0 }
      const contract = defineRouteContract({ operationId: "closeWidget", method: "POST", path: "/widgets/{id}/close", params: { id: s.string() }, output: s.object({ id: s.string() }), idempotency: "required" })
      const declared = {
        contract, moduleKey: MODULE, action: "close", skipCapabilityCheck: true, changes: [widgets],
        operation: {
          key: `${MODULE}.close`, kind: "mutation", idempotency: { mode: "required" }, authorization: allowUnrestricted("status", "version"),
          ...(batch
            ? { atomicity: { kind: "atomic-batch" }, commands: "semantic", prepare: () => Promise.resolve({ commands: [updateCommand({ entity: widgetDescriptor as never, id: closing.id as never, values: { status: "closed" } as never, expectedVersion: closing.version })], result: { id: closing.id } }) }
            : { atomicity: { kind: "standard", mode: "required" }, execute: async ({ operation }: { operation: { persistence: PersistenceProvider } }) => {
                await operation.persistence.repository(widgetDescriptor as never).update(closing.id as never, { status: "closed" } as never, { optimisticConcurrency: { expectedVersion: closing.version } } as never)
                return { id: closing.id }
              } }),
        },
        toInput: () => ({}),
        resource: () => ({ entity: "widget", id: closing.id }),
        recover: () => Promise.resolve({ id: closing.id }),
      }
      const mutation = defineMutation(declared as never)
      const close = createMutationHandler(withRoute(runtime, contract, { operationKey: `${MODULE}.close`, mutation: { allowed: true } }), mutation)
      const crud = CRUD(widgets as never, runtime)
      const { routeBindings: _bindings, ...normalization } = runtime.requestNormalization
      const quota = createQuota({ port: createInMemoryQuotaStore(), quotas: { closings: { limit: 5, windowMs: 86_400_000 } } })
      const limited = defineMutation({ ...declared, contract: defineRouteContract({ operationId: "closeCounted", method: "POST", path: "/widgets/{id}/close", params: { id: s.string() }, output: s.object({ id: s.string() }), idempotency: "required", rateLimited: true }), quota: { name: "closings" } } as never)
      const application = createApplication({
        runtime: { ...runtime, quota, requestNormalization: { ...normalization, resolverBindings: new Map([["tenant", { key: "tenant", definitionVersion: 1, allowedTargetKinds: ["tenant"], resolver: { key: "tenant", resolve: async () => createVerifiedScopeResolution("tenant", { kind: "tenant", tenantId }) } }]]) } } as unknown as ApplicationRuntime,
        entities: { widgets: { definition: widgets as never, path: "/widgets" } }, reads: { byStatus: read }, mutations: { close: limited },
      })
      const custom = createReadHandler(runtime, read)
      const json = (method: string, body?: unknown, headers: Record<string, string> = {}) => new Request("https://ce.test/widgets", { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID(), ...headers } })
      return {
        crud, json,
        handle: application.handle,
        closings: async () => (await quota.inspect("closings", { scope: { kind: "tenant", tenantId } })).used,
        closingOf: (row: { id: string; version: number }) => Object.assign(closing, row),
        items: async (status?: string) => {
          const response = await custom(new Request(`https://ce.test/custom/byStatus${status === undefined ? "" : `?status=${status}`}`))
          if (response.status !== 200) throw new Error(`custom read: ${response.status} ${await response.text()}`)
          return (await response.json() as { items: WidgetRow[] }).items
        },
        list: async () => (await (await crud.list(new Request("https://ce.test/widgets?pageSize=50"))).json() as { rows: WidgetRow[] }).rows,
        close: async (row: { id: string; version: number }, key: string) => {
          Object.assign(closing, row)
          return (await close(new Request(`https://ce.test/widgets/${row.id}/close`, { method: "POST", headers: { "idempotency-key": key } }), { params: Promise.resolve({ id: row.id }) })).status
        },
      }
    }
    const [tenantA, tenantB] = [`ce-a-${crypto.randomUUID()}`, `ce-b-${crypto.randomUUID()}`]
    const seed = async (tenantId: string, rows: readonly Partial<WidgetRow>[]) => {
      for (const [index, row] of rows.entries()) await driver.provider().repository(widgetDescriptor as never).insert({ id: `${tenantId}-${index}`, tenantId, name: `w${index}`, status: "open", quantity: index, active: true, note: `note ${tenantId} ${index}`, version: 1, ...row } as never)
    }

    it("gives the rows and masking of the entity's list, in each tenant, and never another tenant's answer from the cache", async () => {
      await seed(tenantA, [{}, { status: "closed" }, { status: "held" }, { note: null }])
      await seed(tenantB, [{ status: "closed" }, {}])
      for (const tenant of [tenantA, tenantB]) {
        const { items, list } = app(tenant)
        const rows = await items()
        expect(rows).toEqual(await list())
        expect(rows.every((row) => row.tenantId === tenant && row.status !== "held")).toBe(true)
        expect(rows.find((row) => row.status === "closed")!.note).toBe("[REDACTED]")
        expect((await items("closed")).map((row) => row.id)).toEqual(rows.filter((row) => row.status === "closed").map((row) => row.id))
        const before = loads
        expect(await items()).toEqual(rows)
        expect(loads).toBe(before)
      }
    })

    it("follows a policy change at once", async () => {
      const { items, list } = app(tenantA)
      await items()
      strict = true
      const masked = await items()
      expect(masked.every((row) => row.note === "[REDACTED]" || row.note === null)).toBe(true)
      expect(masked).toEqual(await list())
      strict = false
    })

    it("is retired by a generated write and by a custom write that declares what it changes", async () => {
      const { items, list, crud, json, close } = app(tenantA)
      const [first] = await items()
      const updated = await crud.update(json("PATCH", { name: "renamed" }, { "if-match": `"${first!.version}"` }), { params: Promise.resolve({ id: first!.id }) })
      expect(updated.status).toBe(200)
      const [renamed] = await items()
      expect(renamed!.name).toBe("renamed")
      await list()
      expect(await close(renamed!, crypto.randomUUID())).toBe(200)
      expect((await items())[0]).toMatchObject({ status: "closed", note: "[REDACTED]", version: renamed!.version + 1 })
      expect(await items()).toEqual(await list())
    })

    it("clears the cache when a write that stopped after its commit is retried, and does not write twice", async () => {
      const { items, close } = app(tenantB)
      const open = (await items()).find((row) => row.status === "open")!
      const key = crypto.randomUUID()
      failCache = true
      expect(await close(open, key)).toBe(500)
      failCache = false
      expect((await items()).find((row) => row.id === open.id)!.status).toBe("open")
      expect(await close(open, key)).toBe(200)
      expect((await items()).find((row) => row.id === open.id)).toMatchObject({ status: "closed", version: open.version + 1 })
    })

    it("answers the same from one application, and counts a retry once", async () => {
      const tenant = `ce-c-${crypto.randomUUID()}`
      await seed(tenant, [{}, {}])
      const { handle, items, list, closings, closingOf } = app(tenant)
      const get = async (path: string) => { const response = await handle(new Request(`https://ce.test${path}`)); return { status: response.status, body: await response.json() as Record<string, unknown> } }
      expect(await get("/custom/byStatus")).toEqual({ status: 200, body: { items: await items() } })
      expect((await get("/widgets?pageSize=50")).body.rows).toEqual(await list())
      const [open] = await items()
      closingOf(open!)
      const close = async (key: string) => (await handle(new Request(`https://ce.test/widgets/${open!.id}/close`, { method: "POST", headers: { "idempotency-key": key } }))).status
      const key = crypto.randomUUID()
      expect([await close(key), await close(key), await close(key)]).toEqual([200, 200, 200])
      expect(await closings()).toBe(1)
      expect(((await get(`/widgets/${open!.id}`)).body)).toMatchObject({ status: "closed", version: open!.version + 1 })
      // A stale version is a conflict, and it keeps its unit.
      expect(await close(crypto.randomUUID())).toBe(409)
      expect(await closings()).toBe(2)
    })
  })
}

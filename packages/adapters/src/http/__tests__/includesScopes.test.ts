import { describe, expect, it } from "vitest"
import { z } from "zod"
import type { ExecutionScope } from "@xonava/core/domain"
import { defineEntity, type CompiledEntityDefinition } from "@xonava/core/entity"
import { CRUD, type CrudRuntime } from "../crud"
import { InMemoryCacheAdapter } from "../../cache/inMemoryCacheAdapter"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { json, memoryPersistence, type Row } from "./includeFixture"

type Def = CompiledEntityDefinition<any, any, any, any, any, any, any>
const idParams = z.object({ id: z.string() })
const readOnly = { routes: { create: false, update: false, delete: false }, cache: false, audit: false, validation: { idParams }, policy: { skipCapabilityCheck: true } } as const

interface Variant {
  readonly rootScope: "tenant" | "application"
  readonly itemScope: "tenant" | "application"
  readonly softDelete?: boolean
  readonly itemPolicy?: Record<string, unknown>
  readonly audit?: unknown[]
}

/** A box with items, each side in the scope the variant names, optionally soft-deleting the items. */
function build(variant: Variant, scope: ExecutionScope) {
  const scopeFields = (kind: "tenant" | "application") => kind === "tenant" ? { tenantField: "tenantId", entityScope: { kind: "tenant" } } : { entityScope: { kind: "application", field: "appId" } }
  const fieldsOf = (kind: "tenant" | "application", extra: Record<string, unknown>) => ({ id: { type: "string" }, [kind === "tenant" ? "tenantId" : "appId"]: { type: "string" }, ...extra })
  const item: Def = defineEntity({
    moduleKey: "scopes.item", ...readOnly, ...(variant.audit ? { audit: { resource: "item", readAudit: true, emitOn: [] } } : {}), ...(variant.itemPolicy ? { policy: variant.itemPolicy } : {}),
    entity: { name: "item", versionField: "version", ...(variant.itemScope === "tenant" ? { tenantField: "tenantId" } : {}), fields: fieldsOf(variant.itemScope, { boxId: { type: "string" }, label: { type: "string" }, deletedAt: { type: "datetime", nullable: true }, version: { type: "number" } }) },
    entityScope: scopeFields(variant.itemScope).entityScope,
    ...(variant.softDelete ? { lifecycle: { kind: "soft-delete", deletedAtField: "deletedAt" } } : {}),
  } as never)
  const box: Def = defineEntity({
    moduleKey: "scopes.box", ...readOnly,
    entity: { name: "box", ...(variant.rootScope === "tenant" ? { tenantField: "tenantId" } : {}), fields: fieldsOf(variant.rootScope, { name: { type: "string" } }) },
    entityScope: scopeFields(variant.rootScope).entityScope,
    relations: { items: { kind: "one-to-many", target: () => item, localKey: "id", targetKey: "boxId" } },
    includes: { list: ["items"], detail: ["items"] },
  } as never)
  const tenant = scope.kind === "tenant" ? scope.tenantId : "t1"
  const app = scope.kind === "application" ? scope.applicationKey : "app-a"
  const owner = (kind: "tenant" | "application") => kind === "tenant" ? { tenantId: tenant } : { appId: app }
  const foreign = (kind: "tenant" | "application") => kind === "tenant" ? { tenantId: "other" } : { appId: "app-b" }
  const tables: Record<string, Row[]> = {
    box: [{ id: "b1", ...owner(variant.rootScope), name: "Box" }],
    item: [
      { id: "i1", ...owner(variant.itemScope), boxId: "b1", label: "live", deletedAt: null, version: 1 },
      { id: "i2", ...owner(variant.itemScope), boxId: "b1", label: "removed", deletedAt: new Date("2026-01-01T00:00:00.000Z"), version: 1 },
      { id: "i3", ...foreign(variant.itemScope), boxId: "b1", label: "foreign", deletedAt: null, version: 1 },
    ],
  }
  const store = memoryPersistence(tables)
  const runtime = (moduleKey: string): CrudRuntime => ({
    adapterDeps: { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey: asked }: { moduleKey: string }) => allowAllAbacBundle(asked) } as never,
    requestNormalization: canonicalRequestNormalization(trustedSession(scope), moduleKey),
    scope: { scope: scope.kind === "application" ? "application" : "tenant" },
    createPersistence: () => store.persistence,
    getCacheAdapter: () => Promise.resolve(new InMemoryCacheAdapter()),
    ...(variant.audit ? { auditSinkFactory: () => ({ write: (record: unknown) => { variant.audit!.push(record); return Promise.resolve() } }) } : {}),
    resources: [box, item],
    runtimeCapabilities: { deferredExecution: false, cache: true },
  } as never)
  const handlers = { box: CRUD(box, runtime("scopes.box")) }
  return { store, detail: async () => { const response = await handlers.box.detail(new Request("https://example.test/boxes/b1?include=items"), { id: "b1" }); return { status: response.status, body: await json(response) } } }
}

const labels = (body: { items?: Row[] }) => (body.items ?? []).map((row) => row.label)

describe("include of a soft-deleted entity", () => {
  it("omits a soft-deleted included row, as the entity's own list read does", async () => {
    const h = build({ rootScope: "tenant", itemScope: "tenant", softDelete: true }, { kind: "tenant", tenantId: "t1" })
    const result = await h.detail()
    expect(result.status).toBe(200)
    expect(labels(result.body)).toEqual(["live"])
  })

  it("puts the active-row filter into the lookup itself", async () => {
    const h = build({ rootScope: "tenant", itemScope: "tenant", softDelete: true }, { kind: "tenant", tenantId: "t1" })
    await h.detail()
    const lookup = h.store.calls.find((call) => call.entity === "item" && call.method === "findMany")!
    expect(JSON.stringify(lookup.filter)).toContain("deletedAt")
  })

  it("includes the soft-deleted row when the entity does not soft-delete (control)", async () => {
    const h = build({ rootScope: "tenant", itemScope: "tenant" }, { kind: "tenant", tenantId: "t1" })
    expect(labels((await h.detail()).body)).toEqual(["live", "removed"])
  })
})

describe("include across scope kinds", () => {
  it("scopes an application-scoped entity and its application-scoped include to the caller's application", async () => {
    const h = build({ rootScope: "application", itemScope: "application" }, { kind: "application", applicationKey: "app-a" })
    const result = await h.detail()
    expect(result.status).toBe(200)
    expect(labels(result.body)).toEqual(["live", "removed"])
    const lookup = h.store.calls.find((call) => call.entity === "item" && call.method === "findMany")!
    expect(JSON.stringify(lookup.filter)).toContain("app-a")
  })

  it("combines application scope with soft delete", async () => {
    const h = build({ rootScope: "application", itemScope: "application", softDelete: true }, { kind: "application", applicationKey: "app-a" })
    expect(labels((await h.detail()).body)).toEqual(["live"])
  })

  it("refuses the whole read when a tenant request includes an application-scoped entity, before reading the root", async () => {
    const h = build({ rootScope: "tenant", itemScope: "application" }, { kind: "tenant", tenantId: "t1" })
    const result = await h.detail()
    expect(result.status).toBe(403)
    expect(JSON.stringify(result.body)).not.toContain("Box")
    expect(h.store.calls.filter((call) => call.entity === "box")).toEqual([])
  })

  it("refuses the whole read when an application request includes a tenant-scoped entity", async () => {
    const h = build({ rootScope: "application", itemScope: "tenant" }, { kind: "application", applicationKey: "app-a" })
    const result = await h.detail()
    expect(result.status).toBe(403)
    expect(JSON.stringify(result.body)).not.toContain("live")
    expect(h.store.calls.filter((call) => call.entity === "box")).toEqual([])
  })
})

describe("read audit of an included entity records the caller's scope", () => {
  it("names the tenant for a tenant-scoped entity", async () => {
    const records: any[] = []
    await build({ rootScope: "tenant", itemScope: "tenant", audit: records }, { kind: "tenant", tenantId: "t1" }).detail()
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ action: "item.readList", tenantId: "t1", metadata: { via: "include", resultCount: 2 } })
  })

  it("records no tenant for an application-scoped entity", async () => {
    const records: any[] = []
    await build({ rootScope: "application", itemScope: "application", audit: records }, { kind: "application", applicationKey: "app-a" }).detail()
    expect(records).toHaveLength(1)
    expect(records[0].tenantId).toBeNull()
  })
})

describe("include of an entity with a custom capability key", () => {
  it("serves the include when the caller holds the target's capability", async () => {
    const h = build({ rootScope: "tenant", itemScope: "tenant", itemPolicy: { customCapabilityKey: "manage" } }, { kind: "tenant", tenantId: "t1" })
    const result = await h.detail()
    expect(result.status).toBe(200)
    expect(labels(result.body)).toEqual(["live", "removed"])
  })

  it("refuses the whole read, before reading the root, when the caller lacks the target's capability", async () => {
    const h = build({ rootScope: "tenant", itemScope: "tenant", itemPolicy: { customCapabilityKey: "other" } }, { kind: "tenant", tenantId: "t1" })
    const result = await h.detail()
    expect(result.status).toBe(403)
    expect(JSON.stringify(result.body)).not.toContain("live")
    expect(h.store.calls.filter((call) => call.entity === "box")).toEqual([])
  })
})

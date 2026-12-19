import { describe, expect, it, vi } from "vitest"
import { defineEntity } from "@xonava/core/entity"
import { selectReadSource } from "@xonava/core/persistence"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { createListHandler } from "../list"
import { createDetailHandler } from "../detail"
import { buildCrudIncludeConfig } from "../includes"
import { MODULE_KEY, baseOptions, sharedOf } from "./crudUnitHarness"

const descriptor = (name: string): EntityDescriptor<never> => ({
  name, primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, parentId: { type: "string" }, name: { type: "string" } },
}) as never
const common = { policy: { skipCapabilityCheck: true }, cache: false, audit: false, entityScope: { kind: "tenant" }, routes: { create: false, update: false, delete: false }, listDefaults: { sortColumn: "id" }, sortableColumns: ["id"], filterableColumns: ["id"] } as const

const child: ReturnType<typeof defineEntity> = defineEntity({ ...common, moduleKey: "iss.child", entity: descriptor("iss_child") } as never)
const root: ReturnType<typeof defineEntity> = defineEntity({
  ...common, moduleKey: "iss.root", entity: descriptor("iss_root"),
  relations: { children: { kind: "one-to-many", target: () => child, localKey: "id", targetKey: "parentId" } },
  includes: { list: ["children"], detail: ["children"] },
  readConsistency: { list: { allow: ["strong", "bounded-stale"], minLagMs: 1 }, detail: { allow: ["strong", "bounded-stale"], minLagMs: 1 } },
} as never)

const BOUNDED = "consistency=bounded-stale&maxLagMs=1000"
const report = { topology: "replica", effective: "bounded-stale", lagMs: 5, fellBackToPrimary: false } as const

/** A provider whose repositories record every findMany with the source that served it. */
function source(label: string, calls: Array<{ source: string; entity: string; plan: Record<string, unknown> }>): PersistenceProvider {
  const provider = {
    dialect: "test",
    capabilities: { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 },
    repository: (entity: EntityDescriptor<unknown>) => ({
      countUpTo: vi.fn(async () => 1),
      findMany: vi.fn(async (plan: Record<string, unknown>) => {
        calls.push({ source: label, entity: entity.name, plan })
        const rows = entity.name === "iss_root" ? [{ id: "r1", tenantId: "tenant-1", name: "root" }] : [{ id: "c1", tenantId: "tenant-1", parentId: "r1", name: "child" }]
        return { rows, rowCount: rows.length, page: 1, pageSize: 10, ...(entity.name === "iss_root" ? { readSource: report } : {}) }
      }),
      findOneWhere: vi.fn(async () => ({ id: "r1", tenantId: "tenant-1", name: "root" })),
      findById: vi.fn(async () => ({ id: "r1", tenantId: "tenant-1", name: "root" })),
    }),
    runInTransaction: async (work: (p: PersistenceProvider) => Promise<unknown>) => work(provider as never),
  }
  return provider as never
}

const sharedFor = (options: ReturnType<typeof baseOptions>) => sharedOf(options, { routes: { list: true, detail: true, create: false, update: false, delete: false }, enforceReadAccess: vi.fn(async () => undefined), buildReadScope: vi.fn(() => ({ filter: undefined })), enforceReadRateLimit: vi.fn(async () => undefined), buildReadTags: vi.fn(() => []), resolveDefaultSort: () => undefined })

function setup(routed: boolean) {
  const calls: Array<{ source: string; entity: string; plan: Record<string, unknown> }> = []
  const primary = source("primary", calls)
  const replica = source("replica", calls)
  const childOptions = baseOptions({ entity: descriptor("iss_child"), moduleKey: "iss.child", readConsistency: { list: { allow: ["strong", "bounded-stale"], minLagMs: 1 } } })
  const includes = buildCrudIncludeConfig(root as never, {}, () => childOptions as never)!
  const options = baseOptions({
    entity: descriptor("iss_root"), moduleKey: MODULE_KEY, includes, createPersistence: () => primary, filterableColumns: ["id"], sortableColumns: ["id"],
    readConsistency: { list: { allow: ["strong", "bounded-stale"], minLagMs: 1 }, detail: { allow: ["strong", "bounded-stale"], minLagMs: 1 } },
    ...(routed ? {
      resolveReadPersistence: async ({ declaration }: { declaration: never }) => ({
        persistence: replica,
        selection: await selectReadSource({ declaration, candidates: [{ source: "replica-a", capabilities: { readConsistency: ["eventual", "bounded-stale"], topology: "replica", writable: false, localTransactions: false } as never, lag: { readLag: async () => ({ kind: "lag" as const, lagMs: 5, observedAtMs: Date.now() }) } }] }),
      }),
    } : {}),
  })
  return { calls, primary, replica, options }
}

describe("includes are read through the root's persistence and class", () => {
  it("reads the included rows from the default source under the declared class when nothing is routed", async () => {
    const { calls, options } = setup(false)
    const shared = sharedOf(options, { routes: { list: true, detail: true, create: false, update: false, delete: false }, enforceReadAccess: vi.fn(async () => undefined), buildReadScope: vi.fn(() => ({ filter: undefined })), enforceReadRateLimit: vi.fn(async () => undefined), buildReadTags: vi.fn(() => []), resolveDefaultSort: () => undefined })
    const response = await createListHandler(shared)(new Request(`https://t.test/roots?${BOUNDED}&include=children`))
    if (response.status !== 200) throw new Error(await response.text())
    expect(response.status).toBe(200)
    expect(calls.map((call) => call.entity)).toEqual(["iss_root", "iss_child"])
    const childPlan = calls.find((call) => call.entity === "iss_child")!.plan
    expect(childPlan.consistency).toEqual({ class: "bounded-stale", maxLagMs: 1000, fallbackToPrimary: false })
    // Without a declared class the include lookup declares none.
    calls.length = 0
    await createListHandler(shared)(new Request("https://t.test/roots?include=children"))
    expect("consistency" in calls.find((call) => call.entity === "iss_child")!.plan).toBe(false)
  })

  it("reads the root and its includes from the routed replica, never from the default source", async () => {
    const { calls, options } = setup(true)
    const list = await createListHandler(sharedFor(options))(new Request(`https://t.test/roots?${BOUNDED}&include=children`))
    expect(list.status).toBe(200)
    expect(list.headers.get("x-xonava-read-source")).toBe("replica")
    expect(calls.map((call) => [call.source, call.entity])).toEqual([["replica", "iss_root"], ["replica", "iss_child"]])
    expect(calls[1]!.plan.consistency).toEqual({ class: "bounded-stale", maxLagMs: 1000, fallbackToPrimary: false })
    calls.length = 0
    const detail = await createDetailHandler(sharedFor(options))(new Request(`https://t.test/roots/r1?${BOUNDED}&include=children`), { id: "r1" })
    expect(detail.status).toBe(200)
    expect(calls.map((call) => call.source)).toEqual(["replica", "replica"])
  })

  it("refuses with 400 before any read when the include's own route does not accept the class", async () => {
    const { calls, options } = setup(true)
    const strict = baseOptions({ entity: descriptor("iss_child"), moduleKey: "iss.child", readConsistency: { list: { allow: ["strong"] } } })
    const refusing = { ...options, includes: buildCrudIncludeConfig(root as never, {}, () => strict as never)! }
    const response = await createListHandler(sharedFor(refusing as never))(new Request(`https://t.test/roots?${BOUNDED}&include=children`))
    expect(response.status).toBe(400)
    expect(calls).toEqual([])
  })
})

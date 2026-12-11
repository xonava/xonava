import { z } from "zod"
import { defineEntity } from "@xonava/core/entity"
import type { FieldDescriptor } from "@xonava/core/persistence"
import { bindings } from "../../openapi/__tests__/openapiFixtures"
import type { CrudRouteBindings } from "../../server"

export type OrderRow = { id: string; tenantId: string; name: string; quantity: number; note: string | null; version: number }

const FIELDS = {
  id: { type: "uuid" },
  tenantId: { type: "string" },
  name: { type: "string" },
  quantity: { type: "integer" },
  note: { type: "string", nullable: true },
  version: { type: "number" },
} as const satisfies Record<keyof OrderRow, FieldDescriptor>

const createBody = z.object({ name: z.string(), quantity: z.number().int(), note: z.string().nullable().optional() })
const updateBody = createBody.partial()
export type OrderCreate = z.infer<typeof createBody>
export type OrderUpdate = z.infer<typeof updateBody>

type Action = "list" | "detail" | "create" | "update" | "delete"

export function orderDefinition(overrides: { routes?: Partial<Record<Action, boolean>>; versionField?: "version" | undefined; moduleKey?: string; name?: string; includes?: { list?: string[]; detail?: string[] }; readConsistency?: import("@xonava/core/entity").EntityReadConsistencyConfig } = {}) {
  const versioned = !Object.hasOwn(overrides, "versionField") || overrides.versionField !== undefined
  const definition: ReturnType<typeof defineEntity<OrderRow, OrderCreate, OrderUpdate>> = defineEntity<OrderRow, OrderCreate, OrderUpdate>({
    moduleKey: overrides.moduleKey ?? "shop.orders",
    entity: { name: overrides.name ?? "order", primaryKey: "id", tenantField: "tenantId", ...(versioned ? { versionField: "version" as const } : {}), fields: FIELDS as never },
    entityScope: { kind: "tenant" },
    policy: { skipCapabilityCheck: true },
    cache: false,
    audit: false,
    validation: { createBody, updateBody },
    searchableColumns: ["name"],
    filterableColumns: ["quantity"],
    sortableColumns: ["name"],
    ...(overrides.readConsistency === undefined ? {} : { readConsistency: overrides.readConsistency }),
    ...(overrides.includes === undefined ? {} : { includes: overrides.includes, relations: { twin: { kind: "many-to-one" as const, target: () => definition, localKey: "name", targetKey: "id" } } }),
    ...(overrides.routes === undefined ? {} : { routes: { list: true, detail: true, create: true, update: true, delete: true, ...overrides.routes } }),
  })
  return definition
}

export function orderResource(overrides: Parameters<typeof orderDefinition>[0] & { path?: string } = {}) {
  const definition = orderDefinition(overrides)
  const moduleKey = overrides.moduleKey ?? "shop.orders"
  const actions = (["list", "detail", "create", "update", "delete"] as const).filter((action) => overrides.routes?.[action] !== false)
  const routeBindings: CrudRouteBindings = bindings(overrides.path ?? "/orders", actions, {}, moduleKey)
  return { definition, routeBindings }
}

/** An entity with its own idParams and listQuery schemas. */
export function customResource() {
  const definition = defineEntity({
    moduleKey: "shop.orders",
    entity: { name: "order", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: FIELDS as never },
    entityScope: { kind: "tenant" },
    policy: { skipCapabilityCheck: true },
    cache: false,
    audit: false,
    validation: {
      idParams: z.object({ id: z.coerce.number().int() }),
      listQuery: z.object({ status: z.enum(["open", "closed"]), minQuantity: z.coerce.number().optional() }),
      createBody,
      updateBody,
    },
  })
  return { definition, routeBindings: bindings("/orders") as CrudRouteBindings }
}

export interface RecordedRequest { readonly url: string; readonly method: string; readonly headers: Headers; readonly body: string | undefined; readonly init: RequestInit }

/** A fake fetch: records every request and answers from the queue (or the fallback). */
export function fakeFetch(...responses: Array<Response | ((request: RecordedRequest) => Response | Promise<Response>)>) {
  const requests: RecordedRequest[] = []
  const queue = [...responses]
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const request: RecordedRequest = { url, method: init.method ?? "GET", headers: new Headers(init.headers), body: typeof init.body === "string" ? init.body : undefined, init }
    requests.push(request)
    const next = queue.length > 1 ? queue.shift()! : queue[0]
    if (next === undefined) throw new Error("fakeFetch has no response")
    return typeof next === "function" ? next(request) : next.clone()
  }
  return { fetch, requests }
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

export const ID = "0190e0a0-0000-7000-8000-000000000001"

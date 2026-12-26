import { Predicate } from "@xonava/core/domain"
import type { CompiledRouteBinding } from "@xonava/core/bootstrap"
import type { CacheAdapter } from "@xonava/core/cache"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { InMemoryCacheAdapter } from "../../cache/inMemoryCacheAdapter"
import { contractSchema as s } from "../../openapi/contractSchema"
import { defineRouteContract, type RouteContract } from "../../openapi/routeContract"
import { createReadHandler } from "../createReadHandler"
import type { CrudRuntime } from "../crud"
import { defineRead } from "../defineRead"
import { bundleFor, docDescriptor, DOC_MODULE, pushdownEntities, type Scenario } from "./abacProjectionFixture"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { setRequestErrorReporter } from "../requestErrorReporter"
import { orderEntity, type Order } from "./liveQueryFixture"

/** What one process shares, as the real shared caches do. */
export class SharedCache extends InMemoryCacheAdapter { override readonly capabilities = { tagGenerationConsistency: "linearizable", coherenceScope: "shared", generationsDecideValidity: true } as never }

/** Unexpected errors of the handlers under test, as the application's reporter gets them. */
export const reported: Error[] = []
export function request(path: string, headers: Record<string, string> = {}, init: RequestInit = {}): Request {
  const built = new Request(`https://api.example.com${path}`, { ...init, headers })
  setRequestErrorReporter(built, (error) => { reported.push(error as Error) })
  return built
}

/** The runtime with the route of one contract, bound by hand in the scope of the entity routes. */
export function withRoute(runtime: CrudRuntime, contract: Pick<RouteContract, "operationId" | "method" | "path">, over: Partial<CompiledRouteBinding> = {}): CrudRuntime {
  const { requestNormalization } = runtime
  const { operationId, method, path } = contract
  const binding = { ...requestNormalization.routeBindings.list!, routeKey: operationId, method, pathTemplate: path.replaceAll(/\{(\w+)\}/g, ":$1"), operationKey: `custom.${operationId}`, ...over } as CompiledRouteBinding
  return { ...runtime, requestNormalization: { ...requestNormalization, routeBindings: { ...requestNormalization.routeBindings, [operationId]: binding } } }
}

// ---- Orders of liveWorld(): two tenants, users with different rights, real CRUD writes, one cache.

export const orderRecord = s.object({ id: s.string(), owner: s.string().optional(), title: s.string() })
export const orderContract = (over: Record<string, unknown> = {}) => defineRouteContract({
  operationId: "titledOrders", method: "GET", path: "/custom/titled", query: { title: s.string({ maxLength: 40 }).optional() },
  output: s.object({ items: s.array(orderRecord), count: s.integer() }), ...over,
} as never) as ReturnType<typeof baseContract>
const baseContract = () => defineRouteContract({
  operationId: "titledOrders", method: "GET", path: "/custom/titled", query: { title: s.string({ maxLength: 40 }).optional() },
  output: s.object({ items: s.array(orderRecord), count: s.integer() }),
})

export const loads = { count: 0 }
/** A complete, valid declaration; tests replace the part they are about. */
export const orderReadDeclaration = () => ({
  contract: orderContract(), moduleKey: "sales", action: "read", skipCapabilityCheck: true as const,
  returns: { entity: orderEntity, at: "items" },
  cache: { reads: [orderEntity] },
  load: async ({ input, persistence, readScope }: { input: { query: { title?: string } }; persistence: { repository: (entity: never) => { findMany: (query: unknown) => Promise<{ rows: Order[] }> } }; readScope?: never }) => {
    loads.count += 1
    const { rows } = await persistence.repository(orderEntity.entity as never).findMany({ filter: input.query.title === undefined ? readScope : Predicate.and(readScope!, Predicate.eq("title", input.query.title)) })
    return { items: rows, count: rows.length }
  },
})
export const orderRead = (over: Record<string, unknown> = {}) => defineRead({ ...orderReadDeclaration(), ...over } as never)

// ---- The documents of the projection catalog: masked and hidden fields, NULL conditions, two tenants.

const nullable = (name: string) => (docDescriptor.fields as Record<string, { type: string; nullable?: boolean }>)[name]!
export const docOutput = s.object(Object.fromEntries(Object.keys(docDescriptor.fields).map((name) => {
  const base = nullable(name).type === "number" ? s.integer() : s.string()
  return [name, nullable(name).nullable ? base.nullable() : base]
})))
export const docContract = defineRouteContract({ operationId: "docsByStatus", method: "GET", path: "/custom/docs", query: { status: s.string().optional() }, output: s.object({ rows: s.array(docOutput) }) })

export interface DocReadOptions {
  readonly provider: () => PersistenceProvider
  /** Read for each request, so a test can change the policies while the handler lives. */
  readonly scenario: () => Scenario | undefined
  readonly tenant: string
  readonly actor?: string
  readonly cache?: CacheAdapter
  readonly shareAcrossCallers?: boolean
}
/** A custom read of the documents, returning whole rows the way a careless `load` does; only the field rules stand in between. */
export function docReader(options: DocReadOptions) {
  const { doc } = pushdownEntities({})
  const runtime = {
    adapterDeps: { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey }: { moduleKey: string }) => bundleFor(options.scenario(), moduleKey) },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: options.tenant }, options.actor), DOC_MODULE),
    scope: { scope: "tenant" }, createPersistence: options.provider, getCacheAdapter: () => Promise.resolve(options.cache ?? new SharedCache()),
    runtimeCapabilities: { deferredExecution: false, cache: true },
  } as unknown as CrudRuntime
  const read = defineRead({
    contract: docContract, moduleKey: DOC_MODULE, action: "read", skipCapabilityCheck: true,
    returns: { entity: doc, at: "rows" },
    ...(options.cache ? { cache: { reads: [doc], ...(options.shareAcrossCallers ? { shareAcrossCallers: true } : {}) } } : {}),
    load: async ({ input, persistence, readScope }) => {
      const { rows } = await persistence.repository(docDescriptor as never).findMany({
        filter: input.query.status === undefined ? readScope! : Predicate.and(readScope!, Predicate.eq("status", input.query.status)),
        sort: [{ field: "id", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: 50 },
      } as never)
      return { rows }
    },
  })
  const handler = createReadHandler(withRoute(runtime, docContract), read)
  return async (status?: string) => {
    const response = await handler(request(`/custom/docs${status === undefined ? "" : `?status=${status}`}`))
    if (response.status === 500) throw reported.at(-1)!
    return { status: response.status, body: await response.json() as { rows?: Record<string, unknown>[] } }
  }
}

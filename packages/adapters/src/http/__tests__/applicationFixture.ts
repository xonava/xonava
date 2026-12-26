import { defineAbacModule, Predicate, UnauthorizedError } from "@xonava/core/domain"
import type { CompiledScopeResolverBinding } from "@xonava/core/bootstrap"
import { defineEntity } from "@xonava/core/entity"
import type { FeatureFlagProvider } from "@xonava/core/feature-flags"
import type { LiveBus } from "@xonava/core/live"
import { createInMemoryQuotaStore, createQuota, type QuotaPort } from "@xonava/core/quota"
import { createUnrestrictedMutationPlan, createVerifiedScopeResolution } from "@xonava/core/security"
import { InMemoryRateLimitStore } from "../../cache/inMemoryRateLimitStore"
import { contractSchema as s } from "../../openapi/contractSchema"
import { defineRouteContract } from "../../openapi/routeContract"
import type { ApplicationRuntime } from "../createApplication"
import { defineMutation } from "../defineMutation"
import { defineRead } from "../defineRead"
import { request } from "./customReadFixture"
import { liveWorld, orderInput, type Order } from "./liveQueryFixture"
import { readPolicy } from "./publicReadFixture"
import { trustedSession } from "./canonicalRequest"

type Over = Record<string, unknown>
export const LIMIT = { max: 100, timeWindow: "1 minute", consistency: "atomic" } as const

/** The steps a request went through, in order. */
export const steps: string[] = []

/** The world of orders with every port of a runtime, each noting when it is asked. Orders are served from the resolver's tenant. */
export function applicationWorld(over: { runtime?: Over; deps?: Over; quotaPort?: (port: QuotaPort) => QuotaPort; bus?: LiveBus } = {}) {
  steps.length = 0
  const state = { flags: { on: true } as Record<string, unknown>, flagError: undefined as unknown, csrf: true, denied: false, now: 1_000_000 }
  const audits: Record<string, unknown>[] = []
  const world = liveWorld(over.bus ? { bus: over.bus } : {})
  world.seed({ id: "1", title: "a" }, { id: "2", title: "b", owner: "dan" }, { id: "3", tenantId: "t2", title: "a", owner: "eve" })
  const base = world.apps.t1!.runtime
  const featureFlags: FeatureFlagProvider = { evaluate: async (key) => { steps.push("flag"); if (state.flagError !== undefined) throw state.flagError as Error; return { key, value: state.flags[key] as never, reason: "STATIC", evaluatedAt: new Date() } } }
  const memory = createInMemoryQuotaStore({ now: () => state.now })
  const port = over.quotaPort?.(memory) ?? memory
  const quota = createQuota({ port: { ...port, consume: (...args) => { steps.push("quota"); return port.consume(...args) } }, quotas: { calls: { limit: 3, windowMs: 1_000 }, big: { limit: 1_000, windowMs: 1_000 } }, now: () => state.now })
  const limits = new InMemoryRateLimitStore()
  const resolver: CompiledScopeResolverBinding = {
    key: "tenant", definitionVersion: 1, allowedTargetKinds: ["tenant"],
    resolver: { key: "tenant", resolve: async (input) => createVerifiedScopeResolution("tenant", { kind: "tenant", tenantId: String(input.sessionFacts?.tenantId ?? "t1") }) },
  }
  const { routeBindings: _bindings, ...normalization } = base.requestNormalization
  const runtime = {
    ...base,
    adapterDeps: {
      ...base.adapterDeps,
      assertValidCsrf: () => { steps.push("csrf"); if (!state.csrf) throw new UnauthorizedError() },
      resolveAbacBundle: (args: never) => { steps.push("permission"); return state.denied ? Promise.resolve(null) : base.adapterDeps.resolveAbacBundle(args) },
      getRateLimitStore: async () => { steps.push("rate limit"); return limits },
      resolveClientIp: () => "9.9.9.9",
      ...over.deps,
    },
    requestNormalization: {
      ...normalization,
      resolverBindings: new Map([["tenant", resolver]]),
      resolveTrustedSession: async ({ request }: { request: Request }) => {
        steps.push("session")
        const user = /user=(\w+)/.exec(request.headers.get("cookie") ?? "")?.[1]
        if (!user) return undefined
        const tenantId = world.tenantOf(user)
        return { ...trustedSession({ kind: "tenant", tenantId }, user), resolverFacts: { tenantId } }
      },
    },
    auditSinkFactory: () => ({ write: async (record: unknown) => { audits.push(record as Record<string, unknown>) } }),
    featureFlags, quota, runtimeCapabilities: { deferredExecution: true, cache: true },
    ...over.runtime,
  } as unknown as ApplicationRuntime
  return { ...world, runtime, state, audits, quota, limits, memory }
}
export type ApplicationWorld = ReturnType<typeof applicationWorld>

export const ordersWith = (over: Over = {}) => defineEntity({ ...orderInput, ...over } as typeof orderInput)

export const publicRead = {
  catalog: defineAbacModule({ moduleKey: "sales", actions: ["read"], capabilities: [], fields: { owner: { key: "owner", type: "string", operators: ["equals"] } } }),
  list: { fields: ["id", "title"], policies: [readPolicy("sales", "owner", "alice")], limits: { maxPageSize: 5, maxOffset: 50, maxPredicateNodes: 10, maxSortFields: 2 } },
}

const record = s.object({ id: s.string(), title: s.string(), version: s.integer() })
export const readOf = (orders: ReturnType<typeof ordersWith>, over: Over = {}, contract: Over = {}) => defineRead({
  contract: defineRouteContract({ operationId: "titledOrders", method: "GET", path: "/orders/titled/{title}", params: { title: s.string() }, output: s.object({ items: s.array(record) }), ...contract } as never),
  moduleKey: "sales", action: "read", skipCapabilityCheck: true, returns: { entity: orders, at: "items" }, cache: { reads: [orders] },
  load: async ({ input, persistence, readScope }: any) => {
    const { rows } = await persistence.repository(orders.entity).findMany({ filter: Predicate.and(readScope, Predicate.eq("title", input.params.title)) })
    return { items: rows }
  },
  ...over,
} as never)

/** Renames an order. `mode` says who owns the idempotency key; `fail` lets a test stop the work. */
export const mutationOf = (orders: ReturnType<typeof ordersWith>, over: Over = {}, contract: Over = {}, mode: "required" | "derived" | "forbidden" = "required", fail?: () => void) => defineMutation({
  contract: defineRouteContract({ operationId: "renameOrder", method: "POST", path: "/orders/{id}/rename", params: { id: s.string() }, body: s.object({ title: s.string({ maxLength: 20 }) }), output: record, successStatus: 202, idempotency: mode, ...contract } as never),
  moduleKey: "sales", action: "update", skipCapabilityCheck: true,
  ...(mode === "forbidden" ? {} : { changes: [orders], resource: ({ input }: any) => ({ entity: "Order", id: input.id }), recover: async ({ resource, persistence }: any) => await persistence.repository(orders.entity).findById(String(resource.id)) }),
  toInput: ({ input }: any) => ({ id: input.params.id, title: input.body.title }),
  operation: {
    key: "sales.renameOrder", kind: "mutation", atomicity: { kind: "standard", mode: "required" },
    idempotency: mode === "derived" ? { mode, key: (input: { id: string; title: string }) => `${input.id}-${input.title}` } : { mode },
    ...(mode === "forbidden" ? {} : { audit: { action: "orders.rename", resourceType: "orders", auditGuarantee: "best-effort", resolveResourceId: ({ input }: any) => input.id } }),
    authorization: { authorize: async ({ operation }: any) => ({ allowed: true, plan: createUnrestrictedMutationPlan({ identity: operation.request.identity, scope: operation.request.scope, writableFields: new Set(["title", "version"]) }) }) },
    execute: async ({ operation, input }: any) => {
      fail?.()
      const repository = operation.persistence.repository(orders.entity)
      const current = await repository.findById(input.id) as Order
      return await repository.updateOneWhereReturning(Predicate.eq("id", input.id), { title: input.title }, { optimisticConcurrency: { expectedVersion: current.version } })
    },
  },
  ...over,
} as never)

let keys = 0
/** A request as a client sends it. A write gets its own key unless one is given; `key: null` sends none. */
export function send(method: string, path: string, options: { user?: string | undefined; body?: unknown; key?: string | null; version?: number } = {}): Request {
  const { user = "alice", body, key, version } = options
  return request(path, {
    ...("user" in options && options.user === undefined ? {} : { cookie: `user=${user}` }),
    ...(body === undefined ? {} : { "content-type": "application/json" }),
    ...(method === "GET" || method === "HEAD" || key === null ? {} : { "idempotency-key": key ?? `key-${keys++}` }),
    ...(version === undefined ? {} : { "if-match": `"${version}"` }),
  }, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

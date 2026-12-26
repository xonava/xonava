import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import WebSocket from "ws"
import { z } from "zod"
import { bindAbacSecurityDigest, ConflictError, evaluatePredicate, Predicate, UnauthorizedError, type PredicateNode } from "@xonava/core/domain"
import { defineEntity, type EntityDefinitionInput } from "@xonava/core/entity"
import type { IdempotencyPort } from "@xonava/core/events"
import { createInMemoryLiveBus, createLiveHub, defineEntityLiveTopics, type LiveBus, type LiveTimings } from "@xonava/core/live"
import { createLiveClient, type LiveChange, type LiveClientSocketConstructor, type LiveSubscriptionEnd } from "@xonava/core/live-client"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { InMemoryCacheAdapter } from "../../cache"
import { createNodeLiveEndpoint } from "../../live-node"
import { CRUD, type CrudRuntime } from "../crud"
import { resolveEndpointRequestContext } from "../customEndpoint"
import { entityLiveAccess } from "../entityLive"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"

export type Order = { id: string; tenantId: string; owner: string; title: string; version: number }
/** One process, so what it holds in memory is shared by everyone there is. */
export class SharedCache extends InMemoryCacheAdapter { override readonly capabilities = { tagGenerationConsistency: "linearizable", coherenceScope: "shared", generationsDecideValidity: true } as never }
/** What a user may read: every row, their own rows, or nothing. Everyone who may read may also write. */
export type Right = "all" | "own" | "none"

export const ORIGIN = "https://app.example.com"
export const orderInput: EntityDefinitionInput<Order, { owner: string; title: string }, { title: string }> = {
  moduleKey: "sales",
  entity: { name: "Order", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, owner: { type: "string" }, title: { type: "string" }, version: { type: "number" } } },
  entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, audit: false, cache: {}, filterableColumns: [], sortableColumns: ["id"],
  validation: { createBody: z.object({ owner: z.string(), title: z.string() }), updateBody: z.object({ title: z.string() }), idParams: z.object({ id: z.string().max(200) }) },
}
export const orderEntity = defineEntity(orderInput)
export const LIST = ["entity.list", { entity: "sales:Order" }] as const
export const RECORD = (id: string) => ["entity.record", { entity: "sales:Order", id }] as const

/** Receipts as the real stores keep them, in the transaction of the write: a committed one that was not completed is handed to the retry. */
function receipts() {
  type Row = { committed?: { resource?: unknown; invalidations?: readonly string[] }; result?: unknown }
  const rows = new Map<string, Row>()
  const key = (args: { scope: string; key: string }) => `${args.scope} ${args.key}`
  const state = { failComplete: false }
  const port = {
    acquire: async (args: { scope: string; key: string }) => {
      const row = rows.get(key(args))
      if (!row) { rows.set(key(args), {}); return { outcome: "acquired", token: "t" } }
      if (row.result !== undefined) return { outcome: "replay", result: row.result }
      return row.committed ? { outcome: "business-committed", token: "t2", ...row.committed } : { outcome: "in-progress" }
    },
    renew: async () => undefined,
    markCommittedInTransaction: async (item: { scope: string; key: string; resource?: unknown; invalidations?: readonly string[] }) => { rows.get(key(item))!.committed = { resource: item.resource, ...(item.invalidations ? { invalidations: item.invalidations } : {}) } },
    complete: async (args: { scope: string; key: string; result: unknown }) => { if (state.failComplete) throw new Error("the process stopped here"); rows.get(key(args))!.result = args.result },
    abandon: async (args: { scope: string; key: string }) => { if (!rows.get(key(args))?.committed) rows.delete(key(args)) },
  }
  return { state, port: <T>() => port as unknown as IdempotencyPort<T> }
}

export function liveWorld(options: { bus?: LiveBus; runtime?: Partial<CrudRuntime>; timings?: Partial<LiveTimings> } = {}) {
  let table = new Map<string, Order>()
  const rights = new Map<string, Right>([["alice", "all"], ["bob", "all"], ["dan", "own"], ["carol", "none"], ["eve", "all"]])
  const tenants: Readonly<Record<string, string>> = { eve: "t2" }
  const tenantOf = (user: string) => tenants[user] ?? "t1"
  const failures = { commit: false, read: false }
  const select = (filter?: PredicateNode) => { if (failures.read) throw new Error("database down"); return [...table.values()].filter((row) => !filter || evaluatePredicate(row, filter)) }
  // As a case-insensitive column does it: an upper-case id finds the row.
  const byId = (id: string) => table.get(id) ?? table.get(id.toLowerCase())
  const repository = {
    findById: async (id: string) => byId(id) ?? null,
    findOneWhere: async (filter: PredicateNode) => structuredClone(select(foldIds(filter))[0]) ?? null,
    findMany: async ({ filter }: { filter?: PredicateNode }) => { const rows = structuredClone(select(filter)); return { rows, rowCount: rows.length, page: 1, pageSize: 20 } },
    countUpTo: async (filter: PredicateNode | undefined, limit: number) => Math.min(select(filter).length, limit),
    insert: async (row: Order) => { table.set(row.id, { ...row }); return { ...row } },
    updateOneWhereReturning: async (filter: PredicateNode, patch: Partial<Order>) => {
      const current = select(foldIds(filter))[0]
      if (!current) return null
      const updated = { ...current, ...patch, version: current.version + 1 }
      table.set(updated.id, updated)
      return { ...updated }
    },
    deleteWhere: async (filter: PredicateNode) => { const rows = select(foldIds(filter)); for (const { id } of rows) table.delete(id); return { deletedCount: rows.length } },
  }
  const persistence = {
    dialect: "test",
    capabilities: { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 },
    repository: () => repository,
    runInTransaction: async (work: (provider: PersistenceProvider) => Promise<unknown>) => {
      const before = structuredClone(table)
      try { const result = await work(persistence); if (failures.commit) throw new ConflictError("the commit failed"); return result } catch (error) { table = before; throw error }
    },
  } as unknown as PersistenceProvider

  const bundleOf = (user: string) => {
    const right = rights.get(user)!
    return bindAbacSecurityDigest({
      cacheScopeKey: `${user}:${right}`, mode: "platform", moduleKey: "sales", context: {}, defaultEffect: "deny", fieldCatalog: {},
      policies: right === "none" ? [] : [{
        source: { policyId: `p-${right}`, scopeType: "platform_default" }, moduleKey: "sales", effect: "allow", priority: 1,
        payload: { actions: ["read", "create", "update", "delete"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } } },
        compiledConditions: right === "all" ? { kind: "literal", value: true } : Predicate.eq("owner", user),
      }],
    } as never)
  }
  const cache = new SharedCache()
  const bus = options.bus ?? createInMemoryLiveBus()
  const idempotency = receipts()
  const userOf = (request: Request) => /user=(\w+)/.exec(request.headers.get("cookie") ?? "")?.[1]
  const runtimeOf = (tenantId: string): CrudRuntime => {
    const base = canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId }), "sales")
    return {
      adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: idempotency.port, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: async ({ context }) => bundleOf(context.identity.actor.id) },
      requestNormalization: { ...base, resolveTrustedSession: async ({ request }) => { const user = userOf(request); if (!user) throw new UnauthorizedError(); return trustedSession({ kind: "tenant", tenantId }, user) } },
      scope: { scope: "tenant" }, createPersistence: () => persistence, getCacheAdapter: async () => cache, runtimeCapabilities: { deferredExecution: false, cache: true },
      live: { bus }, ...options.runtime,
    }
  }
  const apps = Object.fromEntries(["t1", "t2"].map((tenant) => { const runtime = runtimeOf(tenant); return [tenant, { runtime, handlers: CRUD(orderEntity, runtime) }] }))
  let keys = 0
  /** A request of a user through the generated routes. */
  const call = async (user: string, method: "GET" | "POST" | "PATCH" | "DELETE", id?: string, body?: unknown, extra: { key?: string; version?: number } = {}) => {
    const { handlers } = apps[tenantOf(user)]!
    const request = new Request(`https://api.example.com/orders${id === undefined ? "" : `/${id}`}`, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: { cookie: `user=${user}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...(method === "GET" ? {} : { "idempotency-key": extra.key ?? `key-${keys++}` }), ...(extra.version === undefined ? {} : { "if-match": `"${extra.version}"` }) },
    })
    const params = { params: Promise.resolve({ id }) }
    const response = method === "GET" ? await (id === undefined ? handlers.list(request) : handlers.detail(request, { id })) : method === "POST" ? await handlers.create(request) : method === "PATCH" ? await handlers.update(request, params) : await handlers.delete(request, params)
    return { status: response.status, body: await response.json() as Record<string, unknown> & { rows?: Order[] } }
  }
  const seed = (...rows: (Partial<Order> & { id: string })[]) => { for (const row of rows) table.set(row.id, { tenantId: "t1", owner: "alice", title: "old", version: 1, ...row }) }

  const access = entityLiveAccess(orderEntity, apps.t1!.runtime)
  const resolveContext = (request: Request) => {
    const user = userOf(request)
    if (!user) throw new UnauthorizedError()
    return resolveEndpointRequestContext({ request, routeKey: "list", normalization: apps[tenantOf(user)]!.runtime.requestNormalization })
  }
  const context = (user: string) => resolveContext(new Request("https://api.example.com/live", { headers: { cookie: `user=${user}` } }))

  /** A real server with a real socket for each client. */
  const listen = async () => {
    const hub = createLiveHub({ bus, topics: defineEntityLiveTopics([access]), timings: { coalesceMs: 5, ...options.timings } })
    const endpoint = createNodeLiveEndpoint({ hub, path: "/live", origin: "https://api.example.com", allowedOrigins: [ORIGIN], closeTimeoutMs: 300, resolveContext })
    const server = createServer(); endpoint.attach(server)
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const { port } = server.address() as AddressInfo
    const clients: { close(): void }[] = []
    const connect = (user: string) => {
      class UserSocket extends WebSocket { constructor(url: string, protocols: string) { super(url, protocols, { headers: { cookie: `user=${user}` }, origin: ORIGIN }) } }
      const client = createLiveClient({ url: `ws://127.0.0.1:${port}/live`, WebSocket: UserSocket as unknown as LiveClientSocketConstructor, baseDelayMs: 20, gapSpreadMs: 0 })
      clients.push(client)
      const watch = (target: readonly [string, Readonly<Record<string, string>>], onChange?: (change: LiveChange) => unknown) => {
        const changes: LiveChange[] = []; const ends: LiveSubscriptionEnd["reason"][] = []
        const stop = client.subscribe(...target, (change) => { changes.push(change); return onChange?.(change) }, { onEnd: ({ reason }) => { ends.push(reason) } })
        return { changes, ends, stop }
      }
      return { client, watch }
    }
    const close = async () => { for (const client of clients) client.close(); await endpoint.close(); server.closeAllConnections(); server.close() }
    return { hub, connect, close }
  }
  return { rights, failures, cache, bus, idempotency: idempotency.state, apps, call, seed, access, context, listen, rows: () => table, tenantOf }
}

/** The filter with the value of its `id` comparison in lower case. */
function foldIds(filter: PredicateNode): PredicateNode {
  return JSON.parse(JSON.stringify(filter), (_key, value: unknown) => {
    const node = value as { kind?: string; field?: string; value?: unknown } | null
    return node && typeof node === "object" && node.field === "id" && typeof node.value === "string" ? { ...node, value: node.value.toLowerCase() } : value
  }) as PredicateNode
}

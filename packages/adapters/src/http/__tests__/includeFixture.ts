import { vi } from "vitest"
import { z } from "zod"
import { bindAbacSecurityDigest, evaluatePredicate, Predicate, type NormalizedAbacPolicy, type PredicateNode } from "@xonava/core/domain"
import { defineEntity, type CompiledEntityDefinition, type IncludeBudget } from "@xonava/core/entity"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { InMemoryCacheAdapter } from "../../cache/inMemoryCacheAdapter"
import { CRUD, type CrudRuntime } from "../crud"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"

export type Row = Record<string, unknown>
type Def = CompiledEntityDefinition<any, any, any, any, any, any, any>

export interface Policy {
  /** The row predicate of the module's read policy; absent means every row. */
  readonly rows?: PredicateNode
  /** A field read allowlist (`name: allow`, others omitted); absent means every field. */
  readonly fields?: Readonly<Record<string, "allow" | "mask" | "omit">>
  /** No policy bundle at all for the actor on this module. */
  readonly unavailable?: boolean
  /** The module is not enabled for the actor (capability check). */
  readonly disabled?: boolean
  /** No read policy: the read scope is empty. */
  readonly noRead?: boolean
}

const conditions = { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } }

export async function bundle(moduleKey: string, policy: Policy = {}) {
  const policies: NormalizedAbacPolicy[] = policy.noRead ? [] : [{
    source: { policyId: `${moduleKey}-read`, scopeType: "tenant_default" },
    moduleKey,
    effect: "allow",
    priority: 1,
    payload: { actions: ["read"], capabilities: [], conditions, ...(policy.fields ? { fieldAccess: { read: policy.fields } } : {}) },
    compiledConditions: policy.rows ?? Predicate.alwaysTrue(),
  }]
  return bindAbacSecurityDigest({ mode: "tenant", moduleKey, policies, context: {}, defaultEffect: "deny", fieldCatalog: {} })
}

/** Plain-row persistence over named tables. It applies the filter it is given and nothing else; scoping is the framework's job. */
export function memoryPersistence(tables: Record<string, Row[]>, options: { readonly ignoreFilter?: ReadonlySet<string> } = {}) {
  const calls: Array<{ entity: string; method: string; filter?: PredicateNode; sort?: unknown; pagination?: unknown }> = []
  const repositories = new Map<string, unknown>()
  const select = (name: string, filter?: PredicateNode) => (tables[name] ?? []).filter((row) => options.ignoreFilter?.has(name) || !filter || evaluatePredicate(row, filter))
  const repository = (entity: EntityDescriptor<Row>) => {
    const existing = repositories.get(entity.name)
    if (existing) return existing
    const pk = entity.primaryKey ?? "id"
    const created = {
      findById: vi.fn(async (id: string) => { calls.push({ entity: entity.name, method: "findById" }); return (tables[entity.name] ?? []).find((row) => row[pk] === id) ?? null }),
      findOneWhere: vi.fn(async (filter: PredicateNode) => { calls.push({ entity: entity.name, method: "findOneWhere", filter }); return select(entity.name, filter)[0] ?? null }),
      countUpTo: vi.fn(async (filter: PredicateNode | undefined, limit: number) => Math.min(select(entity.name, filter).length, limit)),
      findMany: vi.fn(async (query?: { filter?: PredicateNode; sort?: Array<{ field: string; direction: string }>; pagination?: { page?: number; pageSize?: number } }) => {
        calls.push({ entity: entity.name, method: "findMany", ...(query?.filter ? { filter: query.filter } : {}), ...(query?.sort ? { sort: query.sort } : {}), ...(query?.pagination ? { pagination: query.pagination } : {}) })
        const rows = select(entity.name, query?.filter)
        const field = query?.sort?.[0]?.field ?? pk
        const direction = query?.sort?.[0]?.direction === "desc" ? -1 : 1
        rows.sort((a, b) => (String(a[field]) < String(b[field]) ? -1 : String(a[field]) > String(b[field]) ? 1 : 0) * direction)
        const pageSize = Math.min(query?.pagination?.pageSize ?? 20, 100)
        const page = query?.pagination?.page ?? 1
        return { rows: rows.slice((page - 1) * pageSize, page * pageSize).map((row) => ({ ...row })), rowCount: rows.length, page, pageSize }
      }),
    }
    repositories.set(entity.name, created)
    return created
  }
  const persistence = {
    dialect: "memory",
    capabilities: { interactiveTransactions: false, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 },
    repository,
  } as unknown as PersistenceProvider
  return { persistence, calls, tables }
}

const idParams = z.object({ id: z.string() })
const none = { routes: { create: false, update: false, delete: false }, cache: false, audit: false, validation: { idParams } } as const

export function entities(options: { readonly limits?: Partial<IncludeBudget>; readonly userIncludes?: { list?: string[]; detail?: string[] }; readonly cache?: boolean; readonly readAudit?: boolean; readonly orgHook?: boolean; readonly orgDetailDisabled?: boolean; readonly orgListHook?: boolean; readonly orgAudit?: "no-read"; readonly postListDisabled?: boolean } = {}) {
  const organization: Def = defineEntity({
    moduleKey: "inc.organization", ...none,
    entity: { name: "organization", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, secretCode: { type: "string" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    ...(options.readAudit ? { audit: { resource: "organization", readAudit: true, emitOn: [] } } : {}),
    ...(options.orgAudit === "no-read" ? { audit: { resource: "organization", emitOn: [] } } : {}),
    ...(options.orgListHook ? { crud: { list: { projectResult: ({ rows }: { rows: Row[] }) => Promise.resolve(rows) } } } : {}),
    ...(options.orgDetailDisabled ? { routes: { detail: false, create: false, update: false, delete: false } } : {}),
    ...(options.orgHook ? { crud: { detail: { projectResult: ({ row }: { row: Row }) => Promise.resolve(row) } } } : {}),
  } as never)
  const post: Def = defineEntity({
    moduleKey: "inc.post", ...none,
    entity: { name: "post", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, authorId: { type: "string" }, title: { type: "string" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    ...(options.postListDisabled ? { routes: { list: false, create: false, update: false, delete: false } } : {}),
    relations: { author: { kind: "many-to-one", target: () => user, localKey: "authorId", targetKey: "id" } },
  } as never)
  const user: Def = defineEntity({
    moduleKey: "inc.user", ...none,
    entity: { name: "user", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, orgId: { type: "string", nullable: true }, name: { type: "string" }, ranking: { type: "number" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    ...(options.cache ? { cache: { tag: "inc-user", keyPrefix: "inc-user" } } : {}),
    relations: {
      org: { kind: "many-to-one", target: () => organization, localKey: "orgId", targetKey: "id" },
      posts: { kind: "one-to-many", target: () => post, localKey: "id", targetKey: "authorId" },
    },
    includes: { list: options.userIncludes?.list ?? ["org", "posts", "posts.author"], detail: options.userIncludes?.detail ?? ["org", "posts", "posts.author"] },
    ...(options.limits ? { includeLimits: options.limits } : {}),
  } as never)
  return { organization, post, user }
}

export const seed = (): Record<string, Row[]> => ({
  organization: [
    { id: "o1", tenantId: "t1", name: "Org One", secretCode: "s-1" },
    { id: "o2", tenantId: "t1", name: "Org Two", secretCode: "s-2" },
    { id: "ox", tenantId: "t2", name: "Foreign Org", secretCode: "s-x" },
  ],
  user: [
    { id: "u1", tenantId: "t1", orgId: "o1", name: "Ann", ranking: 1 },
    { id: "u2", tenantId: "t1", orgId: "o2", name: "Bob", ranking: 2 },
    { id: "u3", tenantId: "t1", orgId: "ox", name: "Cy", ranking: 3 },
    { id: "u4", tenantId: "t1", orgId: null, name: "Di", ranking: 4 },
    { id: "ux", tenantId: "t2", orgId: "ox", name: "Other Tenant", ranking: 9 },
  ],
  post: [
    { id: "p1", tenantId: "t1", authorId: "u1", title: "One" },
    { id: "p2", tenantId: "t1", authorId: "u1", title: "Two" },
    { id: "p3", tenantId: "t1", authorId: "u2", title: "Three" },
    { id: "px", tenantId: "t2", authorId: "u1", title: "Foreign post by u1" },
  ],
})

export function harness(options: {
  readonly policies?: Readonly<Record<string, Policy>>
  readonly tables?: Record<string, Row[]>
  readonly graph?: ReturnType<typeof entities>
  readonly entityOptions?: Parameters<typeof entities>[0]
  readonly ignoreFilter?: ReadonlySet<string>
  readonly auditRecords?: unknown[]
  readonly tenantId?: string
} = {}) {
  const graph = options.graph ?? entities(options.entityOptions)
  const store = memoryPersistence(options.tables ?? seed(), options.ignoreFilter ? { ignoreFilter: options.ignoreFilter } : {})
  const tenantId = options.tenantId ?? "t1"
  const policies = options.policies ?? {}
  const cacheAdapter = new InMemoryCacheAdapter()
  const runtime = (moduleKey: string): CrudRuntime => ({
    adapterDeps: {
      assertValidCsrf: () => undefined,
      resolveModuleAuthorizationFacts: ({ moduleKey: asked }: { moduleKey: string }) => {
        const disabled = Object.entries(policies).some(([key, policy]) => policy.disabled && `inc.${key}` === asked)
        const enabled = allowAllModuleFacts({ moduleKey: asked })
        return disabled ? { ...enabled, enabledModuleKeys: [] } : enabled
      },
      resolveAbacBundle: async ({ moduleKey: asked }: { moduleKey: string }) => {
        const policy = policies[asked.replace("inc.", "")] ?? {}
        return policy.unavailable ? null : bundle(asked, policy)
      },
    } as never,
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId }), moduleKey),
    scope: { scope: "tenant" },
    createPersistence: () => store.persistence,
    getCacheAdapter: () => Promise.resolve(cacheAdapter),
    ...(options.auditRecords ? { auditSinkFactory: () => ({ write: (record: unknown) => { options.auditRecords!.push(record); return Promise.resolve() } }) as never } : {}),
    resources: [graph.organization, graph.post, graph.user],
    runtimeCapabilities: { deferredExecution: false, cache: true },
  })
  const handlers = {
    user: CRUD(graph.user, runtime("inc.user")),
    organization: CRUD(graph.organization, runtime("inc.organization")),
    post: CRUD(graph.post, runtime("inc.post")),
  }
  const get = (path: string) => new Request(`https://example.test${path}`)
  return { graph, store, handlers, get, runtime, cacheAdapter }
}

export async function json(response: Response): Promise<any> {
  return response.json()
}

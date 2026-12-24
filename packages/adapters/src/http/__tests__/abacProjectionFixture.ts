import { z } from "zod"
import { bindAbacSecurityDigest, evaluatePredicate, Predicate, type NormalizedAbacPolicy, type PredicateNode } from "@xonava/core/domain"
import { defineEntity, type CompiledEntityDefinition, type EntityCacheConfig } from "@xonava/core/entity"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import type { CursorIntegrityPort } from "@xonava/core/query"
import { hmacSha256 } from "@xonava/core/serialization"
import { CRUD } from "../crud"
import type { CacheAdapter } from "@xonava/core/cache"
import type { TelemetryPort } from "@xonava/core/telemetry"
import { InMemoryCacheAdapter } from "../../cache/inMemoryCacheAdapter"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"

/**
 * Projection pushdown on ABAC list routes: one catalog of entities, policy scenarios, rows and requests that the handler
 * tests and the pg / mysql / d1 integration suites all run, so a scenario that holds on an in-memory store is the scenario
 * proved on every database. The scenarios cover masked fields, a field whose visibility depends on another (non-requested)
 * column, allowlists, deny policies, NULL (UNKNOWN) conditions, a condition on a name that is not a column, and includes.
 */

type Def = CompiledEntityDefinition<any, any, any, any, any, any, any>
export type Row = Record<string, unknown>

export const TENANT = "t1"
export const DOC_MODULE = "pd.doc"
export const PERSON_MODULE = "pd.person"

export interface DocRow { id: string; tenantId: string; version: number; authorId: string | null; title: string; status: string; owner: string | null; classification: string | null; ranking: number; body: string; secret: string }
export interface PersonRow { id: string; tenantId: string; name: string; secret: string }

export const docDescriptor: EntityDescriptor<DocRow> = {
  name: "pd_doc", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: {
    id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" }, authorId: { type: "string", nullable: true },
    title: { type: "string" }, status: { type: "string" }, owner: { type: "string", nullable: true }, classification: { type: "string", nullable: true },
    ranking: { type: "number" }, body: { type: "string" }, secret: { type: "string" },
  },
}
export const personDescriptor: EntityDescriptor<PersonRow> = {
  name: "pd_person", primaryKey: "id", tenantField: "tenantId",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, secret: { type: "string" } },
}
export const DOC_FIELDS = Object.keys(docDescriptor.fields)

const body = (n: number) => JSON.stringify({ n, note: `wide-${n}`.repeat(4) })
const owners = ["ann", null, "bob", "ann", null, "cy"] as const
const classes = ["restricted", null, "public", "restricted", "public", null] as const
const statuses = ["open", "closed", "held", "open", "held", "closed"] as const

export const seedDocs: DocRow[] = [
  ...Array.from({ length: 14 }, (_, index): DocRow => ({
    id: `d${String(index + 1).padStart(2, "0")}`, tenantId: TENANT, version: 1 + (index % 3), authorId: index % 4 === 3 ? null : `p${(index % 3) + 1}`,
    title: `Title ${index + 1}`, status: statuses[index % 6]!, owner: owners[index % 6]!, classification: classes[index % 6]!, ranking: (index * 7) % 10, body: body(index + 1), secret: `s-${index + 1}`,
  })),
  { id: "dx1", tenantId: "t2", version: 1, authorId: "px1", title: "Foreign", status: "open", owner: "ann", classification: "restricted", ranking: 1, body: body(99), secret: "s-foreign" },
]
export const seedPeople: PersonRow[] = [
  { id: "p1", tenantId: TENANT, name: "Pat", secret: "ps-1" },
  { id: "p2", tenantId: TENANT, name: "Quinn", secret: "ps-2" },
  { id: "p3", tenantId: TENANT, name: "Rae", secret: "ps-3" },
  { id: "px1", tenantId: "t2", name: "Foreign person", secret: "ps-x" },
]

/** An allow policy's read map is an allowlist, so a pure mask or omission lists every other field as allowed. */
const allowOthers = (over: Record<string, "allow" | "mask" | "omit">): Record<string, "allow" | "mask" | "omit"> => ({ ...Object.fromEntries(Object.keys(docDescriptor.fields).map((field) => [field, "allow" as const])), ...over })
const conditions = { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } }
type ReadMap = Record<string, "allow" | "mask" | "omit">
const pol = (id: string, effect: "allow" | "deny", priority: number, when: PredicateNode, read?: ReadMap, moduleKey = DOC_MODULE, query?: { filter: string[]; search: string[]; sort: string[] }): NormalizedAbacPolicy => ({
  source: { policyId: id, scopeType: "tenant_default" }, moduleKey, effect, priority,
  payload: { actions: ["read"], capabilities: [], conditions, ...(read || query ? { fieldAccess: { ...(read ? { read } : {}), ...(query ? { query } : {}) } } : {}) },
  compiledConditions: when,
})
/** Admits every row of the module (the top tier decides the row scope), and names no field: it takes no part in field visibility. */
const everyRow = (moduleKey = DOC_MODULE) => pol(`${moduleKey}-rows`, "allow", 1000, Predicate.alwaysTrue(), undefined, moduleKey)

export interface Scenario {
  readonly name: string
  readonly policies: readonly NormalizedAbacPolicy[]
  /** True when the read set cannot be proved: the repository must be asked for full rows. */
  readonly full?: boolean
  /** True when the policies deny every field to queries, so a request that names `fields` is refused (the same with and without pushdown). */
  readonly refusesFields?: boolean
}

export const scenarios: readonly Scenario[] = [
  { name: "no field policy", policies: [] },
  { name: "mask always", policies: [pol("a", "allow", 10, Predicate.alwaysTrue(), allowOthers({ secret: "mask" }))] },
  { name: "mask depends on a non-requested column", policies: [pol("a", "allow", 10, Predicate.eq("classification", "restricted"), allowOthers({ secret: "mask", body: "omit" }))] },
  { name: "deny on an UNKNOWN (NULL) condition", policies: [pol("a", "deny", 20, Predicate.eq("owner", "ann"), { secret: "omit" })] },
  { name: "allow mask on an UNKNOWN (NULL) condition", policies: [pol("a", "allow", 10, Predicate.eq("owner", "ann"), allowOthers({ title: "mask" }))] },
  { name: "allowlist on a condition", policies: [pol("a", "allow", 50, Predicate.eq("status", "open"), { id: "allow", title: "allow", status: "allow", ranking: "allow" })] },
  { name: "equal-priority allowlists intersect", policies: [
    pol("a", "allow", 50, Predicate.in("status", ["open", "held"]), { id: "allow", title: "allow", status: "allow" }),
    pol("b", "allow", 50, Predicate.isNotNull("classification"), { id: "allow", title: "allow", body: "allow" }),
  ] },
  { name: "allowlist with a higher-priority deny", policies: [
    pol("a", "allow", 50, Predicate.alwaysTrue(), { id: "allow", title: "allow", status: "allow", secret: "mask" }),
    pol("b", "deny", 80, Predicate.gt("ranking", 5), { status: "omit" }),
  ] },
  { name: "deny with the reserved default key", refusesFields: true, policies: [pol("a", "deny", 30, Predicate.eq("classification", "restricted"), { "*": "omit", id: "allow" })] },
  { name: "nested not/or condition", policies: [pol("a", "allow", 10, Predicate.not(Predicate.or(Predicate.isNull("owner"), Predicate.eq("status", "closed"))), allowOthers({ title: "mask", body: "omit" }))] },
  { name: "condition on a name that is not a column", full: true, policies: [pol("a", "allow", 10, Predicate.eq("ghost", 1), allowOthers({ secret: "mask" }))] },
]

/** An unconditional allow that opens every field to filter, search and sort: a masked field may then be asked for through `fields`. */
const queryGrant = pol("grant", "allow", 5, Predicate.alwaysTrue(), undefined, DOC_MODULE, { filter: DOC_FIELDS, search: DOC_FIELDS, sort: DOC_FIELDS })

export async function bundleFor(scenario: Scenario | undefined, moduleKey = DOC_MODULE, grants = true) {
  const policies = moduleKey === DOC_MODULE
    ? [everyRow(), ...(grants ? [queryGrant] : []), ...(scenario?.policies ?? [])]
    : [everyRow(moduleKey), pol("person-mask", "allow", 10, Predicate.alwaysTrue(), { id: "allow", tenantId: "allow", name: "allow", secret: "mask" }, moduleKey)]
  return bindAbacSecurityDigest({ mode: "tenant", moduleKey, policies, context: { scenario: scenario?.name ?? "none" }, defaultEffect: "deny", fieldCatalog: {}, cacheScopeKey: `pd-${scenario?.name ?? "none"}` })
}

const key = new TextEncoder().encode("pushdown-cursor-test-key")
export const cursorIntegrity: CursorIntegrityPort = {
  sign: async (payload) => hmacSha256(key, payload),
  verify: async (payload, signature) => { const expected = hmacSha256(key, payload); return expected.length === signature.length && expected.every((byte, index) => byte === signature[index]) },
}

const idParams = z.object({ id: z.string() })

export type HookMode = "none" | "undeclared" | "declared"
export interface PushdownAppOptions {
  readonly provider: () => PersistenceProvider
  readonly scenario: Scenario | undefined
  readonly abacProjection?: "pushdown" | "full" | undefined
  readonly cursor?: boolean
  readonly hook?: HookMode
  readonly cache?: CacheAdapter
  /** False: no query grants, so a field a policy masks or omits cannot be asked for, filtered or sorted by. Default true. */
  readonly grants?: boolean
  /** The tenant the session belongs to. Default {@link TENANT}. */
  readonly tenant?: string
  /** Another declaration of the doc entity over the same columns (with encrypted fields, which also turns its cache off). */
  readonly docEntity?: EntityDescriptor<any>
  /** The entity's cache invalidation mode. Default: the framework's. */
  readonly invalidation?: "entity" | "entity+scope"
  /** Which answers the entity caches. Default: every list and detail. */
  readonly cacheChoice?: Pick<EntityCacheConfig, "list" | "detail" | "maxEntryBytes">
  readonly telemetry?: TelemetryPort
}

/** The hook reads `body`: a title is suffixed by whether a body exists. It must see the column it declares. */
const titleHook = ({ result }: { result: { rows: Row[] } }) => Promise.resolve({ ...result, rows: result.rows.map((row) => ({ ...row, ...(typeof row.title === "string" ? { title: `${row.title}${typeof row.body === "string" ? "+" : "-"}` } : {}) })) })

export function pushdownEntities(options: Omit<PushdownAppOptions, "provider" | "scenario" | "cache">) {
  const person: Def = defineEntity({
    moduleKey: PERSON_MODULE, routes: { create: false, update: false, delete: false }, cache: false, audit: false, validation: { idParams },
    entity: personDescriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    filterableColumns: ["id", "name"], sortableColumns: ["id", "name"], listDefaults: { sortColumn: "id" },
  } as never)
  const doc: Def = defineEntity({
    moduleKey: DOC_MODULE, routes: { create: false, update: false, delete: false },
    cache: options.docEntity ? false : { tag: "pd-doc", keyPrefix: "pd-doc", ...(options.invalidation !== undefined ? { invalidation: options.invalidation } : {}), ...options.cacheChoice }, audit: false, validation: { idParams },
    entity: options.docEntity ?? docDescriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    filterableColumns: ["id", "title", "status", "owner", "classification", "ranking", "secret"],
    sortableColumns: ["id", "title", "status", "ranking", "secret"], searchableColumns: ["title", "secret"], listDefaults: { sortColumn: "id" },
    relations: { author: { kind: "many-to-one", target: () => person, localKey: "authorId", targetKey: "id" } },
    includes: { list: ["author"], detail: ["author"] },
    ...(options.cursor ? { pagination: { strategy: "cursor", uniqueFields: ["id"] } } : {}),
    ...(options.abacProjection !== undefined || options.hook === "declared"
      ? { list: { ...(options.abacProjection !== undefined ? { abacProjection: options.abacProjection } : {}), ...(options.hook === "declared" ? { projectResultReads: ["body"] } : {}) } }
      : {}),
    ...(options.hook === "declared" || options.hook === "undeclared" ? { crud: { list: { projectResult: titleHook } } } : {}),
  } as never)
  return { doc, person }
}

export function pushdownApp(options: PushdownAppOptions) {
  const { doc, person } = pushdownEntities(options)
  const cache = options.cache ?? new InMemoryCacheAdapter()
  ;(cache as { capabilities: unknown }).capabilities = { tagGenerationConsistency: "linearizable", coherenceScope: "shared" }
  const runtime = (moduleKey: string) => ({
    adapterDeps: {
      assertValidCsrf: () => undefined,
      resolveModuleAuthorizationFacts: ({ moduleKey: asked }: { moduleKey: string }) => allowAllModuleFacts({ moduleKey: asked }),
      resolveAbacBundle: ({ moduleKey: asked }: { moduleKey: string }) => bundleFor(options.scenario, asked, options.grants !== false),
      ...(options.telemetry !== undefined ? { telemetry: options.telemetry } : {}),
    } as never,
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: options.tenant ?? TENANT }), moduleKey),
    scope: { scope: "tenant" as const },
    createPersistence: options.provider,
    getCacheAdapter: () => Promise.resolve(cache),
    resources: [person, doc],
    runtimeCapabilities: { deferredExecution: false, cache: true },
    ...(options.cursor ? { cursorIntegrity } : {}),
  })
  const docHandlers = CRUD(doc, runtime(DOC_MODULE) as never)
  const get = (path: string) => new Request(`https://pd.test${path}`)
  return { docHandlers, doc, person, get, cache }
}

/** The page-list requests the parity matrix runs: field sets, paging, sorting and refused queries. */
export const fieldSets: readonly (string | undefined)[] = [
  undefined, "id", "title", "id,title", "secret", "body,secret", "status,ranking,owner", "title,id,version", "classification", "tenantId", "authorId,title",
  DOC_FIELDS.join(","), "id,secret,body,title,status,owner,classification,ranking,version,authorId,tenantId",
]
export const sortings: readonly (string | undefined)[] = [undefined, JSON.stringify([{ id: "ranking", desc: true }, { id: "id", desc: false }]), JSON.stringify([{ id: "title", desc: false }])]
export const deniedQueries: readonly string[] = [
  `sorting=${encodeURIComponent(JSON.stringify([{ id: "secret", desc: false }]))}`,
  `filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions: [{ field: "secret", operator: "eq", value: "s-1" }] }))}`,
  `filters=${encodeURIComponent(JSON.stringify({ search: "s-1" }))}`,
  "fields=nonexistent", "fields=id,id", "fields=__proto__", "fields=constructor", "fields=",
]

export function listPaths(base = ""): string[] {
  const out: string[] = []
  for (const fields of fieldSets) for (const sorting of sortings) for (const page of [1, 2]) {
    out.push(`${base}/docs?pageSize=5&page=${page}${fields === undefined ? "" : `&fields=${encodeURIComponent(fields)}`}${sorting === undefined ? "" : `&sorting=${encodeURIComponent(sorting)}`}`)
  }
  for (const query of deniedQueries) out.push(`${base}/docs?${query}`)
  return out
}

/** A projecting in-memory store: it applies the filter, the sort, the pagination and the projection it is given, like a database, and records every findMany. */
export interface FindManyCall { readonly entity: string; readonly projection: readonly string[] | undefined; readonly pagination: Record<string, unknown> | undefined }
export function projectingMemory(tables: Record<string, Row[]>) {
  const calls: FindManyCall[] = []
  const repository = (entity: EntityDescriptor<Row>) => ({
    findMany: async (query?: { filter?: PredicateNode; sort?: Array<{ field: string; direction: string }>; projection?: { fields: string[] }; pagination?: { kind?: string; page?: number; pageSize?: number; limit?: number; values?: unknown[]; direction?: string; includeTotal?: boolean } }) => {
      calls.push({ entity: entity.name, projection: query?.projection?.fields, pagination: query?.pagination as Record<string, unknown> | undefined })
      let rows = (tables[entity.name] ?? []).filter((row) => !query?.filter || evaluatePredicate(row, query.filter))
      const field = query?.sort?.[0]?.field ?? entity.primaryKey ?? "id"
      const direction = query?.sort?.[0]?.direction === "desc" ? -1 : 1
      const less = (a: unknown, b: unknown) => (a === b ? 0 : (a as never) < (b as never) ? -1 : 1)
      rows = [...rows].sort((a, b) => less(a[field], b[field]) * direction || less(a.id, b.id))
      const pick = (row: Row): Row => query?.projection
        ? Object.fromEntries(query.projection.fields.map((name) => {
            if (!Object.hasOwn(entity.fields, name)) throw new Error(`Unknown projection field: "${name}"`)
            return [name, row[name]]
          }))
        : { ...row }
      const pagination = query?.pagination
      if (pagination?.kind === "cursor") {
        const after = pagination.values === undefined ? rows : rows.filter((row) => less(row[field], pagination.values![0]) * direction > 0)
        const limit = pagination.limit ?? 10
        return { rows: after.slice(0, limit).map(pick), page: 1, pageSize: limit, pageInfo: { kind: "cursor" as const, hasNextPage: after.length > limit, hasPreviousPage: pagination.values !== undefined } }
      }
      const pageSize = pagination?.pageSize ?? 10
      const page = pagination?.page ?? 1
      return { rows: rows.slice((page - 1) * pageSize, page * pageSize).map(pick), ...(pagination?.includeTotal ? { rowCount: rows.length } : {}), page, pageSize }
    },
    countUpTo: async (filter: PredicateNode | undefined, limit: number) => Math.min(limit, (tables[entity.name] ?? []).filter((row) => !filter || evaluatePredicate(row, filter)).length),
    findById: async (id: string) => (tables[entity.name] ?? []).find((row) => row[entity.primaryKey ?? "id"] === id) ?? null,
    findOneWhere: async (filter: PredicateNode) => (tables[entity.name] ?? []).find((row) => evaluatePredicate(row, filter)) ?? null,
  })
  const persistence = {
    dialect: "memory",
    capabilities: { interactiveTransactions: false, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 },
    repository,
  } as unknown as PersistenceProvider
  return { persistence, calls }
}

/** Wraps a provider so every `findMany` it serves is recorded; the call itself is passed through unchanged. */
export function recordFindMany(provider: PersistenceProvider): { persistence: PersistenceProvider; calls: FindManyCall[] } {
  const calls: FindManyCall[] = []
  const persistence = new Proxy(provider, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown
      if (property !== "repository" || typeof value !== "function") return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value
      return (entity: EntityDescriptor<Row>, ...rest: unknown[]) => {
        const repo = (value as (...a: unknown[]) => Record<string, unknown>).call(target, entity, ...rest)
        return new Proxy(repo, {
          get(inner, name) {
            const member = Reflect.get(inner, name, inner) as unknown
            if (typeof member !== "function") return member
            if (name !== "findMany") return (member as (...a: unknown[]) => unknown).bind(inner)
            return (query?: { projection?: { fields: string[] }; pagination?: Record<string, unknown> }, ...more: unknown[]) => {
              calls.push({ entity: entity.name, projection: query?.projection?.fields, pagination: query?.pagination })
              return (member as (...a: unknown[]) => unknown).call(inner, query, ...more)
            }
          },
        })
      }
    },
  })
  return { persistence, calls }
}

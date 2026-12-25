import { createAnonymousPrincipal, defineAbacModule, type AbacPolicy, type ExecutionScope } from "@xonava/core/domain"
import type { CompiledRouteBinding, CompiledScopeResolverBinding } from "@xonava/core/bootstrap"
import { defineEntity, type CompiledEntityDefinition, type EntityCacheConfig, type EntityCursorPaginationConfig, type EntityPublicReadConfig } from "@xonava/core/entity"
import type { CursorIntegrityPort } from "@xonava/core/query"
import { hmacSha256 } from "@xonava/core/serialization"
import { createVerifiedScopeResolution } from "@xonava/core/security"
import { z } from "zod"
import { InMemoryCacheAdapter } from "../../cache/inMemoryCacheAdapter"
import { CRUD, type CrudRuntime } from "../crud"
import type { CrudRouteBindings, FrameworkRequestNormalization } from "../../server"
import { allowAllAbacBundle, allowAllModuleFacts, trustedSession } from "./canonicalRequest"
import { Predicate } from "@xonava/core/domain"
import { bundle, memoryPersistence, type Row } from "./includeFixture"

export const TENANT = "t1"
export const SESSION_HEADER = "x-test-session"
type Def = CompiledEntityDefinition<any, any, any, any, any, any, any>

const methods = { list: "GET", detail: "GET", create: "POST", update: "PATCH", delete: "DELETE" } as const
type Action = keyof typeof methods

/** A compiled route binding of the CRUD route `action` of a collection at `path`, public (anonymous, resolver scope) or authenticated. */
export function routeBinding(moduleKey: string, action: Action, path: string, exposure: "public" | "authenticated", allowedTargetKinds: readonly ExecutionScope["kind"][] = ["tenant"]): CompiledRouteBinding {
  const item = action === "detail" || action === "update" || action === "delete"
  return Object.freeze({
    routeKey: `${moduleKey}.${exposure}.${action}`, definitionVersion: 1, transport: "http" as const, method: methods[action], pathTemplate: item ? `${path}/:id` : path, exposure,
    operationKey: `${moduleKey}.${action}`,
    scopeResolution: exposure === "public"
      ? { kind: "resolver" as const, resolverKey: "directory", allowedTargetKinds }
      : { kind: "fixed" as const, scope: { kind: "tenant", tenantId: TENANT } as ExecutionScope },
    anonymousPrincipal: exposure === "public" ? { allowed: true as const, principal: createAnonymousPrincipal() } : { allowed: false as const },
    inputPolicy: {}, outputPolicy: {},
    mutation: action === "list" || action === "detail" ? { allowed: false as const } : { allowed: true as const },
    authorizationPlanKey: "policy",
  })
}

export function bindings(moduleKey: string, path: string, exposure: "public" | "authenticated", actions: readonly Action[] = ["list", "detail"], kinds?: readonly ExecutionScope["kind"][]): CrudRouteBindings {
  return Object.freeze(Object.fromEntries(actions.map((action) => [action, routeBinding(moduleKey, action, path, exposure, kinds)]))) as CrudRouteBindings
}

/** The request normalization of a route set. A session exists only for a request carrying the session header; `sessionReads` counts how often it was asked for. */
export function normalizationFor(routeBindings: CrudRouteBindings, resolvedScope: ExecutionScope = { kind: "tenant", tenantId: TENANT }): FrameworkRequestNormalization & { sessionReads: number } {
  const session = trustedSession({ kind: "tenant", tenantId: TENANT })
  const directory: CompiledScopeResolverBinding = {
    key: "directory", definitionVersion: 1, allowedTargetKinds: [resolvedScope.kind],
    resolver: { key: "directory", resolve: async () => createVerifiedScopeResolution("directory", resolvedScope) },
  }
  const state = {
    sessionReads: 0,
    routeBindings,
    resolverBindings: new Map([["directory", directory]]),
    resolveTrustedSession: async ({ request }: { request: Request }) => { state.sessionReads += 1; return request.headers.get(SESSION_HEADER) === "ok" ? session : undefined },
    resolveAdmissionEvidence: async () => Object.freeze({
      grantId: "grant", purpose: "public-read-test", reason: "test fixture", issuedAt: "2026-09-10T00:00:00.000Z",
      policy: Object.freeze({ policyKey: "policy", policyVersion: 1, policyDigest: "digest", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "continuous" as const }),
    }),
  }
  return state as never
}

export const articleCatalog = defineAbacModule({
  moduleKey: "pub.article", actions: ["read"], capabilities: [],
  fields: { status: { key: "status", type: "string", operators: ["equals"] } },
})
export const authorCatalog = defineAbacModule({ moduleKey: "pub.author", actions: ["read"], capabilities: [], fields: { listed: { key: "listed", type: "boolean", operators: ["isTrue"] } } })

export function readPolicy(moduleKey: string, field: string, value: unknown, over: Partial<AbacPolicy> = {}): AbacPolicy {
  return {
    source: { policyId: `${moduleKey}-public`, scopeType: "tenant_default" },
    moduleKey, effect: "allow", priority: 10,
    payload: {
      actions: ["read"], capabilities: [],
      conditions: { version: 2, systemScope: { logic: "AND", conditions: [typeof value === "boolean" ? { field, operator: value ? "isTrue" : "isFalse" } : { field, operator: "equals", value }] }, userFilters: { logic: "AND", conditions: [] } },
    },
    ...over,
  }
}

const idParams = z.object({ id: z.string() })
const limit = { max: 3, timeWindow: "1 minute", consistency: "best-effort" } as const
export const publicLimits = { maxPageSize: 5, maxOffset: 50, maxPredicateNodes: 10, maxSortFields: 2 } as const

const cursorKey = new TextEncoder().encode("public-cursor-test-key")
/** A signing port over a fixed test key. */
export const cursorIntegrity: CursorIntegrityPort = {
  sign: async (payload) => hmacSha256(cursorKey, payload),
  verify: async (payload, signature) => { const expected = hmacSha256(cursorKey, payload); return expected.length === signature.length && expected.every((byte, index) => byte === signature[index]) },
}

export interface FixtureOptions {
  /** Page both entities by cursor (the id is the unique field), with these optional settings. */
  readonly cursors?: Omit<EntityCursorPaginationConfig, "strategy" | "uniqueFields">
  readonly articleOverrides?: Record<string, unknown>
  readonly articlePublic?: Partial<EntityPublicReadConfig> | false
  readonly authorPublic?: EntityPublicReadConfig | false
  readonly cache?: boolean | Pick<EntityCacheConfig, "list" | "detail" | "maxEntryBytes">
  readonly articleIncludes?: { list?: string[]; detail?: string[] }
  readonly authorRateLimit?: boolean
}

export function entities(options: FixtureOptions = {}) {
  const author: Def = defineEntity({
    moduleKey: "pub.author", routes: { create: false, update: false, delete: false }, cache: false, audit: false, validation: { idParams },
    entity: { name: "pub_author", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, email: { type: "string", format: "email" }, listed: { type: "boolean" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    filterableColumns: ["id", "name", "email", "listed"], sortableColumns: ["id", "name", "email"], searchableColumns: ["name", "email"], listDefaults: { sortColumn: "id" },
    rateLimit: options.authorRateLimit === false ? {} : { list: limit, detail: limit },
    ...(options.cursors ? { pagination: { strategy: "cursor", uniqueFields: ["id"], ...options.cursors } } : {}),
    ...(options.authorPublic === false ? {} : {
      publicRead: options.authorPublic ?? {
        catalog: authorCatalog,
        list: { policies: [readPolicy("pub.author", "listed", true)], fields: ["id", "name"], limits: publicLimits },
        detail: { policies: [readPolicy("pub.author", "listed", true)], fields: ["id", "name"] },
      },
    }),
  } as never)
  const article: Def = defineEntity({
    moduleKey: "pub.article", routes: { create: false, update: false, delete: false },
    cache: options.cache ? { tag: "pub-article", keyPrefix: "pub-article", ...(options.cache === true ? {} : options.cache) } : false, audit: false, validation: { idParams },
    entity: {
      name: "pub_article", tenantField: "tenantId", versionField: "version",
      fields: { id: { type: "string" }, tenantId: { type: "string" }, authorId: { type: "string" }, title: { type: "string" }, body: { type: "string" }, status: { type: "string" }, draftNotes: { type: "string" }, internalScore: { type: "number" }, version: { type: "number" }, deletedAt: { type: "datetime", nullable: true } },
    },
    lifecycle: { kind: "soft-delete", deletedAtField: "deletedAt" },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    // The hidden fields are deliberately filterable, searchable and sortable: only the projection keeps them out of a public query.
    filterableColumns: ["id", "title", "status", "draftNotes", "internalScore", "authorId"], sortableColumns: ["id", "title", "draftNotes", "internalScore"], searchableColumns: ["title", "draftNotes"], listDefaults: { sortColumn: "id" },
    rateLimit: { list: limit, detail: limit },
    ...(options.cursors ? { pagination: { strategy: "cursor", uniqueFields: ["id"], ...options.cursors } } : {}),
    relations: { author: { kind: "many-to-one", target: () => author, localKey: "authorId", targetKey: "id" } },
    includes: options.articleIncludes ?? { list: ["author"], detail: ["author"] },
    ...(options.articlePublic === false ? {} : {
      publicRead: {
        catalog: articleCatalog,
        list: { policies: [readPolicy("pub.article", "status", "published")], fields: ["id", "title", "body", "authorId"], limits: publicLimits },
        detail: { policies: [readPolicy("pub.article", "status", "published")], fields: ["id", "title", "body", "authorId"] },
        ...options.articlePublic,
      },
    }),
    ...options.articleOverrides,
  } as never)
  return { article, author }
}

export const seed = (): Record<string, Row[]> => ({
  pub_author: [
    { id: "a1", tenantId: TENANT, name: "Ann", email: "ann@example.test", listed: true },
    { id: "a2", tenantId: TENANT, name: "Hidden Hal", email: "hal@example.test", listed: false },
    { id: "ax", tenantId: "t2", name: "Foreign", email: "foreign@example.test", listed: true },
  ],
  pub_article: [
    { id: "r1", tenantId: TENANT, authorId: "a1", title: "First", body: "body-1", status: "published", draftNotes: "note-1", internalScore: 11, version: 1, deletedAt: null },
    { id: "r2", tenantId: TENANT, authorId: "a1", title: "Second", body: "body-2", status: "published", draftNotes: "note-2", internalScore: 22, version: 1, deletedAt: null },
    { id: "r3", tenantId: TENANT, authorId: "a2", title: "Draft", body: "body-3", status: "draft", draftNotes: "note-3", internalScore: 33, version: 1, deletedAt: null },
    { id: "r4", tenantId: TENANT, authorId: "a2", title: "Gone", body: "body-4", status: "published", draftNotes: "note-4", internalScore: 44, version: 1, deletedAt: new Date("2026-01-01T00:00:00.000Z") },
    { id: "rx", tenantId: "t2", authorId: "ax", title: "Foreign article", body: "body-x", status: "published", draftNotes: "note-x", internalScore: 99, version: 1, deletedAt: null },
  ],
})

let nextClient = 0
/** A client address no earlier request used, so the rate limit never couples requests (within 16 million). */
function clientIp(): string {
  nextClient += 1
  return `10.${(nextClient >> 16) & 255}.${(nextClient >> 8) & 255}.${nextClient & 255}`
}

export interface AppOptions extends FixtureOptions {
  readonly graph?: ReturnType<typeof entities>
  readonly resolveClientIp?: ((request: Request) => string | undefined) | null
  readonly tables?: Record<string, Row[]>
  readonly resolvedScope?: ExecutionScope
  /** Mount the same entities on authenticated routes too (a twin), to compare what each kind of caller sees. */
  readonly twin?: boolean
  /** The cursor integrity of the runtime; `null` passes none. */
  readonly integrity?: CursorIntegrityPort | null
  readonly kinds?: readonly ExecutionScope["kind"][]
  /** The twin authenticated routes read under the anonymous-equivalent policy (published rows only) instead of allow-all. */
  readonly twinPolicy?: "published"
}

/** Public and (optionally) authenticated mounts of the article and author entities over one in-memory store and one cache. */
export function app(options: AppOptions = {}) {
  const graph = options.graph ?? entities(options)
  const store = memoryPersistence(options.tables ?? seed())
  const cacheAdapter = new InMemoryCacheAdapter()
  ;(cacheAdapter as { capabilities: unknown }).capabilities = { tagGenerationConsistency: "linearizable", coherenceScope: "shared" }
  const mount = (definition: Def, moduleKey: string, path: string, exposure: "public" | "authenticated") => {
    const routeBindings = bindings(moduleKey, path, exposure, ["list", "detail"], options.kinds)
    const requestNormalization = normalizationFor(routeBindings, options.resolvedScope)
    const runtime: CrudRuntime = {
      adapterDeps: {
        assertValidCsrf: () => undefined,
        resolveModuleAuthorizationFacts: allowAllModuleFacts,
        resolveAbacBundle: ({ moduleKey: asked }: { moduleKey: string }) => exposure === "authenticated" && options.twinPolicy === "published" && asked === "pub.article" ? bundle(asked, { rows: Predicate.eq("status", "published") }) : allowAllAbacBundle(asked),
        ...(options.resolveClientIp === null ? {} : { resolveClientIp: options.resolveClientIp ?? ((request: Request) => request.headers.get("x-client-ip") ?? undefined) }),
      } as never,
      requestNormalization,
      scope: { scope: "tenant" },
      createPersistence: () => store.persistence,
      getCacheAdapter: () => Promise.resolve(cacheAdapter),
      resources: [graph.article, graph.author],
      runtimeCapabilities: { deferredExecution: false, cache: true },
      ...(options.integrity === null ? {} : { cursorIntegrity: options.integrity ?? cursorIntegrity }),
    }
    return { handlers: CRUD(definition, runtime), normalization: requestNormalization }
  }
  const publicArticles = mount(graph.article, "pub.article", "/articles", "public")
  const publicAuthors = mount(graph.author, "pub.author", "/authors", "public")
  const privateArticles = options.twin ? mount(graph.article, "pub.article", "/articles", "authenticated") : undefined
  return {
    graph, store, cacheAdapter, publicArticles, publicAuthors, privateArticles,
    // Every request comes from a client of its own unless the test names one, so the rate limit does not couple unrelated requests.
    request: (path: string, init: RequestInit = {}) => new Request(`https://example.test${path}`, { ...init, headers: { "x-client-ip": clientIp(), ...(init.headers as Record<string, string> | undefined) } }),
  }
}

export async function body(response: Response): Promise<any> { return response.json() }

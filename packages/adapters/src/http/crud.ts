import { ConfigurationError } from "@xonava/core/domain"
import { assertUniqueEntityCachePrefixes, isCompiledEntityDefinition, type CompiledEntityDefinition, type EntityCursorPaginationConfig } from "@xonava/core/entity"
import type { CursorIntegrityPort } from "@xonava/core/query"
import type { AuditSink, OutboxSink } from "@xonava/core/events"
import type { CacheAdapter } from "@xonava/core/cache"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { withSchemaGuard, type RuntimeCapabilities, type SchemaGuard } from "@xonava/core/bootstrap"
import type { RequestContext } from "@xonava/core/domain"
import type { FrameworkAdapterDeps, FrameworkRequestNormalization } from "../server"
import { createCrudHandlersInternal, type CrudOptions } from "./createCrudHandlers"
import type { ListPaginationConfig, ResolveReadPersistence } from "./crudHandlers/types"
import { assertOffsetPaginationSettings } from "@xonava/core/entity"
import type { ListTotalsSettings } from "./crudHandlers/listTotals"
export type { ResolveReadPersistence, ResolvedReadPersistence } from "./crudHandlers/types"
import { buildCrudIncludeConfig } from "./crudHandlers/includes"
import { isPublicRouteBinding } from "./crudHandlers/publicRead"
import { withDurableAbacGuard } from "./durableAbac"
import { withRequestScopedAbacBundle } from "./requestScopedAbac"
import type { CrudScopeConfig } from "./createFrameworkWriteHandler"

type SelectableRow = Record<string, unknown>

export interface CrudRuntime {
  adapterDeps: FrameworkAdapterDeps
  requestNormalization: FrameworkRequestNormalization
  scope: CrudScopeConfig
  createPersistence: (context: RequestContext) => PersistenceProvider
  getCacheAdapter: () => Promise<CacheAdapter>
  /**
   * Routes a list or detail read that declares a consistency class to the source that proves it. Implement it with
   * `TrustedPersistenceRouter.resolveRead` and return its `provider` and `selection`; `fallbackToPrimary` in the declaration
   * is the route's decision (`readConsistency` of the entity), never the caller's. Without it every read goes through
   * `createPersistence`, whose repositories prove the class against their own source (and cannot fall back).
   */
  resolveReadPersistence?: ResolveReadPersistence
  auditSinkFactory?: (context: RequestContext, persistence?: PersistenceProvider) => AuditSink
  outboxSinkFactory?: (context: RequestContext, persistence?: PersistenceProvider) => OutboxSink
  runtimeCapabilities?: RuntimeCapabilities
  /**
   * The providers of entities that declare `searchStrategy: { kind: "fullText", portKey }`, by port key. CRUD() refuses to
   * build the list of such an entity without the port it names, so a missing provider fails at startup and never as a scan.
   */
  searchPorts?: Readonly<Record<string, import("@xonava/core/query").SearchPort>>
  /**
   * The key that signs and verifies list cursors. Required by an entity that declares `pagination: { strategy: "cursor" }`,
   * for its public and its authenticated list routes alike (a cursor is bound to the route's exposure, so neither accepts the
   * other's). Rotate it with `createRotatingCursorIntegrity`.
   */
  cursorIntegrity?: CursorIntegrityPort
  /**
   * Overrides, for this deployment's list route, the `total`, `totalCap` and `maxOffset` the entity declares in its offset
   * `pagination` (each setting that is left out keeps the entity's). A request may still lower its own total with
   * `?total=none`. Refused for an entity that paginates by cursor.
   */
  pagination?: ListTotalsSettings
  /**
   * Fields reserved for business actions. A generic update that patches any
   * of them is refused with ForbiddenError; change them through a business
   * action write handler instead.
   */
  update?: { protectedFields?: readonly string[] }
  /**
   * Other compiled entity definitions served by the same application. CRUD()
   * checks them together with this definition for duplicate explicit cache
   * key prefixes and refuses construction on a clash. Pass the same list to
   * every CRUD() call of the set: a definition that is identical to the one
   * being built, or repeated in the list, is one resource and never a
   * duplicate of itself. Entities registered in a Drizzle registry are checked
   * at registration; include them here to check them against CRUD() resources.
   */
  resources?: readonly CompiledEntityDefinition<any, any, any, any, any, any, any>[]
  /**
   * A schema guard (for example `createPgSchemaGuard(pool, { datasourceKey })`). Every handler awaits it before it does anything
   * else, so a database that has not been migrated refuses the first request instead of failing inside a query, and a request
   * after a failed check fails closed until the schema is fixed. A passed check is remembered: no query is added afterwards.
   * Without it CRUD() never checks the schema (it has no READY state). Share one guard between the handlers of a datasource.
   */
  schemaGuard?: SchemaGuard
}

export function CRUD<
  TRow extends SelectableRow,
  TCreateBody = TRow,
  TUpdateBody = Partial<TRow>,
  TListRow extends SelectableRow = TRow,
  TDetailRow extends SelectableRow = TRow,
  TIdParams = unknown,
  TListQuery = unknown,
>(
  definition: CompiledEntityDefinition<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery>,
  runtime: CrudRuntime,
) {
  if (!isCompiledEntityDefinition(definition)) {
    throw new ConfigurationError("CRUD() requires an entity definition created by defineEntity().")
  }
  const compiled = definition
  if (!compiled.policy || typeof compiled.policy !== "object" ||
      (compiled.policy.skipCapabilityCheck !== true && typeof compiled.policy.customCapabilityKey !== "string") ||
      (compiled.policy.skipCapabilityCheck === true && compiled.policy.customCapabilityKey !== undefined)) {
    throw new ConfigurationError(`Entity "${compiled.entity.name}" has an invalid capability configuration. Fix: declare policy as an object with the capability settings.`)
  }
  if (compiled.audit !== false && !runtime.auditSinkFactory) {
    throw new ConfigurationError(
      `Entity "${compiled.entity.name}" has audit enabled but no auditSinkFactory was provided to CRUD(), so entries could not be written. Fix: pass an auditSinkFactory, or set audit to false.`,
    )
  }
  if (compiled.audit !== false && compiled.audit.auditGuarantee === "durable" && !runtime.outboxSinkFactory) {
    throw new ConfigurationError(
      `Entity "${compiled.entity.name}" configures a durable audit guarantee without an outboxSinkFactory in CRUD(), so the audit message could not be staged. Fix: pass an outboxSinkFactory, or choose another audit guarantee.`,
    )
  }

  if (compiled.pagination?.strategy === "cursor" && runtime.cursorIntegrity === undefined) {
    throw new ConfigurationError(
      `Entity "${compiled.entity.name}" declares cursor pagination but no cursorIntegrity was provided to CRUD(), so cursors could not be signed. Fix: pass cursorIntegrity (a CursorIntegrityPort holding a secret key), or declare offset pagination.`,
    )
  }

  if (runtime.pagination !== undefined) {
    if (compiled.pagination?.strategy === "cursor") {
      throw new ConfigurationError(`Entity "${compiled.entity.name}" paginates by cursor, so CRUD() pagination settings (total, totalCap, maxOffset) do not apply. Fix: remove pagination from the CRUD() runtime, or declare offset pagination.`)
    }
    if (typeof runtime.pagination !== "object" || runtime.pagination === null || Array.isArray(runtime.pagination)) throw new ConfigurationError(`CRUD() pagination for "${compiled.entity.name}" must be an object. Fix: pass { total?, totalCap?, maxOffset? }.`)
    for (const key of Object.keys(runtime.pagination)) {
      if (!["total", "totalCap", "maxOffset"].includes(key)) throw new ConfigurationError(`CRUD() pagination for "${compiled.entity.name}" has unknown key "${key}". Allowed: total, totalCap, maxOffset. Fix: remove "${key}".`)
    }
    assertOffsetPaginationSettings(`CRUD() pagination for "${compiled.entity.name}"`, runtime.pagination as Record<string, unknown>)
  }

  const protectedFields = runtime.update?.protectedFields
  if (protectedFields !== undefined) {
    const unknown = protectedFields.filter((field) => !Object.hasOwn(compiled.entity.fields, field))
    if (unknown.length > 0) {
      throw new ConfigurationError(
        `Entity "${compiled.entity.name}" reserves unknown protectedFields: ${unknown.join(", ")}. Fix: list only declared fields.`,
      )
    }
  }

  const resources = runtime.resources ?? []
  for (const resource of resources) {
    if (!isCompiledEntityDefinition(resource)) {
      throw new ConfigurationError("CRUD() resources must be entity definitions created by defineEntity().")
    }
  }
  // Same check the Drizzle registries run at registration; one set, one function.
  assertUniqueEntityCachePrefixes(new Set<CompiledEntityDefinition<any, any, any, any, any, any, any>>([compiled, ...resources]))

  // A route bound public may include only entities that declare a public read (checked here, at startup, not on a request).
  const publicRoutes = (["list", "detail"] as const).filter((route) => compiled.routes[route] !== false && isPublicRouteBinding(runtime.requestNormalization, route))
  const includes = buildCrudIncludeConfig(compiled, runtime, (target) => crudOptionsFor(target, runtime, undefined), publicRoutes)
  const handlers = createCrudHandlersInternal({
    ...crudOptionsFor(compiled, runtime, protectedFields),
    ...(includes ? { includes } : {}),
  })
  return withSchemaGuard(handlers, runtime.schemaGuard)
}

/**
 * The handler options of a compiled definition under a runtime. CRUD() builds them for the entity it serves, and again
 * for every entity an include allowlist reads, so an included entity is configured (module key, capability policy,
 * entity scope, field classification, audit) by the same mapping as a direct read of it.
 */
function crudOptionsFor(
  compiled: CompiledEntityDefinition<any, any, any, any, any, any, any>,
  runtime: CrudRuntime,
  protectedFields: readonly string[] | undefined,
): CrudOptions<any, any, any, any, any> {
  return {
    adapterDeps: withDurableAbacGuard(compiled.entity, withRequestScopedAbacBundle(runtime.adapterDeps)),
    requestNormalization: runtime.requestNormalization,
    scope: runtime.scope,
     moduleKey: compiled.moduleKey,
     entity: compiled.entity,
     entityScope: compiled.entityScope,
     policy: compiled.policy,
     cache: compiled.cache === false ? { enabled: false, tag: compiled.entity.name, keyPrefix: compiled.entity.name } : { enabled: true, ...compiled.cache },
    getCacheAdapter: runtime.getCacheAdapter,
    ...(runtime.adapterDeps.getRateLimitStore
      ? { getRateLimitStore: runtime.adapterDeps.getRateLimitStore }
      : {}),
     createPersistence: runtime.createPersistence,
      ...(runtime.auditSinkFactory ? { auditSinkFactory: runtime.auditSinkFactory } : {}),
      ...(runtime.outboxSinkFactory ? { outboxSinkFactory: runtime.outboxSinkFactory } : {}),
      runtimeCapabilities: runtime.runtimeCapabilities ?? { deferredExecution: false, cache: false },
     validation: compiled.validation,
     rateLimit: compiled.rateLimit,
     crud: compiled.crud,
     routes: compiled.routes,
     // Only the compiled map is used: it merges explicit audit entries with
     // classification-derived redaction, and the stricter treatment wins.
     audit: compiled.audit === false ? { enabled: false, resource: compiled.entity.name } : { enabled: true, ...compiled.audit, fieldClassification: compiled.compiledAudit.fieldClassification },
     // Query allowlists come from the compiled query plan, which strips
     // fields whose classification forbids search/filter/sort probing.
     searchableColumns: [...compiled.compiledQuery.searchableFields],
     ...(compiled.queryLimits ? { queryLimits: compiled.queryLimits } : {}),
     ...(compiled.searchStrategy ? { searchStrategy: compiled.searchStrategy } : {}),
     ...(compiled.searchStrategy?.kind === "fullText" && compiled.searchStrategy.portKey !== undefined && runtime.searchPorts?.[compiled.searchStrategy.portKey] ? { searchPort: runtime.searchPorts[compiled.searchStrategy.portKey]! } : {}),
     filterableColumns: [...compiled.compiledQuery.filterableFields],
     sortableColumns: [...compiled.compiledQuery.sortableFields],
      ...(compiled.filterFieldMeta ? { filterFieldMeta: compiled.filterFieldMeta } : {}),
      ...(compiled.listDefaults ? { listDefaults: compiled.listDefaults } : {}),
      ...(compiled.list ? { list: compiled.list } : {}),
      ...(compiled.readConsistency ? { readConsistency: compiled.readConsistency } : {}),
      ...(runtime.resolveReadPersistence ? { resolveReadPersistence: runtime.resolveReadPersistence } : {}),
      ...(compiled.optimisticConcurrency ? { optimisticConcurrency: compiled.optimisticConcurrency } : {}),
      ...(compiled.publicRead ? { publicRead: compiled.publicRead } : {}),
      ...(compiled.pagination?.strategy === "cursor"
        ? (runtime.cursorIntegrity !== undefined ? { pagination: cursorPaginationOf(compiled.pagination, runtime.cursorIntegrity) } : {})
        : { pagination: offsetPaginationOf(compiled.pagination, runtime.pagination) }),
      ...(protectedFields !== undefined ? { update: { protectedFields: [...protectedFields] } } : {}),
  }
}

/** The handler pagination of an offset list: the entity's settings, each overridden by the runtime's when it names one. */
function offsetPaginationOf(declared: { readonly total?: ListTotalsSettings["total"]; readonly totalCap?: number; readonly maxOffset?: number } | undefined, override: ListTotalsSettings | undefined): ListPaginationConfig {
  const pick = <K extends keyof ListTotalsSettings>(key: K) => override?.[key] ?? declared?.[key]
  const total = pick("total"), totalCap = pick("totalCap"), maxOffset = pick("maxOffset")
  return {
    strategy: "offset",
    ...(total !== undefined ? { total } : {}),
    ...(totalCap !== undefined ? { totalCap } : {}),
    ...(maxOffset !== undefined ? { maxOffset } : {}),
  }
}

/** The handler pagination of a declared cursor strategy and the runtime's integrity port. */
function cursorPaginationOf(declared: EntityCursorPaginationConfig, integrity: CursorIntegrityPort): ListPaginationConfig {
  return {
    strategy: "cursor",
    refuseOffsetParameters: true,
    integrity,
    uniqueFields: declared.uniqueFields,
    ...(declared.nullableFields !== undefined ? { nullableFields: declared.nullableFields } : {}),
    ...(declared.maxCursorBytes !== undefined ? { maxCursorBytes: declared.maxCursorBytes } : {}),
    ...(declared.cursorTtlMs !== undefined ? { cursorTtlMs: declared.cursorTtlMs } : {}),
  }
}

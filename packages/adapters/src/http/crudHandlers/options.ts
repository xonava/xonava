import { ConfigurationError, settingValues } from "@xonava/core/domain"
import { describeSettings, type CompiledEntityDefinition, type EntityCursorPaginationConfig, type EntityPageSizeConfig, type EntityRouteName, type EntitySettings } from "@xonava/core/entity"
import type { CursorIntegrityPort } from "@xonava/core/query"
import { withDurableAbacGuard } from "../durableAbac"
import { withRequestScopedAbacBundle } from "../requestScopedAbac"
import type { CrudRuntime } from "../crud"
import { assertIdempotencyPort, assertRateLimitStore } from "../routePorts"
import { compileRouteGates } from "../routeGates"
import { isPublicRouteBinding } from "./publicRead"
import { entityRateLimit } from "./shared"
import type { CrudOptions } from "./types"
import type { ListPaginationConfig } from "./types"

/**
 * The handler options of a compiled definition under a runtime. CRUD() builds them for the entity it serves, and again
 * for every entity an include allowlist reads, so an included entity is configured (module key, capability policy,
 * entity scope, field classification, audit) by the same mapping as a direct read of it.
 */
export function crudOptionsFor(
  compiled: CompiledEntityDefinition<any, any, any, any, any, any, any>,
  runtime: CrudRuntime,
  protectedFields: readonly string[] | undefined,
): CrudOptions<any, any, any, any, any> {
  // An included entity may page by cursor, or offset, whatever the root does, so the root's own pagination option is not for it.
  const settings = describeSettings(compiled, compiled.pagination?.strategy === "cursor" ? { defaults: runtime.defaults } : runtime)
  const queryLimits = settingValues(settings.queryLimits, "given")
  return {
    adapterDeps: withDurableAbacGuard(compiled.entity, withRequestScopedAbacBundle(runtime.adapterDeps)),
    requestNormalization: runtime.requestNormalization,
    scope: runtime.scope,
     moduleKey: compiled.moduleKey,
     entity: compiled.entity,
     entityScope: compiled.entityScope,
     policy: compiled.policy,
     cache: compiled.cache === false ? { enabled: false, tag: compiled.entity.name, keyPrefix: compiled.entity.name } : { enabled: true, ...compiled.cache, ...cacheOf(settings) },
    getCacheAdapter: runtime.getCacheAdapter,
     createPersistence: runtime.createPersistence,
     ...(runtime.live ? { live: runtime.live } : {}),
      ...(runtime.auditSinkFactory ? { auditSinkFactory: runtime.auditSinkFactory } : {}),
      ...(runtime.outboxSinkFactory ? { outboxSinkFactory: runtime.outboxSinkFactory } : {}),
      runtimeCapabilities: runtime.runtimeCapabilities ?? { deferredExecution: false, cache: false },
     validation: compiled.validation,
     rateLimit: Object.fromEntries(Object.entries(settings.rateLimit).flatMap(([route, limit]) => limit.value === undefined ? [] : [[route, limit.value]])),
     crud: compiled.crud,
     routes: compiled.routes,
     // Only the compiled map is used: it merges explicit audit entries with
     // classification-derived redaction, and the stricter treatment wins.
     audit: compiled.audit === false ? { enabled: false, resource: compiled.entity.name } : { enabled: true, ...compiled.audit, fieldClassification: compiled.compiledAudit.fieldClassification },
     // Query allowlists come from the compiled query plan, which strips
     // fields whose classification forbids search/filter/sort probing.
     searchableColumns: [...compiled.compiledQuery.searchableFields],
     ...(Object.keys(queryLimits).length > 0 ? { queryLimits } : {}),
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
        ? (runtime.cursorIntegrity !== undefined ? { pagination: { ...cursorPaginationOf(compiled.pagination, runtime.cursorIntegrity), ...settingValues<EntityPageSizeConfig>(settings.pagination) } } : {})
        : { pagination: { strategy: "offset", ...settingValues(settings.pagination) } }),
      ...(protectedFields !== undefined ? { update: { protectedFields: [...protectedFields] } } : {}),
  }
}

/** The cache settings of both read routes, resolved. */
function cacheOf({ cache }: EntitySettings): Pick<CrudOptions<any, any, any, any, any>["cache"], "list" | "detail" | "maxEntryBytes"> {
  if (cache === false) return {}
  const { list, detail } = cache
  const maxEntryBytes = (list || detail || undefined)?.maxEntryBytes.value
  const route = (settings: typeof list) => settings && { ...(settings.ttlMs.value === undefined ? {} : { ttlMs: settings.ttlMs.value }) }
  return { list: route(list), detail: route(detail), ...(maxEntryBytes === undefined ? {} : { maxEntryBytes }) }
}

/** The flag and quota of each enabled route. A setting whose service is missing on the runtime is refused here, at startup. */
export function entityGates(compiled: CompiledEntityDefinition<any, any, any, any, any, any, any>, runtime: CrudRuntime, settings: EntitySettings): NonNullable<CrudOptions<any>["gates"]> {
  return Object.fromEntries((Object.keys(settings.rateLimit) as EntityRouteName[]).map((route) => {
    const where = `Entity "${compiled.entity.name}" route ${route}`
    assertRateLimitStore(where, entityRateLimit(settings.rateLimit[route]!.value), runtime)
    if (route !== "list" && route !== "detail") assertIdempotencyPort(where, runtime)
    const quota = settings.quota[route]!.value
    if (quota?.per === "principal" && isPublicRouteBinding(runtime.requestNormalization, route)) {
      throw new ConfigurationError(`${where} is public and counts its quota for each principal, but every anonymous caller is the same principal. Fix: use per: "scope", and a rate limit for each address.`)
    }
    return [route, compileRouteGates(where, { flag: settings.flag[route]!.value, quota }, runtime, runtime.adapterDeps.telemetry)]
  }))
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

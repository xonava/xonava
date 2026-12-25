import { ConfigurationError } from "@xonava/core/domain"
import { entityGateFor, type CompiledEntityDefinition, type EntityCursorPaginationConfig } from "@xonava/core/entity"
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
import type { ListTotalsSettings } from "./listTotals"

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
     createPersistence: runtime.createPersistence,
     ...(runtime.live ? { live: runtime.live } : {}),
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

/** The flag and quota of each enabled route. A setting whose service is missing on the runtime is refused here, at startup. */
export function entityGates(compiled: CompiledEntityDefinition<any, any, any, any, any, any, any>, runtime: CrudRuntime): NonNullable<CrudOptions<any>["gates"]> {
  const routes = ["list", "detail", "create", "update", "delete"] as const
  return Object.fromEntries(routes.filter((route) => compiled.routes[route] !== false).map((route) => {
    const where = `Entity "${compiled.entity.name}" route ${route}`
    assertRateLimitStore(where, entityRateLimit(compiled.rateLimit[route]), runtime)
    if (route !== "list" && route !== "detail") assertIdempotencyPort(where, runtime)
    const quota = entityGateFor(compiled.quota, route)
    if (quota?.per === "principal" && isPublicRouteBinding(runtime.requestNormalization, route)) {
      throw new ConfigurationError(`${where} is public and counts its quota for each principal, but every anonymous caller is the same principal. Fix: use per: "scope", and a rate limit for each address.`)
    }
    return [route, compileRouteGates(where, { flag: entityGateFor(compiled.flag, route), quota }, runtime, runtime.adapterDeps.telemetry)]
  }))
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

import { ConfigurationError } from "../domain/errors"
import { assertSettings, resolveSettings, settingValues, type ResolvedSetting, type ResolvedSettings } from "../domain/settings"
import { CACHE_SETTING_RULES, type CacheSettings } from "./cacheSettingRules"
import type { CompiledEntityDefinition } from "./compileEntity"
import type { CrudRouteKey, EntityQueryLimits, EntityRateLimitConfig, EntityRateLimitSetting } from "./defineEntity"
import { OFFSET_PAGINATION_RULES, PAGE_SIZE_RULES, type EntityPageSizeConfig, type ListPaginationSettings } from "./pagination"
import { QUERY_LIMIT_RULES } from "./queryLimitRules"
import { INCLUDE_LIMIT_RULES, type IncludeBudget } from "./relations"
import { entityGateFor, type RouteFlagSetting, type RouteQuotaSetting } from "./routeGates"
import { assertRateLimitKeys, assertRateLimitSetting } from "./validateEntity"

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the settings do not depend on the entity's types
type AnyCompiled = CompiledEntityDefinition<any, any, any, any, any, any, any>

/**
 * The settings an application wants once, for all its entities: the `defaults` of the runtime. An entity overrides each key on its
 * own. They never turn anything on that an entity left off, except the rate limit: a route without its own takes the one given here.
 */
export interface EntitySettingDefaults {
  /** For entities that declare a cache, and for custom reads that do. */
  readonly cache?: CacheSettings
  /** One limit per route, for entities whose route declares none. Each entity keeps its own counter. */
  readonly rateLimit?: EntityRateLimitConfig
  /** `total`, `totalCap` and `maxOffset` apply to offset lists; the page sizes apply to every list. */
  readonly pagination?: ListPaginationSettings
  readonly queryLimits?: EntityQueryLimits
  readonly includeLimits?: Partial<IncludeBudget>
}

/** What one entity runs with, and which place each setting came from. */
export interface EntitySettings {
  readonly entity: string
  /** `false`: the entity, or that route, is not cached. */
  readonly cache: false | { readonly list: false | ResolvedSettings<CacheSettings>; readonly detail: false | ResolvedSettings<CacheSettings> }
  /** Enabled routes only. An `undefined` value means the route has no limit. */
  readonly rateLimit: Readonly<Partial<Record<CrudRouteKey, ResolvedSetting<EntityRateLimitSetting>>>>
  /** Enabled routes only. Only the entity can give a flag or a quota; an `undefined` value means the route has none. */
  readonly flag: Readonly<Partial<Record<CrudRouteKey, ResolvedSetting<RouteFlagSetting>>>>
  readonly quota: Readonly<Partial<Record<CrudRouteKey, ResolvedSetting<RouteQuotaSetting>>>>
  /** A cursor list has page sizes only. */
  readonly pagination: ResolvedSettings<EntityPageSizeConfig> | ResolvedSettings<ListPaginationSettings>
  readonly queryLimits: ResolvedSettings<EntityQueryLimits>
  readonly includeLimits: ResolvedSettings<IncludeBudget>
}

const DEFAULTS_KEYS: readonly string[] = ["cache", "rateLimit", "pagination", "queryLimits", "includeLimits"]
const ROUTES: readonly CrudRouteKey[] = ["list", "detail", "create", "update", "delete"]

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** Checks the runtime's `defaults`. Every wrapper that takes a runtime calls it once, when it is built. */
export function assertEntitySettingDefaults(defaults: unknown): asserts defaults is EntitySettingDefaults | undefined {
  if (defaults === undefined) return
  if (!isObject(defaults)) throw new ConfigurationError(`Runtime defaults must be an object. Fix: use ${DEFAULTS_KEYS.join(", ")}, or leave defaults out.`)
  const unknown = Object.keys(defaults).find((key) => !DEFAULTS_KEYS.includes(key))
  if (unknown !== undefined) throw new ConfigurationError(`Runtime defaults has the unknown setting "${unknown}", which would have no effect. Fix: remove it, or use one of ${DEFAULTS_KEYS.join(", ")}.`)
  assertSettings("Runtime defaults.cache", CACHE_SETTING_RULES, defaults.cache)
  assertSettings("Runtime defaults.pagination", OFFSET_PAGINATION_RULES, defaults.pagination)
  assertSettings("Runtime defaults.queryLimits", QUERY_LIMIT_RULES, defaults.queryLimits)
  assertSettings("Runtime defaults.includeLimits", INCLUDE_LIMIT_RULES, defaults.includeLimits)
  if (defaults.rateLimit === undefined) return
  if (!isObject(defaults.rateLimit)) throw new ConfigurationError(`Runtime defaults.rateLimit must be an object with one limit per route. Fix: use ${ROUTES.join(", ")}.`)
  for (const [route, config] of Object.entries(defaults.rateLimit)) {
    if (!(ROUTES as readonly string[]).includes(route)) throw new ConfigurationError(`Runtime defaults.rateLimit has the unknown route "${route}". Fix: use ${ROUTES.join(", ")}.`)
    if (config === undefined) continue
    assertRateLimitSetting("Runtime defaults", route, config as EntityRateLimitSetting)
    assertRateLimitKeys("Runtime defaults", route, config as EntityRateLimitSetting)
  }
}

/** A setting that only the entity can give. */
const declaredOnly = <T>(value: T | undefined): ResolvedSetting<T> => Object.freeze({ value, origin: value === undefined ? "default" : "declaration" })

function pickPageSizes(settings: EntityPageSizeConfig | undefined): EntityPageSizeConfig {
  return { ...(settings?.pageSize === undefined ? {} : { pageSize: settings.pageSize }), ...(settings?.maxPageSize === undefined ? {} : { maxPageSize: settings.maxPageSize }) }
}

function resolvePagination(where: string, compiled: AnyCompiled, runtime: ListPaginationSettings | undefined, call: ListPaginationSettings | undefined): EntitySettings["pagination"] {
  const declared = compiled.pagination
  let resolved: ResolvedSettings<EntityPageSizeConfig>
  if (declared?.strategy === "cursor") {
    if (call !== undefined) throw new ConfigurationError(`${where} paginates by cursor, so CRUD() pagination settings do not apply. Fix: remove pagination from the CRUD() runtime, or declare offset pagination.`)
    resolved = resolveSettings(`${where} pagination`, PAGE_SIZE_RULES, { runtime: pickPageSizes(runtime), declaration: pickPageSizes(declared) })
  } else {
    const { strategy: _strategy, ...declaration } = declared ?? { strategy: "offset" as const }
    resolved = resolveSettings<ListPaginationSettings>(`${where} pagination`, OFFSET_PAGINATION_RULES, { runtime, declaration, call })
  }
  const { pageSize, maxPageSize } = resolved
  if (pageSize.value! <= maxPageSize.value!) return resolved
  // Nobody chose this page size, so it follows the smaller maximum. A chosen one contradicts it.
  if (pageSize.origin === "default") return Object.freeze({ ...resolved, pageSize: Object.freeze({ value: maxPageSize.value, origin: maxPageSize.origin }) })
  throw new ConfigurationError(`${where} pagination.pageSize is ${pageSize.value} (${pageSize.origin}) but maxPageSize is ${maxPageSize.value} (${maxPageSize.origin}), so every request without a size would be refused. Fix: lower pageSize or raise maxPageSize.`)
}

/**
 * Resolves every setting of an entity that the runtime can also give: framework default, then the runtime's `defaults`, then the
 * entity, then the options of one `CRUD()` call. `CRUD()` runs on this result, so what it prints is what runs.
 */
export function describeSettings(compiled: AnyCompiled, runtime: { readonly defaults?: EntitySettingDefaults | undefined; readonly pagination?: ListPaginationSettings | undefined } = {}): EntitySettings {
  const { defaults } = runtime
  assertEntitySettingDefaults(defaults)
  const where = `Entity "${compiled.entity.name}"`
  const { cache } = compiled
  const cacheOf = (route: "list" | "detail") => {
    if (cache === false || cache[route] === false) return false
    return resolveSettings<CacheSettings>(`${where} cache.${route}`, CACHE_SETTING_RULES, {
      runtime: defaults?.cache,
      declaration: { ...((cache[route]?.ttlMs ?? cache.ttlMs) === undefined ? {} : { ttlMs: (cache[route]?.ttlMs ?? cache.ttlMs)! }), ...(cache.maxEntryBytes === undefined ? {} : { maxEntryBytes: cache.maxEntryBytes }) },
    })
  }
  const rateLimit: Partial<Record<CrudRouteKey, ResolvedSetting<EntityRateLimitSetting>>> = {}
  const flag: Partial<Record<CrudRouteKey, ResolvedSetting<RouteFlagSetting>>> = {}
  const quota: Partial<Record<CrudRouteKey, ResolvedSetting<RouteQuotaSetting>>> = {}
  for (const route of ROUTES) {
    if (!compiled.routes[route]) continue
    const own = compiled.rateLimit[route], shared = defaults?.rateLimit?.[route]
    flag[route] = declaredOnly(entityGateFor(compiled.flag, route))
    quota[route] = declaredOnly(entityGateFor(compiled.quota, route))
    rateLimit[route] = Object.freeze(own ? { value: own, origin: "declaration" } : shared ? { value: shared, origin: "runtime" } : { value: undefined, origin: "default" })
  }
  const queryLimits = resolveSettings<EntityQueryLimits>(`${where} queryLimits`, QUERY_LIMIT_RULES, { runtime: defaults?.queryLimits, declaration: compiled.queryLimits })
  const columns = compiled.searchableColumns.length, maxColumns = queryLimits.maxSearchableColumns.value!
  if (compiled.searchStrategy?.kind !== "fullText" && columns > maxColumns) {
    throw new ConfigurationError(`${where} declares ${columns} searchableColumns, more than the ${maxColumns} one search may fan out over, so every search would be refused. Fix: declare at most ${maxColumns} searchableColumns, raise queryLimits.maxSearchableColumns, or use a fullText searchStrategy.`)
  }
  return Object.freeze({
    entity: compiled.entity.name,
    cache: cache === false ? false : Object.freeze({ list: cacheOf("list"), detail: cacheOf("detail") }),
    rateLimit: Object.freeze(rateLimit),
    flag: Object.freeze(flag),
    quota: Object.freeze(quota),
    pagination: resolvePagination(where, compiled, defaults?.pagination, runtime.pagination),
    queryLimits,
    includeLimits: resolveSettings<IncludeBudget>(`${where} includeLimits`, INCLUDE_LIMIT_RULES, { runtime: defaults?.includeLimits, declaration: compiled.includeLimits }),
  })
}

/** The include budget a described entity runs with. */
export function includeBudgetOf(settings: EntitySettings): IncludeBudget {
  return settingValues(settings.includeLimits) as IncludeBudget
}

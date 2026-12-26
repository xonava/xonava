import { assertSettings } from "../domain/settings"
import { CACHE_SETTING_RULES } from "./cacheSettingRules"
import { protectApprovalEntity } from "../operation/approvalEntities"
import { resolveAuditValueLimits, type AuditFieldClassifications, type AuditValueLimits } from "../events/durability/audit"
import { assertEntityMemberships } from "./memberships"
import { assertAuditReasonConfig } from "../events/durability/auditReason"
import type { EntityDescriptor, ReadOnlyPersistenceProvider } from "../persistence/provider"
import type { RateLimitConfig, RateLimitPolicy } from "../rate-limit/rateLimit"
import type { EntityGateSetting, RouteFlagSetting, RouteQuotaSetting } from "./routeGates"
import type { ValidationSchema, ValidationSchemaInput } from "../kernel/validation"
import { toValidationSchemas } from "../domain/schemaValidation"
import { resolveCapabilityKey, type CapabilityCheckConfig } from "./capabilityCheck"
import type { EntityScopeDefinition } from "./entityScope"
import type { FilterFieldMeta } from "../domain/filterFieldMeta"
import type { MutationOperationContext, PostCommitContext, RepresentationContext } from "../operation/operationContext"
import { ConfigurationError } from "../domain/errors"
import { EXECUTION_SCOPE_ID_PREFIX } from "../spec/authority"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"
import { compileEntity, type CompiledEntityDefinition } from "./compileEntity"
import { defaultEntityNamespace } from "./entityNamespace"
import type { EntityLifecyclePolicy } from "./lifecycle"
import type { EntityReadConsistencyConfig } from "./readConsistencyPolicy"
import type { DataClassification, FieldDataClassifications } from "../domain/dataClassification"
import { normalizeGovernance, type EntityGovernance } from "../governance/declaration"
import type { DurableCodecRegistry } from "../serialization/durableCodec"
import { ENTITY_DEFINITION_BRAND, registerEntityDefinition } from "./brands"
import type { EntityIncludeAllowlist, EntityRelations, IncludeBudget, NoIncludes, NoRelations } from "./relations"
import type { EntityPublicReadConfig } from "./publicRead"
import type { EntityPaginationConfig } from "./pagination"
import type { EntityListReadConfig } from "./listRead"

export type CrudRouteKey = "list" | "detail" | "create" | "update" | "delete"

export interface EntityValidationSchemas<
  TIdParams = unknown,
  TCreateBody = unknown,
  TUpdateBody = unknown,
  TListQuery = unknown,
> {
  idParams?: ValidationSchema<TIdParams>
  createBody?: ValidationSchema<TCreateBody>
  updateBody?: ValidationSchema<TUpdateBody>
  listQuery?: ValidationSchema<TListQuery>
}

/**
 * Validation schemas as a definition accepts them: with Zod-style `parse` and `parseAsync`, or any Standard Schema v1.
 * `defineEntity` adapts them to {@link EntityValidationSchemas}. `idParams` and `listQuery` validate synchronously.
 */
export interface EntityValidationSchemaInputs<
  TIdParams = unknown,
  TCreateBody = unknown,
  TUpdateBody = unknown,
  TListQuery = unknown,
> {
  idParams?: ValidationSchemaInput<TIdParams>
  createBody?: ValidationSchemaInput<TCreateBody>
  updateBody?: ValidationSchemaInput<TUpdateBody>
  listQuery?: ValidationSchemaInput<TListQuery>
}

export interface EntityAuditConfig {
  resource: string
  emitOn: Array<"create" | "update" | "delete">
  includeValues: boolean
  readAudit: boolean
  fieldClassification?: AuditFieldClassifications
  /** How much of a before/after value one record keeps (default 10 000 nodes, depth 64); the rest is `"[truncated]"`. */
  valueLimits?: AuditValueLimits
  required?: boolean
  auditGuarantee?: "atomic" | "durable" | "best-effort"
  fallbackAuditGuarantee?: "best-effort"
  /** `"transaction"`: link the sealed record into its chain with the write (needs `auditGuarantee: "atomic"`). Default `"deferred"`. */
  link?: "deferred" | "transaction"
  requiredStateSemantics?: "committed-state"
  /** Why the change was made, read from the operation input (the validated request body is part of it). */
  resolveReason?(args: { input: unknown }): string | null | undefined
  reasonRequired?: boolean
}
export interface EntityQueryLimits {
  /** How deep the groups of a filter may nest. */
  maxPredicateDepth?: number
  /** Conditions and groups in one filter. */
  maxPredicateNodes?: number
  /** Alternatives in one "or" group. */
  maxOrBranches?: number
  /** Values in one "in" list. */
  maxInValues?: number
  /** Fields a list may be sorted by at once. */
  maxSortFields?: number
  /** Fields one query may read. */
  maxProjectionFields?: number
  /** The longest search text, in UTF-8 bytes. */
  maxSearchBytes?: number
  /** Columns one search looks in. More make every search slower. */
  maxSearchableColumns?: number
  /** The shortest search text a list accepts, in characters (default 2). */
  minSearchChars?: number
  /** The longest `filters` parameter, in UTF-8 bytes (default and maximum 65536). */
  maxFilterJsonBytes?: number
  /** The longest `sorting` parameter, in UTF-8 bytes (default and maximum 65536). */
  maxSortJsonBytes?: number
  /** A list whose filter matches more rows than this is refused. */
  maxCount?: number
}
export interface EntitySearchStrategy {
  kind: "contains" | "prefix" | "fullText"
  indexName?: string
  /** Required for fullText so compilation binds a concrete SearchPort capability. */
  portKey?: string
}

export interface EntityCacheConfig {
  tag: string
  keyPrefix: string
  /**
   * Which tags a CRUD write retires. Unset: `"entity"` when a cached read provably depends on the entity's own rows (no include, no read hook, no external search, ABAC conditions over its own columns), else `"entity+scope"`. `"entity"`: the entity's list tag and the written row's own tag, so a write
   * to one row leaves every other row's cached detail alone. `"entity+scope"`: also the tenant-wide `scope` tag, which every
   * cached read of every entity in the tenant depends on. Choose it only when a read's visibility depends on data of other
   * entities that this entity's writes cannot see.
   */
  invalidation?: "entity" | "entity+scope"
  /** How long an answer of either route is served. Default: the runtime's `defaults.cache.ttlMs`, then the cache service's `ttlMs`. */
  ttlMs?: number
  /** The list route's answers: `false` reads fresh data every time and never touches the cache; `ttlMs` sets their expiry. */
  list?: EntityRouteCacheSetting
  /** The detail route's answers, as `list`. */
  detail?: EntityRouteCacheSetting
  /**
   * An answer larger than this many UTF-8 bytes as JSON is returned and not stored. The lookup before it is still paid, so
   * a route whose answers are always larger is better set to `false`.
   */
  maxEntryBytes?: number
}

/** How one read route is cached. `false`: not at all. Without `ttlMs` the entity's `cache.ttlMs` applies. */
export type EntityRouteCacheSetting = false | { ttlMs?: number }

export interface EntityIdempotencyConfig {
  namespace?: string
}
export type EntityAuditSetting = false | EntityAuditConfig
export type EntityCacheSetting = false | EntityCacheConfig
export type EntityIdempotencySetting = false | EntityIdempotencyConfig

export type EntityRateLimitSetting = RateLimitConfig & RateLimitPolicy & { consistency: NonNullable<RateLimitPolicy["consistency"]> }
export type EntityRateLimitConfig = Partial<Record<CrudRouteKey, EntityRateLimitSetting>>

export interface EntityRouteConfig {
  list: boolean
  detail: boolean
  create: boolean
  update: boolean
  delete: boolean
}

/**
 * Optimistic concurrency is MANDATORY for any entity that enables `update` or
 * `delete` routes. Mutating routes run read-then-write authorization; without
 * a concrete numeric `versionField` the authorization snapshot is exposed to
 * TOCTOU. `validateEntity` rejects update/delete routes that declare neither
 * `entity.versionField` nor `optimisticConcurrency.versionField`.
 */

export interface CrudListResult<T = Record<string, unknown>> {
  rows: T[]
  /** Total matching rows; present only for offset pages that requested a total. */
  rowCount?: number
  page: number
  pageSize: number
}

export interface ListQueryInput {
  page: number
  pageSize: number
  sorting?: string
  filters?: string
}

export type CrudMutationHookOperation = Omit<
  MutationOperationContext,
  "persistence" | "enforceAbac" | "invoke" | "addDurableEffect" | "addBestEffortEffect" | "addEffect" | "captureExecutionAuthority" | "savepoint"
> & { readonly persistence: ReadOnlyPersistenceProvider }

export type CrudReadHookOperation = Pick<
  RepresentationContext,
  "operationId" | "correlationId" | "services" | "metadata"
>

/** Context shared by mutation lifecycle hooks. Persistence is tenant-scoped and read-only. */
export interface CrudMutationHookContext {
  tenantId: string
  persistence: ReadOnlyPersistenceProvider
  requestId: string
  correlationId: string
  operation?: CrudMutationHookOperation
}

/** Context shared by read lifecycle hooks. Read hooks do not receive persistence. */
export interface CrudReadHookContext {
  tenantId: string
  requestId: string
  correlationId: string
  /** Operation services remain available, but generic persistence is not. */
  operation?: CrudReadHookOperation
}

export interface CrudPostCommitHookContext {
  tenantId: string
  requestId: string
  correlationId: string
}

/**
 * Lifecycle hook ordering / idempotency contract (P1-14 clean split):
 *
 * - `transformInput`: runs inside the mutation transaction
 *   before commit. It may transform the input/patch deterministically and must
 *   be idempotent under retries. Receives read-only persistence; it MUST NOT
 *   perform arbitrary writes — that would bypass ABAC/OCC/tenant scoping.
 *
 * - `projectCommittedResult`: representation-only; it MUST NOT mutate durable
 *   state and must be idempotent. On interactive-transaction providers it runs
 *   inside the writing transaction just before commit, and its read-only
 *   persistence is bound to that transaction: it sees the just-written row,
 *   cannot write, and fails if used after the operation ends. On atomic-batch
 *   providers it runs after the batch commits, with a fresh read-only
 *   persistence. (For list/detail, result projection hooks run inside the read
 *   transaction, before the read-projection/ABAC re-application.)
 *
 * - `afterCommit`: post-commit side-effect hook (outbox, notifications).
 *   Not a representation transform — must not mutate the returned row.
 *
 * `validateEntity` enforces this contract: it rejects unknown hook names
 * and ensures hooks are functions.
 */
export interface CrudLifecycle<
  TRow = Record<string, unknown>,
  TCreateBody = TRow,
  TUpdateBody = Partial<TRow>,
  TListRow = TRow,
  TDetailRow = TRow,
> {
  list?: {
    transformQuery?(args: { query: ListQueryInput; context: CrudReadHookContext }): Promise<void | { query?: ListQueryInput }>
    projectResult?(args: { result: CrudListResult<TListRow>; context: CrudReadHookContext }): Promise<CrudListResult<TListRow>>
  }
  detail?: {
    projectResult?(args: { row: TRow; context: CrudReadHookContext }): Promise<TDetailRow>
  }
  create?: {
    transformInput?(args: { input: TCreateBody; context: CrudMutationHookContext }): Promise<TCreateBody | void>
    projectCommittedResult?(args: { input: TCreateBody; originalInput?: TCreateBody; result: TRow; context: CrudMutationHookContext }): Promise<TRow | void>
    afterCommit?(args: { input: TCreateBody; result: TRow; operation: PostCommitContext; context: CrudPostCommitHookContext }): Promise<void>
  }
  update?: {
    transformInput?(args: { existing: TRow; patch: TUpdateBody; context: CrudMutationHookContext }): Promise<TUpdateBody | void>
    projectCommittedResult?(args: { existing: TRow; patch: TUpdateBody; originalPatch?: TUpdateBody; result: TRow; context: CrudMutationHookContext }): Promise<TRow | void>
    afterCommit?(args: { existing: TRow; patch: TUpdateBody; result: TRow; operation: PostCommitContext; context: CrudPostCommitHookContext }): Promise<void>
  }
  delete?: {
    beforeDelete?(args: { existing: TRow; context: CrudMutationHookContext }): Promise<void>
    afterCommit?(args: { existing: TRow; operation: PostCommitContext; context: CrudPostCommitHookContext }): Promise<void>
  }
}

export interface EntityListDefaults {
  sortColumn?: string
  sortDesc?: boolean
}

export interface EntityOptimisticConcurrencyConfig<TRow> {
  versionField?: keyof TRow & string
}

export interface EntityDefinitionInput<
  TRow,
  TCreateBody = TRow,
  TUpdateBody = Partial<TRow>,
  TListRow = TRow,
  TDetailRow = TRow,
  TIdParams = unknown,
  TListQuery = unknown,
  TRelations extends EntityRelations<TRow> = NoRelations,
  TIncludes extends EntityIncludeAllowlist = NoIncludes,
> {
moduleKey: string
  entity: EntityDescriptor<TRow>
  entityScope: EntityScopeDefinition
  policy: CapabilityCheckConfig
  validation?: EntityValidationSchemaInputs<TIdParams, TCreateBody, TUpdateBody, TListQuery>
  audit?: false | Partial<EntityAuditConfig>
  cache?: false | Partial<EntityCacheConfig>
  idempotency?: false | EntityIdempotencyConfig
  rateLimit?: EntityRateLimitConfig
  /** Serves the routes only while a feature flag is on: one setting for every route, or one per route. */
  flag?: EntityGateSetting<RouteFlagSetting>
  /** Counts the requests against a named quota: one setting for every route, or one per route. */
  quota?: EntityGateSetting<RouteQuotaSetting>
  crud?: CrudLifecycle<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow>
  routes?: Partial<EntityRouteConfig>
  /**
   * Every write to this entity needs an approved proposal: generated create, update and delete routes are refused, and at run
   * time only an operation applying an approved proposal may write its rows (`@xonava/core/approval`).
   */
  approval?: "required"
  searchableColumns?: string[]
  queryLimits?: EntityQueryLimits
  searchStrategy?: EntitySearchStrategy
  filterableColumns?: string[]
  sortableColumns?: string[]
  filterFieldMeta?: Record<string, FilterFieldMeta>
  listDefaults?: EntityListDefaults
  /**
   * How the list route pages: `offset` (the default) or `cursor`, which needs the runtime's `cursorIntegrity` in `CRUD()`. Public
   * and authenticated list routes of the entity page the same way. Additive: without it the list route pages by offset.
   */
  pagination?: EntityPaginationConfig
  /**
   * How the list route reads rows under an ABAC bundle: by default (`"pushdown"`) a request's `fields` and the
   * field-visibility policies decide the columns read, and the response is the same; `list: { abacProjection: "full" }` reads every
   * column, as 0.9 did. See `docs/spec/query.md`.
   */
  list?: EntityListReadConfig
  /**
   * The read consistency classes each HTTP read route accepts through the `consistency` query parameter, the floor on a
   * `bounded-stale` request's `maxLagMs`, and whether a bounded-stale read may fall back to the primary. Additive: a route
   * left undeclared accepts `strong`, `session` and `eventual`, as before.
   */
  readConsistency?: EntityReadConsistencyConfig
  /**
   * Optimistic concurrency. Required when `update` or `delete` routes are
   * enabled (see {@link EntityRouteConfig}); the effective concurrency field
   * must be a declared numeric field.
   */
  optimisticConcurrency?: EntityOptimisticConcurrencyConfig<TRow>
  lifecycle?: EntityLifecyclePolicy<TRow>
  dataClassification?: FieldDataClassifications<TRow>
  /** Data subject, business retention and erasure actions. Optional; without it nothing changes. */
  governance?: EntityGovernance
  durableCodecs?: DurableCodecRegistry
  persistenceSource?: string
  /**
   * Relations to other entities, by key. See {@link EntityRelationInput}. Additive: an entity without relations behaves as before.
   * Names, kinds and target types are carried in the definition's type (`CompiledEntityDefinition`'s `TRelations`).
   */
  relations?: TRelations
  /**
   * The include paths each read route accepts through the `include` query parameter. A route without a list accepts none.
   * The literal paths are carried in the definition's type (`TIncludes`), so the typed client accepts only these.
   */
  includes?: TIncludes
  /** Per-entity include budget (depth, relations, lookups, fan-out, rows), counted across the whole include tree. */
  includeLimits?: Partial<IncludeBudget>
  /**
   * Opt-in anonymous reads of the list and/or detail route: the ABAC policies an anonymous principal is evaluated against, an
   * explicit projection and the query limits. Additive: without it a route bound to a public route is refused. See `docs/spec/public-reads.md`.
   */
  publicRead?: EntityPublicReadConfig
}

export interface EntityDefinition<
  TRow,
  TCreateBody = TRow,
  TUpdateBody = Partial<TRow>,
  TListRow = TRow,
  TDetailRow = TRow,
  TIdParams = unknown,
  TListQuery = unknown,
> {
  moduleKey: string
  entity: EntityDescriptor<TRow>
  entityScope: EntityScopeDefinition
  policy: CapabilityCheckConfig
  validation: EntityValidationSchemas<TIdParams, TCreateBody, TUpdateBody, TListQuery>
  audit: EntityAuditSetting
  cache: EntityCacheSetting
  idempotency: EntityIdempotencySetting
  rateLimit: EntityRateLimitConfig
  flag?: EntityGateSetting<RouteFlagSetting>
  quota?: EntityGateSetting<RouteQuotaSetting>
  crud: CrudLifecycle<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow>
  routes: EntityRouteConfig
  searchableColumns: string[]
  queryLimits?: EntityQueryLimits
  searchStrategy?: EntitySearchStrategy
  filterableColumns: string[]
  sortableColumns: string[]
  filterFieldMeta?: Record<string, FilterFieldMeta>
  listDefaults?: EntityListDefaults
  pagination?: EntityPaginationConfig
  list?: EntityListReadConfig
  readConsistency?: EntityReadConsistencyConfig
  optimisticConcurrency?: EntityOptimisticConcurrencyConfig<TRow>
  lifecycle: EntityLifecyclePolicy<TRow>
  dataClassification: FieldDataClassifications<TRow>
  durableCodecs: DurableCodecRegistry
  persistenceSource: string
  relations?: EntityRelations<TRow>
  includes?: EntityIncludeAllowlist
  includeLimits?: Partial<IncludeBudget>
  publicRead?: EntityPublicReadConfig
}

/** Runtime marker preventing CRUD construction from accepting an unvalidated object. */
export type BrandedEntityDefinition<
  TRow,
  TCreateBody = TRow,
  TUpdateBody = Partial<TRow>,
  TListRow = TRow,
  TDetailRow = TRow,
  TIdParams = unknown,
  TListQuery = unknown,
> = EntityDefinition<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery> & {
  readonly [ENTITY_DEFINITION_BRAND]: true
}

const DEFAULT_AUDIT_EMIT_ON: Array<"create" | "update" | "delete"> = ["create", "update", "delete"]

const ROUTE_KEYS = ["list", "detail", "create", "update", "delete"] as const
const AUDIT_KEYS = ["resource", "emitOn", "includeValues", "readAudit", "fieldClassification", "valueLimits", "required", "auditGuarantee", "fallbackAuditGuarantee", "link", "requiredStateSemantics", "resolveReason", "reasonRequired"] as const
const CACHE_KEYS = ["tag", "keyPrefix", "invalidation", "ttlMs", "list", "detail", "maxEntryBytes"] as const
const VALIDATION_KEYS = ["idParams", "createBody", "updateBody", "listQuery"] as const

/**
 * Refuses a key the section does not define. These sections are rebuilt from known keys, so a misspelled key
 * (`includeValue`, `remove`, `idParam`) would otherwise be dropped and the safe-looking setting silently not applied.
 */
function assertKnownKeys(entityName: string, section: string, value: object | false | undefined, known: readonly string[]): void {
  if (!value) return
  const unknown = Object.keys(value).filter((key) => !known.includes(key))
  if (unknown.length > 0) {
    throw new ConfigurationError(`Entity "${entityName}" ${section} has unknown key(s): ${unknown.join(", ")}. Fix: use only ${known.join(", ")}.`)
  }
}

/** Keeps keys the includes section does not define, so validateEntity can refuse them instead of this normalization dropping them. */
function unknownKeys(includes: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(includes).filter(([key]) => key !== "list" && key !== "detail"))
}

function normalizeRoutes(routes?: Partial<EntityRouteConfig>): EntityRouteConfig {
  return {
    list: routes?.list !== false,
    detail: routes?.detail !== false,
    create: routes?.create !== false,
    update: routes?.update !== false,
    delete: routes?.delete !== false,
  }
}

/**
 * Canonicalizes a capability policy at definition time. `resolveCapabilityKey`
 * rejects configs that claim both branches (unsound runtime casts), so the
 * stored policy (and therefore the derived capability mode used by the CRUD
 * handlers) is always exactly one of `{ customCapabilityKey }` or
 * `{ skipCapabilityCheck: true }`.
 */
function normalizeCapabilityPolicy(config: CapabilityCheckConfig): CapabilityCheckConfig {
  const resolved = resolveCapabilityKey(config)
  return resolved.enabled ? { customCapabilityKey: resolved.key! } : { skipCapabilityCheck: true }
}

/**
 * Default cache tag and key prefix: `entity:` + defaultEntityNamespace (`entity:${moduleKey}:${name}`,
 * or `entity:${moduleKey}:${namespace}:${name}` for an entity with a persistence namespace).
 *
 * Tenant-owned tags are `<fscope id>:<tag>` (see encodeTenantCacheTag in persistence/scoped.ts), so they all start with
 * the reserved `fscope:v1:` prefix. The "entity:" prefix keeps defaults disjoint from them by construction.
 */
const ENTITY_CACHE_NAMESPACE_PREFIX = "entity:"
/** Prefix of tenant-owned cache tags: the execution scope id prefix (see encodeTenantCacheTag in persistence/scoped.ts). */
const TENANT_CACHE_TAG_PREFIX = EXECUTION_SCOPE_ID_PREFIX

function defaultCacheNamespace(moduleKey: string, entity: { readonly name: string; readonly namespace?: string }): string {
  return `${ENTITY_CACHE_NAMESPACE_PREFIX}${defaultEntityNamespace(moduleKey, entity)}`
}

/** Checks which answers a read cache keeps. The section is rebuilt from known keys afterwards, so an unknown one is refused here. */
function assertCacheChoice(entityName: string, cache: Partial<EntityCacheConfig>): void {
  assertKnownKeys(entityName, "cache", cache, CACHE_KEYS)
  for (const route of ["list", "detail"] as const) {
    const setting = cache[route] as unknown
    if (setting === undefined || setting === false) continue
    if (setting === null || typeof setting !== "object" || Array.isArray(setting)) throw new ConfigurationError(`Entity "${entityName}" cache.${route} must be false or an object. Fix: use false to always read fresh data, { ttlMs } to set an expiry, or omit it.`)
    assertSettings(`Entity "${entityName}" cache.${route}`, { ttlMs: CACHE_SETTING_RULES.ttlMs }, setting)
  }
  assertSettings(`Entity "${entityName}" cache`, CACHE_SETTING_RULES, { ttlMs: cache.ttlMs, maxEntryBytes: cache.maxEntryBytes })
  if (cache.list === false && cache.detail === false) throw new ConfigurationError(`Entity "${entityName}" turns the cache off for both list and detail, so nothing would be cached. Fix: use cache: false.`)
}

export function defineEntity<
  TRow,
  TCreateBody = TRow,
  TUpdateBody = Partial<TRow>,
  TListRow = TRow,
  TDetailRow = TRow,
  TIdParams = unknown,
  TListQuery = unknown,
  const TRelations extends EntityRelations<TRow> = NoRelations,
  const TIncludes extends EntityIncludeAllowlist = NoIncludes,
>(
  input: EntityDefinitionInput<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery, TRelations, TIncludes>,
): CompiledEntityDefinition<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery, TRelations, TIncludes> {
  if (input.audit && Object.hasOwn(input.audit, "enabled")) throw new ConfigurationError(`Entity "${input.entity.name}" audit must use false or a configuration object without enabled.`)
  assertKnownKeys(input.entity.name, "audit", input.audit, AUDIT_KEYS)
  if (input.audit) assertAuditReasonConfig(input.audit, `Entity "${input.entity.name}"`)
  assertKnownKeys(input.entity.name, "routes", input.routes, ROUTE_KEYS)
  assertKnownKeys(input.entity.name, "validation", input.validation, VALIDATION_KEYS)
  if (input.cache && input.cache.invalidation !== undefined && input.cache.invalidation !== "entity" && input.cache.invalidation !== "entity+scope") throw new ConfigurationError(`Entity "${input.entity.name}" cache.invalidation must be "entity" or "entity+scope". Fix: use one of them, or omit it for "entity".`)
  // A global entity tag in the tenant tag namespace could be advanced by that tenant's atomic batches.
  if (input.cache && typeof input.cache.tag === "string" && input.cache.tag.startsWith(TENANT_CACHE_TAG_PREFIX)) throw new ConfigurationError(`Entity "${input.entity.name}" cache tag must not start with the reserved "${TENANT_CACHE_TAG_PREFIX}" prefix.`)
  if (input.cache && Object.hasOwn(input.cache, "enabled")) throw new ConfigurationError(`Entity "${input.entity.name}" cache must use false or a configuration object without enabled.`)
  if (input.cache) assertCacheChoice(input.entity.name, input.cache)
  if (input.idempotency && Object.hasOwn(input.idempotency, "required")) throw new ConfigurationError(`Entity "${input.entity.name}" idempotency must use false or a configuration object without required.`)
  // Rebuilt below from known keys, so a malformed section must be refused before it is normalized away.
  if (input.includes !== undefined && (input.includes === null || typeof input.includes !== "object" || Array.isArray(input.includes))) throw new ConfigurationError(`Entity "${input.entity.name}" has an includes declaration that is not an object. Fix: declare includes as { list?: [paths], detail?: [paths] }.`)
  if (input.includeLimits !== undefined && (input.includeLimits === null || typeof input.includeLimits !== "object" || Array.isArray(input.includeLimits))) throw new ConfigurationError(`Entity "${input.entity.name}" has an includeLimits value that is not an object. Fix: declare includeLimits as an object of positive integers.`)
  const routes = normalizeRoutes(input.routes)
  if (input.approval !== undefined) {
    if (input.approval !== "required") throw new ConfigurationError(`Entity "${input.entity.name}" approval must be "required". Fix: use approval: "required", or omit it.`)
    if (routes.create || routes.update || routes.delete) throw new ConfigurationError(`Entity "${input.entity.name}" requires approval, and a generated create, update or delete route would write it directly. Fix: set routes.create, routes.update and routes.delete to false, and write through operations that declare approval.`)
  }
  const concurrencyVersionField = input.optimisticConcurrency?.versionField
  if (input.entity.versionField !== undefined &&
      concurrencyVersionField !== undefined &&
      input.entity.versionField !== concurrencyVersionField) {
    throw new ConfigurationError(`Entity "${input.entity.name}" names two different version fields in entity.versionField and optimisticConcurrency.versionField. Fix: declare the version field once, or make both name the same field.`)
  }
  const versionField = input.entity.versionField ?? concurrencyVersionField
  const normalizedEntity: EntityDescriptor<TRow> = {
    ...input.entity,
    ...(input.entity.primaryKey !== undefined || Object.prototype.hasOwnProperty.call(input.entity.fields, "id")
      ? { primaryKey: input.entity.primaryKey ?? ("id" as keyof TRow & string) }
      : {}),
    ...(versionField !== undefined ? { versionField } : {}),
    fields: cloneAndFreezeDefinition(input.entity.fields),
    // The descriptor carries the codecs its custom fields name: persistence reads them from here and nowhere else.
    ...(input.durableCodecs !== undefined && Object.keys(input.durableCodecs).length > 0 ? { durableCodecs: cloneAndFreezeDefinition(input.durableCodecs) } : {}),
    ...(input.entity.immutableFields !== undefined ? { immutableFields: [...input.entity.immutableFields] } : {}),
  }
  const declaredGovernance = input.governance ?? input.entity.governance
  if (declaredGovernance !== undefined) normalizedEntity.governance = normalizeGovernance(normalizedEntity, declaredGovernance, (input.dataClassification ?? {}) as Readonly<Record<string, DataClassification>>)
  const normalized: EntityDefinition<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery> = {
    moduleKey: input.moduleKey,
    entity: normalizedEntity,
    entityScope: cloneAndFreezeDefinition(input.entityScope),
    policy: cloneAndFreezeDefinition(normalizeCapabilityPolicy(input.policy)),
    validation: cloneAndFreezeDefinition(toValidationSchemas(input.validation ?? {}) as EntityValidationSchemas<TIdParams, TCreateBody, TUpdateBody, TListQuery>),
    audit: input.audit === false || input.audit === undefined ? false : {
      resource: input.audit?.resource ?? input.entity.name,
      emitOn: input.audit?.emitOn ? [...input.audit.emitOn] : [...DEFAULT_AUDIT_EMIT_ON],
      includeValues: input.audit?.includeValues ?? true,
      readAudit: input.audit?.readAudit ?? false,
      ...(input.audit?.required !== undefined ? { required: input.audit.required } : {}),
      ...(input.audit?.auditGuarantee !== undefined ? { auditGuarantee: input.audit.auditGuarantee } : {}),
      ...(input.audit?.fallbackAuditGuarantee !== undefined ? { fallbackAuditGuarantee: input.audit.fallbackAuditGuarantee } : {}),
      ...(input.audit?.link !== undefined ? { link: input.audit.link } : {}),
      ...(input.audit?.requiredStateSemantics !== undefined ? { requiredStateSemantics: input.audit.requiredStateSemantics } : {}),
      ...(input.audit?.resolveReason !== undefined ? { resolveReason: input.audit.resolveReason } : {}),
      ...(input.audit?.reasonRequired !== undefined ? { reasonRequired: input.audit.reasonRequired } : {}),
      ...(input.audit?.fieldClassification ? { fieldClassification: { ...input.audit.fieldClassification } } : {}),
      ...(input.audit?.valueLimits !== undefined ? { valueLimits: { ...resolveAuditValueLimits(input.audit.valueLimits, `Entity "${input.entity.name}"`) } } : {}),
    },
    cache: input.cache === false || input.cache === undefined ? false : {
      tag: input.cache?.tag ?? defaultCacheNamespace(input.moduleKey, input.entity),
      keyPrefix: input.cache?.keyPrefix ?? defaultCacheNamespace(input.moduleKey, input.entity),
      ...(input.cache?.invalidation !== undefined ? { invalidation: input.cache.invalidation } : {}),
      ...(input.cache?.list !== undefined ? { list: cloneAndFreezeDefinition(input.cache.list) } : {}),
      ...(input.cache?.detail !== undefined ? { detail: cloneAndFreezeDefinition(input.cache.detail) } : {}),
      ...(input.cache?.ttlMs !== undefined ? { ttlMs: input.cache.ttlMs } : {}),
      ...(input.cache?.maxEntryBytes !== undefined ? { maxEntryBytes: input.cache.maxEntryBytes } : {}),
    },
    idempotency: input.idempotency === false ? false : cloneAndFreezeDefinition(input.idempotency ?? {}),
    rateLimit: input.rateLimit ? cloneAndFreezeDefinition(input.rateLimit) : {},
    ...(input.flag !== undefined ? { flag: cloneAndFreezeDefinition(input.flag) } : {}),
    ...(input.quota !== undefined ? { quota: cloneAndFreezeDefinition(input.quota) } : {}),
    crud: cloneAndFreezeDefinition(input.crud ?? {}),
    routes,
    searchableColumns: input.searchableColumns ? [...input.searchableColumns] : [],
    ...(input.queryLimits !== undefined ? { queryLimits: { ...input.queryLimits } } : {}),
    ...(input.searchStrategy !== undefined ? { searchStrategy: { ...input.searchStrategy } } : {}),
    filterableColumns: input.filterableColumns ? [...input.filterableColumns] : [],
    sortableColumns: input.sortableColumns ? [...input.sortableColumns] : [],
    ...(input.filterFieldMeta !== undefined ? { filterFieldMeta: cloneAndFreezeDefinition(input.filterFieldMeta) } : {}),
    ...(input.listDefaults !== undefined ? { listDefaults: cloneAndFreezeDefinition(input.listDefaults) } : {}),
    ...(input.pagination !== undefined ? { pagination: cloneAndFreezeDefinition(input.pagination) } : {}),
    ...(input.list !== undefined ? { list: cloneAndFreezeDefinition(input.list) } : {}),
    ...(input.readConsistency !== undefined ? { readConsistency: cloneAndFreezeDefinition(input.readConsistency) } : {}),
    ...(input.optimisticConcurrency !== undefined ? { optimisticConcurrency: cloneAndFreezeDefinition(input.optimisticConcurrency) } : {}),
    lifecycle: cloneAndFreezeDefinition(input.lifecycle ?? { kind: "hard-delete" }),
    dataClassification: cloneAndFreezeDefinition(input.dataClassification ?? {}) as FieldDataClassifications<TRow>,
    durableCodecs: cloneAndFreezeDefinition(input.durableCodecs ?? {}),
    persistenceSource: input.persistenceSource ?? "primary",
    ...(input.relations !== undefined ? { relations: cloneAndFreezeDefinition(input.relations) } : {}),
    ...(input.includes !== undefined ? { includes: cloneAndFreezeDefinition({ ...(input.includes.list !== undefined ? { list: [...input.includes.list] } : {}), ...(input.includes.detail !== undefined ? { detail: [...input.includes.detail] } : {}), ...unknownKeys(input.includes) }) } : {}),
    ...(input.includeLimits !== undefined ? { includeLimits: cloneAndFreezeDefinition({ ...input.includeLimits }) } : {}),
    ...(input.publicRead !== undefined ? { publicRead: cloneAndFreezeDefinition(input.publicRead) } : {}),
  }

  if (normalized.entity.memberships !== undefined) {
    assertEntityMemberships(normalized.entity)
    // A link row carries no application key, so another application's link could grant.
    if (normalized.entityScope?.kind === "application") throw new ConfigurationError(`Entity "${normalized.entity.name}" declares memberships and application scope. Fix: remove the memberships, or scope the entity by tenant.`)
    // A change to the link table cannot retire cached reads yet, so they are not cached.
    if (normalized.cache !== false) throw new ConfigurationError(`Entity "${normalized.entity.name}" declares memberships and a read cache. Fix: set cache to false.`)
  }

  Object.defineProperty(normalized, ENTITY_DEFINITION_BRAND, { value: true, enumerable: false })
  registerEntityDefinition(normalized)
  if (input.approval === "required") protectApprovalEntity(normalized.entity)
  // The relation and include types are carried by the type only: the compiled value is the one `compileEntity` returns.
  return compileEntity(normalized as BrandedEntityDefinition<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery>) as CompiledEntityDefinition<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery, TRelations, TIncludes>
}

import type { GetOrSetOptions } from "@xonava/core/cache"
import { liveEntityMessages, type LiveBus, type LiveEntityRef } from "@xonava/core/live"
import { requestIo } from "../requestIo"
import type { WriteHandlerLive } from "../createFrameworkWriteHandler"
import { collectPredicateFields } from "@xonava/core/domain"
import { enforceRateLimit, type RateLimitConfig, type RateLimitPolicy, type RateLimitStore } from "@xonava/core/rate-limit"
import type { EntityVersion } from "@xonava/core/serialization"
import { internalRepositoryForDescriptor } from "../../repository/dynamicRepository"
import { structuralScopeFor, type EntityRateLimitSetting } from "@xonava/core/entity"
import {
  assertFrameworkAuthorization,
  assertIdentityAllowsAction,
  ConfigurationError,
  assertVerifiedAbacBundle,
  createAbacAuthorizer,
  ForbiddenError,
  Predicate,
  projectResponseRecord,
  resolveFieldReadOverrides,
  deepFreeze,
  type PredicateNode,
  type RequestContext,
} from "@xonava/core/domain"
import { createReadOnlyPersistenceProvider, createTenantScopedPersistenceProvider, encodeTenantCacheTag, type PersistenceProvider } from "@xonava/core/persistence"
import type { insertCommand } from "@xonava/core/persistence"
import { CacheBackedRateLimitStore } from "../../cache"
import type {
  CrudMutationHookContext,
  CrudPostCommitHookContext,
  CrudReadHookContext,
  CrudMutationHookOperation,
  CrudReadHookOperation,
} from "@xonava/core/entity"
import { createUnrestrictedMutationPlan, type AuthorizedExecutionPlan } from "@xonava/core/security"
import type {
  AuthorizationOperationContext,
  PostCommitContext,
  AtomicBatchPreparationContext,
  MutationOperationContext,
  PreparationOperationContext,
  ReadOperationContext,
  RepresentationContext,
} from "@xonava/core/operation"
import type { FrameworkRequestNormalization } from "../../server"
import { normalizeFrameworkRequest } from "../scopeResolution"
import type { PublicReadAccess } from "./publicRead"
import type {
  CrudShared,
  AuditObject,
  CrudOptions,
  CrudRoutesConfig,
  MutationResult,
  SelectableRow,
} from "./types"

export function tenantIdFromContext(context: RequestContext): string | undefined {
  return context.scope.kind === "tenant" ? context.scope.tenantId : undefined
}

/**
 * Fails at handler construction when an enabled CRUD route has no route binding (list and detail, which read their binding up front),
 * or when its binding is public and the route may not be: the CRUD handlers authorize with the caller's ABAC policy set, which an
 * anonymous caller has none of. Only a list or detail route whose entity declares an anonymous read (`publicRead`) may be public;
 * a write route never may.
 */
export function assertCrudRouteBinding(
  normalization: FrameworkRequestNormalization,
  routeKey: "list" | "detail" | "create" | "update" | "delete",
  moduleKey: string,
  options: { readonly required?: boolean; readonly publicRead?: boolean } = { required: true },
): void {
  const present = Object.hasOwn(normalization.routeBindings, routeKey)
  if (!present) {
    if (options.required !== false) throw new ConfigurationError(`CRUD handler for "${moduleKey}" has no route binding "${routeKey}", so no request can reach it. Fix: add a route binding with that key to the normalization, or disable the route.`)
    return
  }
  if (normalization.routeBindings[routeKey]?.exposure === "public") {
    if ((routeKey === "list" || routeKey === "detail") && options.publicRead === true) return
    throw new ConfigurationError(routeKey === "list" || routeKey === "detail"
      ? `CRUD route "${routeKey}" of "${moduleKey}" is bound to a public route, but the entity declares no public ${routeKey} read (publicRead.${routeKey}): a public route needs an anonymous read policy, an explicit projection and query limits`
      : `CRUD route "${routeKey}" of "${moduleKey}" is bound to a public route; only list and detail can be public, a write needs an authenticated route`)
  }
}

export async function normalizeCrudRequest(args: {
  request: Request
  routeKey: string
  normalization: FrameworkRequestNormalization
  requestId: string
  correlationId: string
  pathParameters?: Readonly<Record<string, string>>
  metadata?: Readonly<Record<string, unknown>>
  /** Whether the handler was built for a public route. The binding is read again per request, so one that changed is refused. */
  expectPublic?: boolean
}): Promise<RequestContext> {
  const route = Object.hasOwn(args.normalization.routeBindings, args.routeKey)
    ? args.normalization.routeBindings[args.routeKey]
    : undefined
  if (route === undefined) throw new ConfigurationError(`No route binding is configured for "${args.routeKey}", so the session cannot be resolved. Fix: add a route binding with that key to the normalization.`)
  if (args.expectPublic !== undefined && (route.exposure === "public") !== args.expectPublic) throw new ConfigurationError(`The exposure of route "${args.routeKey}" changed after its handler was built, which would change who may read it. Fix: rebuild the handler from the current route bindings.`)
  // A public route has no session, whatever the request carries: no credential is read, so one cannot widen what the route shows.
  const session = route.exposure === "public" ? undefined : await args.normalization.resolveTrustedSession({ request: args.request, route })
  const trustedHeaders = Object.fromEntries((args.normalization.trustedHeaders ?? []).flatMap((name) => {
    const value = args.request.headers.get(name)
    return value === null ? [] : [[name.toLowerCase(), value]]
  }))
  return normalizeFrameworkRequest({
    requestId: args.requestId,
    correlationId: args.correlationId,
    route,
    resolverBindings: args.normalization.resolverBindings,
    ...(args.normalization.verifyDelegationRevocation === undefined ? {} : { verifyDelegationRevocation: args.normalization.verifyDelegationRevocation }),
    ...(session === undefined ? {} : { session }),
    admit: ({ identity, scope, scopeId }) => args.normalization.resolveAdmissionEvidence({
      request: args.request,
      route,
      identity,
      scope,
      scopeId,
      ...(session === undefined ? {} : { session }),
    }),
    signal: args.request.signal,
    host: new URL(args.request.url).hostname,
    ...(args.pathParameters === undefined ? {} : { pathParameters: args.pathParameters }),
    ...(Object.keys(trustedHeaders).length === 0 ? {} : { headers: trustedHeaders }),
    ...(args.metadata === undefined ? {} : { metadata: args.metadata }),
  })
}

export function getRequestIp(
  request: Request,
  resolveClientIp?: import("../requestBody").TrustedClientIpResolver,
  resolveHttpMetadata?: import("../../server/frameworkAdapterDeps").FrameworkAdapterDeps["resolveHttpMetadata"],
): string {
  return resolveClientIp?.(request, resolveHttpMetadata?.(request))?.trim() || "unknown"
}

/**
 * Derives the cache partition for a read so that post-projection responses are
 * only shared within one security context. The partition is bound to the
 * verified ABAC security digest so two bundles with the same cacheScopeKey but
 * different authorization state can never share cached rows.
 */
export function deriveSecurityCachePartition(args: {
  bundle?: import("../../server").AbacBundle | undefined
  context: RequestContext
  cacheScopeKey?: string | undefined
  hasRepresentationHook: boolean
  deps: CrudOptions<SelectableRow>["adapterDeps"]
  scope: CrudOptions<SelectableRow>["scope"]["scope"]
  /** The partition of a public read (policies and projection); present exactly when the route is public. */
  publicPartition?: string | undefined
}): { canCache: boolean; partition: string } {
  // Representation hook output is request-dependent. Until a reviewed
  // variance contract exists, never share a representation-hook execution.
  if (args.hasRepresentationHook) {
    return { canCache: false, partition: "" }
  }
  // An anonymous result is shared only under a public read's own partition, which binds its policies and projection; an
  // anonymous caller of any other route (which is refused before it reads) and an authenticated caller of a public one share nothing.
  if ((args.context.identity.actor.kind === "anonymous") !== (args.publicPartition !== undefined)) return { canCache: false, partition: "" }
  if (args.publicPartition !== undefined) return { canCache: true, partition: args.publicPartition }
  const digest = args.bundle?.securityDigest
  if (!digest || digest.trim().length === 0) {
    return { canCache: false, partition: "" }
  }
  const scopeKey = args.cacheScopeKey
  const hasScopeKey = Boolean(scopeKey && scopeKey.trim().length > 0)
  return {
    canCache: hasScopeKey,
    partition: `abac:${digest}:${hasScopeKey ? scopeKey : "default"}`,
  }
}

export function canUseOwnerBypass(
  _deps: CrudOptions<SelectableRow>["adapterDeps"],
  _scope: CrudOptions<SelectableRow>["scope"]["scope"],
  _context: RequestContext,
): boolean {
  // Administrative bypass is no longer accepted from transport/session shape.
  // A future compiled entitlement may opt in through packages/core policy.
  return false
}

export function authorizeFrameworkModule(args: {
  deps: CrudOptions<SelectableRow>["adapterDeps"]
  moduleKey: string
  action: string
  capabilityKey?: string
  context: RequestContext
  bundle?: import("../../server").AbacBundle | null
  evaluateAbacAction?: boolean
}): { ownerBypass: boolean } {
  assertIdentityAllowsAction(args.context.identity, args.moduleKey, args.action)
  const customFacts = args.deps.resolveModuleAuthorizationFacts?.({
    moduleKey: args.moduleKey,
    context: args.context,
  })
  const impersonated = args.context.identity.actor.id !== args.context.identity.subject.id ||
    args.context.identity.actor.kind !== args.context.identity.subject.kind
  const facts = {
    ...(customFacts ?? {}),
    scope: args.context.scope.kind === "tenant" ? "tenant" as const : "platform" as const,
    ownerAuthority: false,
    impersonated,
  }
  return assertFrameworkAuthorization({
    facts,
    moduleKey: args.moduleKey,
    action: args.action,
    ...(args.capabilityKey !== undefined ? { capabilityKey: args.capabilityKey } : {}),
    ...(args.bundle !== undefined ? { bundle: args.bundle } : {}),
    ...(args.evaluateAbacAction !== undefined ? { evaluateAbacAction: args.evaluateAbacAction } : {}),
  })
}

export function auditEmit<
  TRow extends SelectableRow,
  A,
  B,
  L extends SelectableRow,
  D extends SelectableRow,
>(
  options: CrudOptions<TRow, A, B, L, D>,
  action: "create" | "update" | "delete"
): boolean {
  if (options.audit?.enabled === false) return false
  return options.audit?.emitOn ? options.audit.emitOn.includes(action) : true
}
/**
 * An application-scoped entity is partitioned by the trusted application key.
 * Outside an application execution scope there is no key to partition by, so
 * the request must fail closed instead of reading or writing every partition.
 */
function assertEntityScopeContext(
  entityScope: CrudOptions<SelectableRow>["entityScope"],
  context: RequestContext,
): void {
  if (entityScope?.kind === "application" && context.scope.kind !== "application")
    throw new ForbiddenError("This operation requires an application scope")
  // A tenant entity reached outside a tenant scope would get no structural filter and span every tenant.
  if (entityScope?.kind === "tenant" && context.scope.kind !== "tenant")
    throw new ForbiddenError("This operation requires a tenant scope")
}

export function buildStructuralScope<TRow extends SelectableRow>(
  entity: CrudOptions<TRow>["entity"],
  context: RequestContext,
  entityScope: CrudOptions<TRow>["entityScope"]
): PredicateNode | undefined {
  // One implementation, shared with included relations (core `structuralScopeFor`).
  return structuralScopeFor(entity, context.scope, entityScope)
}

export function getProtectedMutationFields<TRow extends SelectableRow>(
  entity: CrudOptions<TRow>["entity"]
): string[] {
  return [...new Set([
    entity.primaryKey,
    entity.tenantField,
    entity.versionField,
    ...(entity.immutableFields ?? []),
  ].filter((field): field is string => Boolean(field)))]
}

export function assertProtectedUpdateFields<TRow extends SelectableRow>(
  entity: CrudOptions<TRow>["entity"],
  patch: object,
  reservedFields: readonly string[] = [],
): void {
  const protectedFields = [...new Set([...getProtectedMutationFields(entity), ...reservedFields])]
  const provided = protectedFields.filter((field) => Object.hasOwn(patch, field))
  if (provided.length > 0)
    throw new ForbiddenError(
      `Cannot modify protected fields on ${entity.name}: ${provided.join(", ")}`,
      { fields: provided }
    )
}

export function assertProtectedCreateFields<TRow extends SelectableRow>(
  entity: CrudOptions<TRow>["entity"],
  body: object
): void {
  const protectedFields = getProtectedMutationFields(entity)
  const provided = protectedFields.filter((field) => Object.hasOwn(body, field))
  if (provided.length > 0)
    throw new ForbiddenError(
      `Cannot provide protected fields on ${entity.name}: ${provided.join(", ")}`,
      { fields: provided }
    )
}

export async function resolveActionScopeForContext<
  TRow extends SelectableRow,
  A = TRow,
  B = Partial<TRow>,
  L extends SelectableRow = TRow,
  D extends SelectableRow = TRow,
>(
  options: CrudOptions<TRow, A, B, L, D>,
  context: RequestContext,
  action: string
): Promise<PredicateNode | undefined> {
  if (context.identity.actor.kind === "anonymous" || canUseOwnerBypass(options.adapterDeps, options.scope.scope, context))
    return undefined
  const bundle = await options.adapterDeps.resolveAbacBundle({
    moduleKey: options.moduleKey,
    context,
  })
  if (!bundle)
    throw new ForbiddenError("ABAC authorization bundle unavailable")
  assertVerifiedAbacBundle(bundle)
  return bundle ? createAbacAuthorizer(bundle).assertCollectionAction(action).scope : undefined
}

/**
 * Re-enforces ABAC field/record write rules on the FINAL (post-transform)
 * mutation record. Uses the request's enforcer when the operation context
 * carries one; atomic-batch preparation contexts do not, so the verified
 * bundle is resolved again for the session.
 */
export async function enforceFinalWrite<
  TRow extends SelectableRow,
  A = TRow,
  B = Partial<TRow>,
  L extends SelectableRow = TRow,
  D extends SelectableRow = TRow,
>(args: {
  options: CrudOptions<TRow, A, B, L, D>
  operation: object
  context: RequestContext
  action: "create" | "update"
  record: Record<string, unknown>
  changedFields: string[]
}): Promise<void> {
  const enforcer = "enforceAbac" in args.operation
    ? (args.operation as { readonly enforceAbac?: import("@xonava/core/security").AbacWriteEnforcer }).enforceAbac
    : undefined
  if (enforcer) {
    enforcer.enforce(args.action, args.record, args.changedFields)
    return
  }
  if (args.context.identity.actor.kind === "anonymous" || canUseOwnerBypass(args.options.adapterDeps, args.options.scope.scope, args.context))
    return
  const bundle = await args.options.adapterDeps.resolveAbacBundle({ moduleKey: args.options.moduleKey, context: args.context })
  if (!bundle) throw new ForbiddenError("ABAC authorization bundle unavailable")
  assertVerifiedAbacBundle(bundle)
  createAbacAuthorizer(bundle).assertWrite({ action: args.action, record: args.record, changedFields: args.changedFields })
}

/** Internal versions are already validated numbers; do not coerce persisted strings. */
export function sameMutationVersion(a: unknown, b: unknown): boolean {
  return a === b
}

export function withScopedPersistence(
  context: RequestContext,
  persistence: PersistenceProvider
): PersistenceProvider {
  return context.scope.kind === "tenant"
    ? createTenantScopedPersistenceProvider(persistence, context.scope.tenantId)
    : persistence
}

function snapshotHookValue<T>(value: T): T {
  // Hooks may inspect request metadata, but must never receive references into
  // the authorization/session state used by the operation pipeline.
  return deepFreeze(value)
}

export function toCrudContext(
  context: RequestContext,
  operation: MutationOperationContext | PreparationOperationContext | RepresentationContext,
  persistence?: PersistenceProvider,
): CrudMutationHookContext {
  const operationPersistence = "persistence" in operation ? operation.persistence : undefined
  if (!persistence && !operationPersistence) throw new ConfigurationError("Mutation hook persistence is unavailable, so the hook cannot read. Fix: pass createPersistence to the handler, or run it inside an operation.")
  const hookPersistence = persistence
    ? createReadOnlyPersistenceProvider(context.scope.kind === "tenant" ? withScopedPersistence(context, persistence) : persistence)
    : operationPersistence!

  // Keep internal effect, capability, disposal, and persistence-replacement
  // APIs out of the hook-visible operation object.
  const request = "request" in operation && operation.request !== undefined
    ? snapshotHookValue(operation.request)
    : undefined
  const hookOperation: CrudMutationHookOperation = {
    operationId: operation.operationId,
    ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}),
    ...(request !== undefined ? { request } : {}),
    persistence: hookPersistence,
    services: operation.services,
    signal: operation.signal,
    deadline: operation.deadline,
  }

  return {
    tenantId: tenantIdFromContext(context) ?? "",
    persistence: hookPersistence,
    requestId: request?.requestId ?? "",
    correlationId: request?.correlationId ?? operation.correlationId ?? "",
    operation: hookOperation,
  }
}
export function toCrudPostCommitContext(
  context: RequestContext,
  operation: PostCommitContext
): CrudPostCommitHookContext {
  const requestId =
    typeof operation.metadata?.requestId === "string"
      ? operation.metadata.requestId
      : (operation.correlationId ?? "")
  return {
    tenantId: tenantIdFromContext(context) ?? "",
    requestId,
    correlationId: operation.correlationId ?? "",
  }
}
export function toCrudReadContext(
  context: RequestContext,
  operation: ReadOperationContext | RepresentationContext
): CrudReadHookContext {
  const metadata = snapshotHookValue(
    "request" in operation ? operation.request?.metadata : "metadata" in operation ? operation.metadata : undefined
  )
  const metadataRequestId = typeof metadata?.requestId === "string"
    ? metadata.requestId
    : undefined
  return {
    tenantId: tenantIdFromContext(context) ?? "",
    requestId: ("request" in operation ? operation.request?.requestId : undefined) ?? metadataRequestId ?? "",
    correlationId: ("request" in operation ? operation.request?.correlationId : undefined) ?? operation?.correlationId ?? "",
    operation: {
      operationId: operation.operationId,
      ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}),
      services: operation.services,
      ...(metadata !== undefined ? { metadata } : {}),
    } satisfies CrudReadHookOperation,
  }
}
/**
 * The authorization decision of a generic CRUD mutation. ABAC is enforced by the authorizer itself, so the
 * handler's authority over its own entity is deliberately row-unconstrained; since 0.5.0 strict mutation
 * authority is the default, that is stated as an explicit unrestricted plan (writes limited to the entity's
 * declared fields) instead of the absence of one. Without a request there is nothing to bind a plan to, and the
 * bare allow then fails closed under strict mode. The same plan constrains the semantic atomic-batch commands of
 * the fallback path, so every provider, D1 included, enforces the writable fields.
 */
export function allowCrudMutation(
  operation: AuthorizationOperationContext,
  entity: { readonly fields: Record<string, unknown> },
): { readonly allowed: true; readonly plan?: AuthorizedExecutionPlan } {
  const request = operation.request
  if (!request) return { allowed: true }
  return {
    allowed: true,
    plan: createUnrestrictedMutationPlan({
      identity: request.identity,
      scope: request.scope,
      writableFields: new Set(Object.keys(entity.fields)),
    }),
  }
}

/** The entity reference of a semantic atomic-batch command: plain data an adapter resolves against its own registry. */
export function semanticEntityRef(entity: {
  readonly name: string
  readonly namespace?: string
  readonly primaryKey?: string
  readonly versionField?: string
  readonly tenantField?: string
  readonly fields: Record<string, unknown>
}): Parameters<typeof insertCommand>[0]["entity"] {
  return {
    name: entity.name,
    ...(entity.namespace !== undefined ? { namespace: entity.namespace } : {}),
    primaryKey: entity.primaryKey ?? "id",
    ...(entity.versionField !== undefined ? { versionField: entity.versionField } : {}),
    ...(entity.tenantField !== undefined ? { tenantField: entity.tenantField } : {}),
    fields: Object.keys(entity.fields),
  }
}

/** Values for a semantic command: an absent field and an undefined one are the same thing to a database default. */
export function definedValues(values: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))
}

export function resolveOperationRequestContext(
  operation: ReadOperationContext | MutationOperationContext | RepresentationContext | PostCommitContext | AtomicBatchPreparationContext
): RequestContext {
  if ("request" in operation && operation.request) return operation.request
  const metadata = "metadata" in operation ? operation.metadata : undefined
  const context = metadata?.requestContext as RequestContext | undefined
  if (!context)
    throw new ConfigurationError(
      "Canonical request context metadata is missing for the CRUD hook context, so the hook cannot be attributed. Fix: run the hook through the framework handler, which builds the request context."
    )
  return context
}

export function normalizeEntityRateLimitSetting(setting: EntityRateLimitSetting): {
  config: RateLimitConfig
  consistency: NonNullable<EntityRateLimitSetting["consistency"]>
  policy?: Pick<RateLimitPolicy, "failureMode">
} {
  const { max, timeWindow, consistency, failureMode, algorithm, cost } = setting
  return {
    config: { max, timeWindow, ...(algorithm!==undefined?{algorithm}:{}), ...(cost!==undefined?{cost}:{}) },
    consistency,
    ...(failureMode !== undefined ? { policy: { failureMode } } : {}),
  }
}

export async function loadExistingRecord<
  TRow extends SelectableRow,
  A,
  B,
  L extends SelectableRow,
  D extends SelectableRow,
>(
  options: CrudOptions<TRow, A, B, L, D>,
  id: string,
  context: RequestContext,
  extraFilter?: PredicateNode
): Promise<TRow | null> {
  const basePersistence = options.createPersistence(context)
  const readPersistence = options.entity.tenantField
    ? withScopedPersistence(context, basePersistence)
    : basePersistence
  const repo = internalRepositoryForDescriptor(readPersistence, options.entity)
  const structural = buildStructuralScope(
    options.entity,
    context,
    options.entityScope
  )
  const scope = extraFilter
    ? structural
      ? Predicate.and(structural, extraFilter)
      : extraFilter
    : structural
  const filter = scope
    ? Predicate.and(Predicate.eq(options.entity.primaryKey ?? "id", id), scope)
    : Predicate.eq(options.entity.primaryKey ?? "id", id)
  if (scope)
    return repo.findOneWhere
      ? repo.findOneWhere(filter)
      : ((await repo.findMany({ filter })).rows[0] ?? null)
  return repo.findById(id)
}
/** A record's id as it is stored. A database may match a request's id that is written differently (an upper-case UUID). */
export function storedRecordId(entity: { readonly primaryKey?: string }, input: { readonly id: string; readonly existing: object }): string {
  const stored = (input.existing as Record<string, unknown>)[entity.primaryKey ?? "id"]
  return typeof stored === "string" || typeof stored === "number" || typeof stored === "bigint" ? String(stored) : input.id
}

/** The signal every generated write sends when the entity opted in: its list, and the record its receipt names. */
export function crudWriteLive(entity: LiveEntityRef, bus: LiveBus): WriteHandlerLive<unknown> {
  const { moduleKey, entity: { name, namespace } } = entity
  const ref: LiveEntityRef = { moduleKey, entity: { name, ...(namespace !== undefined ? { namespace } : {}) } }
  // A key no topic can hold is refused here, when the handlers are built, not at the first write.
  liveEntityMessages({ entity: ref })
  return { bus, changed: ({ resource }) => ({ entity: ref, ...(resource ? { ids: [resource.id] } : {}) }) }
}

export function toAuditObject(value: object): AuditObject {
  return value as AuditObject
}
export function buildScopedCreateRecord<TRow extends SelectableRow>(
  entity: CrudOptions<TRow>["entity"],
  input: { id: string },
  body: AuditObject,
  context: RequestContext,
  entityScope?: CrudOptions<TRow>["entityScope"]
): Partial<TRow> {
  assertEntityScopeContext(entityScope, context)
  return {
    ...body,
    id: input.id,
    // Structural scope columns always come from the trusted execution scope,
    // never from the client body (which is also rejected upstream).
    ...(context.scope.kind === "tenant" && entity.tenantField
      ? { [entity.tenantField]: context.scope.tenantId }
      : {}),
    ...(entityScope?.kind === "application" && context.scope.kind === "application"
      ? { [entityScope.field]: context.scope.applicationKey }
      : {}),
    // Create is the first versioned state. Set it explicitly so the durable
    // idempotency receipt does not depend on a dialect/schema default.
    ...(entity.versionField ? { [entity.versionField]: 1 } : {}),
  } as unknown as Partial<TRow>
}
/**
 * Cache tags shared by reads and invalidations. Tenant tags use the tenant's
 * length-prefixed namespace (unambiguous for any tenant id), which is also what
 * a tenant-scoped atomic batch is allowed to advance. The bare global module
 * tag is reserved for genuinely global (platform/public) shared data.
 */
export function buildScopeCacheTags(tag: string, context: RequestContext): string[] {
  const tags = context.scope.kind === "tenant"
    ? [encodeTenantCacheTag(context.scope.tenantId, tag), encodeTenantCacheTag(context.scope.tenantId, "scope")]
    : [`${tag}:${context.scopeId}`, `scope:${context.scopeId}`, tag]
  // A module tag named "scope" would otherwise repeat the scope tag.
  return [...new Set(tags)]
}

type InvalidationMode = "entity" | "entity+scope"
const selfContainedBundles = new WeakMap<object, Map<string, boolean>>()

/** Whether every condition of every policy in the bundle names only columns of this entity (and is well formed). */
function bundleIsSelfContained(bundle: import("../../server").AbacBundle, moduleKey: string, columns: Readonly<Record<string, unknown>>): boolean {
  const key = `${moduleKey}\u0000${Object.keys(columns).join("\u0000")}`
  let perBundle = selfContainedBundles.get(bundle)
  if (!perBundle) selfContainedBundles.set(bundle, perBundle = new Map())
  const known = perBundle.get(key)
  if (known !== undefined) return known
  let proven = true
  try {
    const names = new Set<string>()
    for (const policy of bundle.policies) if (!collectPredicateFields(policy.compiledConditions, names)) { proven = false; break }
    if (proven) for (const name of names) if (!Object.hasOwn(columns, name)) { proven = false; break }
  } catch {
    // A malformed policy is not provably self-contained.
    proven = false
  }
  perBundle.set(key, proven)
  return proven
}

/**
 * The invalidation an entity's cached reads get. An explicit `cache.invalidation` wins. Otherwise the narrow `"entity"`
 * mode applies only when a cached read provably depends on this entity's own rows, and every other case keeps the
 * tenant-wide scope tag: a route that includes other entities, a `projectResult` or other read hook, a full-text search
 * through an external port, an ABAC bundle with a condition that is malformed or names a field that is not a column of
 * this entity, and anything this check cannot tell. Reads and writes call this with the same bundle, so both sides agree.
 */
export function resolveCacheInvalidation(
  options: Pick<CrudOptions<any, any, any, any, any>, "cache" | "includes" | "crud" | "entity" | "moduleKey">,
  bundle: import("../../server").AbacBundle | null | undefined,
): InvalidationMode {
  if (options.cache.invalidation !== undefined) return options.cache.invalidation
  if (options.includes !== undefined) return "entity+scope"
  const hooks = [options.crud?.list, options.crud?.detail] as Array<Record<string, unknown> | undefined>
  if (hooks.some((hook) => hook !== undefined && Object.values(hook).some((value) => typeof value === "function"))) return "entity+scope"
  if ((options.entity as { searchStrategy?: { kind?: string } }).searchStrategy?.kind === "fullText") return "entity+scope"
  if (bundle && !bundleIsSelfContained(bundle, options.moduleKey, options.entity.fields as Readonly<Record<string, unknown>>)) return "entity+scope"
  return "entity"
}

/**
 * How a read route uses the cache, or `undefined` when it does not: the cache is off, or off for this route. Writes do
 * not ask this. They advance the tags of both routes, because a process of the previous version may still hold answers.
 */
export function routeCacheOf(
  options: Pick<CrudOptions<any, any, any, any, any>, "cache" | "adapterDeps">,
  route: "list" | "detail",
): { readonly ttlMs: number | undefined; readonly lookup: GetOrSetOptions } | undefined {
  const { enabled, maxEntryBytes } = options.cache
  const setting = options.cache[route]
  if (enabled !== true || setting === false) return undefined
  const telemetry = options.adapterDeps.telemetry
  return { ttlMs: setting?.ttlMs, lookup: { ...(maxEntryBytes !== undefined ? { maxEntryBytes } : {}), ...(telemetry !== undefined ? { telemetry } : {}) } }
}

/** Longest row id that gets its own cache tag; a longer id falls back to the entity-wide tags on both sides. */
const MAX_ROW_TAG_ID_BYTES = 128

/** The tags of one entity in one scope, before any finer split. `scopeTag` is the tenant-wide hot tag of the legacy mode. */
function entityCacheTags(tag: string, context: RequestContext): string[] {
  return context.scope.kind === "tenant" ? [encodeTenantCacheTag(context.scope.tenantId, tag)] : [`${tag}:${context.scopeId}`, tag]
}

/** A tag finer than the entity's: the same namespace and ownership, so a tenant batch may still advance it. */
function fineCacheTag(tag: string, suffix: string, context: RequestContext): string {
  return context.scope.kind === "tenant" ? encodeTenantCacheTag(context.scope.tenantId, `${tag}${suffix}`) : `${tag}${suffix}:${context.scopeId}`
}

function rowCacheSuffix(id: unknown): string | undefined {
  if (typeof id !== "string" && typeof id !== "number") return undefined
  // Ids that differ only in case may be one row (a UUID in a URL, a case-insensitive collation), so they share a tag.
  const text = String(id).toLowerCase()
  return new TextEncoder().encode(text).length <= MAX_ROW_TAG_ID_BYTES ? `#row:${text}` : undefined
}

/**
 * The tags a cached read depends on. `"entity+scope"` is the coarse set (`buildScopeCacheTags`) plus the finer tag. `"entity"`
 * keeps the entity's own tags, which anything that writes the entity's table may still advance to retire every read,
 * and adds a list tag or, for a detail read, a row tag, which only CRUD writes advance.
 */
export function buildCrudReadTags(tag: string, context: RequestContext, mode: "entity" | "entity+scope", id?: string): string[] {
  const rowSuffix = id === undefined ? undefined : rowCacheSuffix(id)
  const fine = fineCacheTag(tag, rowSuffix ?? "#list", context)
  // A read in the coarse mode also carries the finer tag: a write whose own check proved the narrow mode advances only
  // that tag, and must still retire this read.
  return mode === "entity+scope" ? [...new Set([...buildScopeCacheTags(tag, context), fine])] : [...entityCacheTags(tag, context), fine]
}

/**
 * The tags a CRUD write advances. A create changes lists only. An update or delete changes the lists and the one row, and
 * advances the entity-wide tags instead when the row has no tag of its own (fail closed: that retires every read).
 */
export function buildCrudInvalidationTags(tag: string, context: RequestContext, mode: "entity" | "entity+scope", id?: unknown): string[] {
  if (mode === "entity+scope") return buildScopeCacheTags(tag, context)
  const list = fineCacheTag(tag, "#list", context)
  if (id === undefined) return [list]
  const rowSuffix = rowCacheSuffix(id)
  return rowSuffix === undefined ? [...entityCacheTags(tag, context), list] : [list, fineCacheTag(tag, rowSuffix, context)]
}

/** Whether the entity's policy asks for a capability check and under which key. */
export function capabilityModeOf(options: Pick<CrudOptions<any, any, any, any, any>, "policy">): { enabled: boolean; key: string | undefined } {
  return options.policy.skipCapabilityCheck === true ? { enabled: false, key: undefined } : options.policy.customCapabilityKey ? { enabled: true, key: options.policy.customCapabilityKey } : { enabled: false, key: undefined }
}

/** The CRUD routes an entity enables. */
export function crudRoutesOf(options: Pick<CrudOptions<any, any, any, any, any>, "routes">): CrudRoutesConfig {
  return { list: options.routes?.list !== false, detail: options.routes?.detail !== false, create: options.routes?.create !== false, update: options.routes?.update !== false, delete: options.routes?.delete !== false }
}

export function createShared<
  TRow extends SelectableRow,
  A,
  B,
  L extends SelectableRow,
  D extends SelectableRow,
>(
  options: CrudOptions<TRow, A, B, L, D>,
  routes: CrudShared<TRow, A, B, L, D>["routes"],
  capabilityMode: CrudShared<TRow, A, B, L, D>["capabilityMode"]
): Pick<
  CrudShared<TRow, A, B, L, D>,
  | "buildReadTags"
  | "enforceReadRateLimit"
  | "enforceReadAccess"
  | "buildReadScope"
  | "resolveReadScopeForContext"
> {
  const deps = options.adapterDeps
  const buildReadTags = (context: RequestContext, id?: string, bundle?: import("../../server").AbacBundle | null) => buildCrudReadTags(options.cache.tag, context, resolveCacheInvalidation(options, bundle), id)
  const enforceReadRateLimit = async (
    route: "list" | "detail",
    config:
      import("@xonava/core/entity").EntityRateLimitSetting | undefined,
    request: Request,
    context: RequestContext
  ) => {
    const anonymous = context.identity.actor.kind === "anonymous"
    // An anonymous read is always limited per client; a route without a limit was refused when it was built, and this is the backstop.
    if (!config) {
      if (anonymous) throw new ConfigurationError(`Public route "${route}" of "${options.moduleKey}" has no rate limit, so anonymous callers would be unlimited. Fix: declare rateLimit.${route} on the entity.`)
      return
    }
    const ip = getRequestIp(request, deps.resolveClientIp, deps.resolveHttpMetadata)
    // With no client identity every anonymous caller would share one bucket: refuse instead of limiting everyone together.
    if (anonymous && ip === "unknown") throw new ForbiddenError("The client could not be identified")
    const key = `${context.scopeId}:${context.identity.actor.id}:${options.moduleKey}:${anonymous ? "public:" : ""}${route}:${ip}`
    const normalized = normalizeEntityRateLimitSetting(config)
    if (normalized.consistency === "atomic" && !options.getRateLimitStore) {
      throw new ConfigurationError("Atomic rate limiting requires an atomic rate-limit store")
    }
    const store: RateLimitStore = normalized.consistency === "atomic"
      ? await options.getRateLimitStore!()
      : new CacheBackedRateLimitStore(await options.getCacheAdapter())
    await enforceRateLimit({ store, key, ...normalized, io: requestIo(context) })
  }
  const enforceReadAccess = async (
    _request: Request | undefined,
    context: RequestContext,
    publicAccess?: PublicReadAccess,
  ) => {
    if (publicAccess !== undefined) {
      // The same module authorization as an authenticated read (entitlements of the resolved scope, ABAC bundle), with the
      // verified bundle of the declared public policies and the action evaluated, so an entity whose policies grant no read is refused.
      if (context.identity.actor.kind !== "anonymous") throw new ConfigurationError("A public read runs only as the anonymous principal, and this caller is not one. Fix: route authenticated callers to the non-public route.")
      authorizeFrameworkModule({ deps, moduleKey: options.moduleKey, action: "read", context, bundle: publicAccess.bundle, evaluateAbacAction: true })
      return publicAccess.bundle
    }
    let abacBundle
    if (
      context.identity.actor.kind !== "anonymous" &&
       !canUseOwnerBypass(deps, options.scope.scope, context)
    ) {
      abacBundle =
        (await deps.resolveAbacBundle({
          moduleKey: options.moduleKey,
          context,
        })) ?? undefined
      if (!abacBundle)
         throw new ForbiddenError("ABAC authorization bundle unavailable")
       assertVerifiedAbacBundle(abacBundle)
    } else if (context.identity.actor.kind === "anonymous" && capabilityMode.enabled)
      throw new ForbiddenError("This operation is not permitted")
    authorizeFrameworkModule({
      deps,
      moduleKey: options.moduleKey,
      action: "read",
      ...(capabilityMode.enabled ? { capabilityKey: capabilityMode.key! } : {}),
      context,
      ...(abacBundle !== undefined ? { bundle: abacBundle } : {}),
      evaluateAbacAction: false,
    })
    return abacBundle
  }
  const buildReadScope = (
    bundle: import("../../server").AbacBundle | undefined
  ) => {
    const scope = bundle
      ? createAbacAuthorizer(bundle).buildActionScope("read")
      : { filter: undefined, cacheScopeKey: undefined }
    return {
      filter: scope.filter,
      ...(scope.cacheScopeKey !== undefined
        ? { cacheScopeKey: scope.cacheScopeKey }
        : {}),
    }
  }
  const resolveReadScopeForContext = async (context: RequestContext) => {
    if (
      context.identity.actor.kind === "anonymous" ||
       canUseOwnerBypass(deps, options.scope.scope, context)
    )
      return { filter: undefined }
     const bundle = await deps.resolveAbacBundle({
         moduleKey: options.moduleKey,
         context,
      })
      if (!bundle) throw new ForbiddenError("ABAC authorization bundle unavailable")
      assertVerifiedAbacBundle(bundle)
      return buildReadScope(bundle)
  }
  return {
    buildReadTags,
    enforceReadRateLimit,
    enforceReadAccess,
    buildReadScope,
    resolveReadScopeForContext,
  }
}

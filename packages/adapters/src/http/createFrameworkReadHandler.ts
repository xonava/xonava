import type { SpanHandle } from "@xonava/core/telemetry"
import { ConfigurationError, createAbacAuthorizer, Predicate, resolveSettings, settingValues, ValidationError, type RequestContext } from "@xonava/core/domain"
import { assertEntitySettingDefaults, CACHE_SETTING_RULES, type CacheSettings } from "@xonava/core/entity"
import { buildBoundedKey, securityCachePartition, securityCacheScope, serializeCacheKeyPart } from "@xonava/core/cache"
import { buildAuditRecord } from "@xonava/core/events"
import { withSchemaGuard } from "@xonava/core/bootstrap"
import { createOperationContext, runOperation, type OperationDefinition } from "@xonava/core/operation"
import { assertReadSourceSelection, reportReadSourceSelection } from "@xonava/core/persistence"
import type { ReadConsistencyDeclaration } from "@xonava/core/query"
import { assertFrameworkAdapterDeps, type AbacBundle } from "../server"
import { applicationCacheService } from "../cache/applicationCacheService"
import { assertContractBinding } from "../openapi/operationRoutes"
import type { RouteContract } from "../openapi/routeContract"
import type { CrudRuntime } from "./crud"
import { crudOptionsFor } from "./crudHandlers/options"
import { applyReadSourceHeaders, resolveRequestedReadConsistency } from "./crudHandlers/readConsistency"
import { writeReadAudit } from "./crudHandlers/readAudit"
import { buildCrudReadTags, buildStructuralScope, capabilityModeOf, createShared, crudRoutesOf, normalizeEntityRateLimitSetting, withScopedPersistence } from "./crudHandlers/shared"
import { isDefinedRead, type DefinedRead, type ReadInput } from "./defineRead"
import { assertSameScope } from "./entityScopeKinds"
import { frameworkJson } from "./handleFrameworkCoreError"
import { observeHttpRequest, operationTracing } from "./httpTelemetry"
import { fingerprintJson } from "./idempotency"
import { compileReadAnswer, type ReturnedEntityAccess } from "./readAnswer"
import { admitRequest } from "./requestAdmission"
import { resolveRequestMetadata } from "./requestBody"
import { frameworkErrorResponse } from "./requestErrorReporter"
import { withRequestScopedAbacBundle } from "./requestScopedAbac"
import { readRouteParams, readRouteQuery } from "./routeRequest"

/** The handler of a custom read. `context.params` holds the path parameters, as the framework adapters pass them. */
export type FrameworkReadHandler = (request: Request, context?: { params?: Promise<unknown> }) => Promise<Response>

/** How the rows of the returned entity are judged: with the entity's own read permission, capability and row scope, as its list route. */
function returnedEntityAccess(read: DefinedRead<any>, runtime: CrudRuntime): (context: RequestContext) => Promise<ReturnedEntityAccess | undefined> {
  if (read.returns === "plain") return () => Promise.resolve(undefined)
  const options = crudOptionsFor(read.returns.entity, runtime, undefined)
  const { enforceReadAccess, buildReadScope } = createShared(options, crudRoutesOf(options), capabilityModeOf(options))
  return async (context) => {
    // Anonymous callers were refused, so there is always a bundle.
    const bundle = await enforceReadAccess(undefined, context) as AbacBundle
    const structural = buildStructuralScope(options.entity, context, options.entityScope)
    const { filter } = buildReadScope(bundle)
    return { bundle, scope: Predicate.and(...[structural, filter].filter((part) => part !== undefined)) }
  }
}

/**
 * Builds the handler of a read declared with `defineRead`, on the same runtime `CRUD()` takes. Every request goes through one fixed
 * order: input, session and scope, permission, rate limit, cache, `load`, field rules, output, audit.
 */
export function createFrameworkReadHandler(runtime: CrudRuntime, read: DefinedRead<any>): FrameworkReadHandler {
  if (!isDefinedRead(read)) throw new ConfigurationError("createFrameworkReadHandler() needs a read made by defineRead(), because a copy or a cast was never checked. Fix: pass the object defineRead() returned.")
  assertFrameworkAdapterDeps(runtime.adapterDeps)
  assertEntitySettingDefaults(runtime.defaults)
  const contract = read.contract as RouteContract
  const { routeKey, moduleKey, returns, cache, audit } = read
  const where = `Read "${contract.operationId}"`
  const bindings = runtime.requestNormalization.routeBindings
  const binding = Object.hasOwn(bindings, routeKey) ? bindings[routeKey] : undefined
  if (binding === undefined) throw new ConfigurationError(`${where} has no route binding "${routeKey}", so no request can reach it. Fix: add a route binding with that key to requestNormalization.routeBindings.`)
  assertContractBinding(contract, binding)
  if (returns !== "plain") assertSameScope(`${where}: returns`, returns.entity, binding)
  for (const entity of cache?.reads ?? []) assertSameScope(`${where}: cache.reads`, entity, binding)
  if (cache && !runtime.getCacheAdapter) throw new ConfigurationError(`${where} declares cache, but the runtime has no getCacheAdapter, so nothing could be stored. Fix: pass getCacheAdapter, or remove cache.`)
  if (audit && !runtime.auditSinkFactory) throw new ConfigurationError(`${where} declares audit, but the runtime has no auditSinkFactory, so no record could be written. Fix: pass auditSinkFactory, or remove audit.`)
  if (read.consistency && !runtime.resolveReadPersistence) throw new ConfigurationError(`${where} declares consistency, but the runtime has no resolveReadPersistence, so nothing could prove how fresh an answer is. Fix: pass resolveReadPersistence, or remove consistency.`)
  const limit = read.rateLimit && normalizeEntityRateLimitSetting(read.rateLimit)
  if (limit?.consistency === "atomic" && !runtime.adapterDeps.getRateLimitStore) throw new ConfigurationError(`${where} declares an atomic rate limit, but the runtime has no rate-limit store, so requests could not be counted. Fix: pass adapterDeps.getRateLimitStore, or use consistency "best-effort".`)

  const cacheSettings: CacheSettings = settingValues(resolveSettings<CacheSettings>(`${where} cache`, CACHE_SETTING_RULES, { runtime: runtime.defaults?.cache, declaration: { ...(cache?.ttlMs === undefined ? {} : { ttlMs: cache.ttlMs }), ...(cache?.maxEntryBytes === undefined ? {} : { maxEntryBytes: cache.maxEntryBytes }) } }))

  const deps = withRequestScopedAbacBundle(runtime.adapterDeps)
  const accessOf = returnedEntityAccess(read, runtime)
  const toAnswer = compileReadAnswer(read)
  const consistencyRoute = read.consistency && { ...read.consistency, fallbackToPrimary: read.consistency.fallbackToPrimary === true }
  const sharedByCallers = cache?.shareAcrossCallers === true
  let declarationHash: Promise<string> | undefined

  type Loaded = ReturnType<typeof toAnswer>
  type OperationInput = { readonly input: ReadInput; readonly access: ReturnedEntityAccess | undefined; readonly bundle: AbacBundle; readonly consistency: ReadConsistencyDeclaration | undefined }

  /** The key an answer is cached under, or `undefined` when it must be read live. */
  const cacheKeyOf = async (context: RequestContext, { input, access, bundle }: OperationInput): Promise<string | undefined> => {
    // The answer depends on the bundle that admitted the read and on the one that ruled its fields. Either may refuse to be cached.
    const partitions = [...new Set([bundle, ...(access ? [access.bundle] : [])])].map((part) => securityCachePartition({
      anonymous: context.identity.actor.kind === "anonymous", securityDigest: part.securityDigest, cacheScopeKey: part.cacheScopeKey, requestDependent: false,
    }))
    if (partitions.some((part) => !part.canCache)) return undefined
    const { actor, subject } = context.identity
    // A new declaration (another output, another entity) never reads what an older one stored.
    declarationHash ??= fingerprintJson({
      output: contract.output.node.kind === "field" ? null : JSON.stringify(contract.output.node), at: returns === "plain" ? null : [returns.entity.moduleKey, returns.entity.entity.name, returns.at],
      reads: cache!.reads.map((entity) => [entity.moduleKey, entity.entity.name]),
    })
    const declaration = await declarationHash
    return buildBoundedKey(
      `read:${moduleKey}:${routeKey}`,
      () => securityCacheScope({ partition: serializeCacheKeyPart(partitions.map((part) => part.partition)), scope: context.scope, scopeId: context.scopeId, cacheScopeKey: bundle.cacheScopeKey }),
      { type: "read", declaration, caller: sharedByCallers ? null : [actor.kind, actor.id, subject.kind, subject.id], params: input.params, query: input.query },
    )
  }

  const handle = async (request: Request, params: Promise<unknown> | undefined, traceParent: SpanHandle | undefined): Promise<Response> => {
    let metadata: ReturnType<typeof resolveRequestMetadata> | undefined
    try {
      metadata = resolveRequestMetadata(request, deps.resolveClientIp, deps.resolveHttpMetadata?.(request))
      const { searchParams } = new URL(request.url)
      // Left out silently, a misspelled filter would answer more than the caller asked for.
      if ([...searchParams.keys()].some((name) => !Object.hasOwn(contract.query, name))) throw new ValidationError("The request has a query parameter this route does not take")
      const rawParams = await params
      const input: ReadInput = { params: readRouteParams(contract, rawParams), query: readRouteQuery(contract, request) }
      const consistency = consistencyRoute && resolveRequestedReadConsistency(searchParams, consistencyRoute)
      const { context, bundle } = await admitRequest({
        deps, normalization: runtime.requestNormalization, routeKey, moduleKey, action: read.action, capabilityKey: read.customCapabilityKey,
        request, metadata,
        pathParameters: Object.fromEntries(Object.keys(contract.params).map((name) => [name, (rawParams as Record<string, string>)[name]!])),
        clearsCache: false,
        getCacheAdapter: runtime.getCacheAdapter,
        rateLimit: limit && { config: limit.config, consistency: limit.consistency, ...limit.policy, ...(read.rateLimit?.key ? { key: read.rateLimit.key } : {}) },
        getRateLimitStore: deps.getRateLimitStore,
        rateLimitName: `custom-read:${moduleKey}:${read.action}:${routeKey}`,
      })
      const operationInput: OperationInput = { input, access: await accessOf(context), bundle, consistency }

      const routed = consistency !== undefined ? await runtime.resolveReadPersistence!({ context, declaration: consistency }) : undefined
      if (routed) assertReadSourceSelection(routed.selection)
      const definition: OperationDefinition<OperationInput, Loaded> = {
        key: binding.operationKey,
        kind: "read",
        // The handler authorizes before this runs, and only the handler invokes it.
        exposure: "internal",
        atomicity: { kind: "standard", mode: "none" },
        execute: async ({ operation, input: given }) => toAnswer(await read.load({
          input: given.input,
          context,
          persistence: operation.persistence,
          signal: operation.signal,
          authorizer: createAbacAuthorizer(given.bundle),
          ...(given.access ? { readScope: given.access.scope } : {}),
          ...(given.consistency !== undefined ? { consistency: given.consistency } : {}),
        }), given.access),
      }
      const load = () => runOperation<OperationInput, Loaded>({
        operation: createOperationContext({
          persistence: withScopedPersistence(context, routed?.persistence ?? runtime.createPersistence(context)),
          runtimeCapabilities: runtime.runtimeCapabilities ?? { deferredExecution: false, cache: false },
          request: context,
          signal: request.signal,
          ...operationTracing(deps, traceParent),
        }),
        definition,
        input: operationInput,
      })
      // A read that asks for a consistency class is never cached: a stored answer cannot prove how fresh it is.
      const cacheKey = cache && consistency === undefined ? await cacheKeyOf(context, operationInput) : undefined
      const { answer, records } = cacheKey === undefined ? await load() : await applicationCacheService(await runtime.getCacheAdapter(), true).getOrSet(
        cacheKey,
        load,
        [...new Set(cache!.reads.flatMap((entity) => buildCrudReadTags((entity.cache as { tag: string }).tag, context, "entity")))],
        cacheSettings.ttlMs,
        { ...(cacheSettings.maxEntryBytes !== undefined ? { maxEntryBytes: cacheSettings.maxEntryBytes } : {}), ...(deps.telemetry ? { telemetry: deps.telemetry } : {}) },
      )
      if (audit) {
        const { requestId, ipAddress, userAgent } = metadata
        await writeReadAudit(deps.telemetry, async () => runtime.auditSinkFactory!(context).write(buildAuditRecord({
          id: crypto.randomUUID(),
          occurredAt: new Date(),
          actor: context.identity.actor,
          action: `${audit.resource}.${routeKey}`,
          resourceType: audit.resource,
          resourceId: "",
          tenantId: context.scope.kind === "tenant" ? context.scope.tenantId : null,
          // The input is a fingerprint, so a record never holds what the caller searched for.
          metadata: { ipAddress, userAgent, requestId, scopeId: context.scopeId, resultCount: records, queryFingerprint: await fingerprintJson(input) },
        })))
      }
      const response = frameworkJson(answer, { status: contract.successStatus })
      response.headers.set("x-request-id", metadata.requestId)
      response.headers.set("x-correlation-id", metadata.correlationId)
      return applyReadSourceHeaders(response, routed && reportReadSourceSelection(routed.selection))
    } catch (error) {
      return frameworkErrorResponse(error, request, metadata)
    }
  }
  const handlers = {
    read: (request: Request, context?: { params?: Promise<unknown> }) => observeHttpRequest(deps, request, binding.routeKey, (traceParent) => handle(request, context?.params, traceParent)),
  }
  const guarded = withSchemaGuard(handlers, runtime.schemaGuard)
  return (request, context) => guarded.read(request, context)
}

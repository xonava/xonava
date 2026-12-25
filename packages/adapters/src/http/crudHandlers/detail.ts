import type { SpanHandle } from "@xonava/core/telemetry"
import { observeHttpRequest, operationTracing } from "../httpTelemetry"
import { buildBoundedKey } from "@xonava/core/cache"
import { applicationCacheService } from "../../cache/applicationCacheService"
import { buildAuditRecord } from "@xonava/core/events"
import { internalRepositoryForDescriptor } from "../../repository/dynamicRepository"
import {
  createOperationContext,
  runOperation,
  type OperationDefinition,
} from "@xonava/core/operation"
import {
  Predicate,
  projectResponseRecord,
  resolveFieldReadOverrides,
  NotFoundError,
} from "@xonava/core/domain"
import { frameworkJson } from "../handleFrameworkCoreError"
import { frameworkErrorResponse } from "../requestErrorReporter"
import { resolveRequestMetadata } from "../requestBody"
import { assertReadSourceSelection, reportReadSourceSelection } from "@xonava/core/persistence"
import type { ReadSourceReport } from "@xonava/core/query"
import { writeReadAudit } from "./readAudit"
import { applyReadSourceHeaders, resolveRequestedReadConsistency } from "./readConsistency"
import { assertPublicReadRoute, isPublicRouteBinding, pickPublicFields, readConsistencyRouteFor, resolvePublicReadAccess } from "./publicRead"
import { attachRequestedIncludes, prepareRequestedIncludes, resolveRequestedIncludes } from "./includes"
import { listCacheScope } from "./list"
import type { CrudShared, SelectableRow } from "./types"
import {
  buildStructuralScope,
  deriveSecurityCachePartition,
  getRequestIp,
  assertCrudRouteBinding,
  normalizeCrudRequest,
  routeCacheOf,
  toCrudReadContext,
  withScopedPersistence,
} from "./shared"


export function createDetailHandler<
  TRow extends SelectableRow,
  A,
  B,
  L extends SelectableRow,
  D extends SelectableRow,
>(shared: CrudShared<TRow, A, B, L, D>) {
  const { options, entity } = shared
  if (shared.routes.detail) assertCrudRouteBinding(options.requestNormalization, "detail", options.moduleKey, { publicRead: options.publicRead?.detail !== undefined })
  // A route compiled public runs as the anonymous principal under the entity's declared public policies and projection.
  const publicRoute = shared.routes.detail && isPublicRouteBinding(options.requestNormalization, "detail")
  if (publicRoute) assertPublicReadRoute(options, "detail")
  const consistencyRoute = readConsistencyRouteFor(options.readConsistency, "detail", publicRoute)
  const handle = async (request: Request,
    params: Record<string, string>, traceParent: SpanHandle | undefined): Promise<Response> => {
    let requestMetadata: ReturnType<typeof resolveRequestMetadata> | undefined
    try {
      if (!shared.routes.detail)
        return frameworkJson({ error: "Method Not Allowed" }, { status: 405 })
      requestMetadata = resolveRequestMetadata(request, shared.deps.resolveClientIp, shared.deps.resolveHttpMetadata?.(request))
      const { id } = (
        options.validation?.idParams ??
        (await import("./types")).defaultIdParams
      ).parse(params) as { id: string }
      // Validated before anything is read: a path outside the allowlist or over the include budget fails the request.
      const includePlan = resolveRequestedIncludes(options.includes, "detail", new URL(request.url).searchParams.getAll("include"))
      const declaredConsistency = resolveRequestedReadConsistency(new URL(request.url).searchParams, consistencyRoute)
      const requestContext = await normalizeCrudRequest({
        request,
        routeKey: "detail",
        normalization: options.requestNormalization,
        expectPublic: publicRoute,
        requestId: requestMetadata.requestId,
        correlationId: requestMetadata.correlationId,
        pathParameters: { id },
        metadata: { requestId: requestMetadata.requestId, ipAddress: requestMetadata.ipAddress, userAgent: requestMetadata.userAgent },
      })
      const publicAccess = publicRoute ? await resolvePublicReadAccess(options, "detail") : undefined
      const abacBundle = await shared.enforceReadAccess(request, requestContext, publicAccess)
      const readScope = shared.buildReadScope(abacBundle)
      await shared.enforceReadRateLimit(
        "detail",
        options.rateLimit?.detail,
        request,
        requestContext
      )
      const basePersistence = options.createPersistence(requestContext)
      // A read that declares a class is routed to the source that proves it, when the application configured a router; the
      // selection must be one core issued.
      const routed = declaredConsistency !== undefined && options.resolveReadPersistence
        ? await options.resolveReadPersistence({ context: requestContext, declaration: declaredConsistency })
        : undefined
      if (routed) assertReadSourceSelection(routed.selection)
      const readPersistence = routed?.persistence ?? basePersistence
      // Every included entity is authorized by its own read policy before the root is read, and is read through the same
      // persistence and under the same declared class as the root, so the whole response comes from one source.
      const includes = includePlan ? await prepareRequestedIncludes({ config: options.includes!, plan: includePlan, request, context: requestContext, persistence: readPersistence, publicRoute, ...(declaredConsistency !== undefined ? { consistency: declaredConsistency } : {}) }) : undefined
      const persistence = entity.tenantField
        ? withScopedPersistence(requestContext, readPersistence)
        : readPersistence
      let readReport: ReadSourceReport | undefined = routed ? reportReadSourceSelection(routed.selection) : undefined

      const readEnvironment = createOperationContext({
        persistence,
        runtimeCapabilities: shared.writeRuntimeCapabilities,
        request: requestContext,
        signal: request.signal,
        ...operationTracing(shared.deps, traceParent),
      })

      const structural = buildStructuralScope(
        entity,
        requestContext,
        options.entityScope
      )
      const filter = readScope.filter
        ? structural
          ? Predicate.and(structural, readScope.filter)
          : readScope.filter
        : structural

      const definition: OperationDefinition<{ id: string }, SelectableRow> = {
        key: `${options.moduleKey}.detail`,
        kind: "read",
        // The handler authorizes (enforceReadAccess) before this runs, and it is invoked only by the handler: never bound to a route.
        exposure: "internal",
        atomicity: { kind: "standard", mode: "none" },
        execute: async ({ operation, input }) => {
          const repo = internalRepositoryForDescriptor(operation.persistence, entity)
          // A declared class travels with `findMany`, the only read that takes one.
          const scoped = filter ? Predicate.and(Predicate.eq(entity.primaryKey ?? "id", input.id), filter) : undefined
          let row: SelectableRow | null
          if (declaredConsistency !== undefined) {
            const page = await repo.findMany({
              filter: scoped ?? Predicate.eq(entity.primaryKey ?? "id", input.id),
              consistency: declaredConsistency,
              pagination: { kind: "offset", page: 1, pageSize: 1 },
            })
            if (!routed) readReport = page.readSource
            row = page.rows[0] ?? null
          } else {
            row = scoped
              ? repo.findOneWhere
                ? await repo.findOneWhere(scoped)
                : ((await repo.findMany({ filter: scoped })).rows[0] ?? null)
              : await repo.findById(input.id)
          }
          if (!row) throw new NotFoundError(`${entity.name} not found`)
          return row
        },
        after: async ({ operation, input: _input, result }) => {
          const durableRow = result
          const overrides = abacBundle
            ? resolveFieldReadOverrides({ policies: abacBundle.policies, moduleKey: options.moduleKey, record: durableRow })
            : undefined
          const projectedRow = projectResponseRecord({ entity, record: durableRow, ...(overrides ? { overrides } : {}) })
            const enriched = options.crud?.detail?.projectResult
              ? await options.crud.detail.projectResult({
                row: projectedRow as unknown as TRow,
                 context: toCrudReadContext(requestContext, operation),
              })
            : projectedRow
          const final = projectResponseRecord({
            entity,
            record: enriched,
            ...(overrides ? { overrides } : {}),
          })
          // A public route returns the declared projection and nothing else.
          return publicAccess ? pickPublicFields(final, publicAccess) : final
        },
      }

      const resolveDetail = () =>
        runOperation<{ id: string }, SelectableRow>({
          operation: readEnvironment,
          definition,
          input: { id },
        })
      const cachePartition = deriveSecurityCachePartition({
        bundle: abacBundle,
        context: requestContext,
        cacheScopeKey: readScope.cacheScopeKey,
          hasRepresentationHook: typeof options.crud?.detail?.projectResult === "function",
        deps: options.adapterDeps,
        scope: options.scope.scope,
        publicPartition: publicAccess?.partition,
      })
      // A read that declares a class is never served from the cache: a cached row cannot prove its freshness or say what served it.
      const routeCache = routeCacheOf(options, "detail")
      const useCache =
        routeCache !== undefined && cachePartition.canCache && declaredConsistency === undefined
      // A query too long for a literal key is keyed by its digest; one that cannot be keyed at all is served uncached.
      const cacheKey = useCache
        ? buildBoundedKey(
            options.cache.keyPrefix,
            () => listCacheScope({ partition: cachePartition.partition, scope: requestContext.scope, scopeId: requestContext.scopeId, cacheScopeKey: readScope.cacheScopeKey }),
            { type: "detail", id }
          )
        : undefined
      const result =
        cacheKey !== undefined
          ? await applicationCacheService(await options.getCacheAdapter(), Boolean(abacBundle)).getOrSet(
              cacheKey,
              resolveDetail,
              shared.buildReadTags(requestContext, id, abacBundle),
              routeCache?.ttlMs,
              routeCache?.lookup
            )
          : await resolveDetail()
      if (
        result &&
        options.audit?.readAudit &&
        options.auditSinkFactory &&
        requestContext.identity.actor.kind !== "anonymous"
      )
        await writeReadAudit(shared.deps.telemetry, () => options.auditSinkFactory!(requestContext).write(
          buildAuditRecord({
            id: crypto.randomUUID(),
            occurredAt: new Date(),
            actor: requestContext.identity.actor,
            action: `${options.audit!.resource}.read`,
            resourceType: options.audit!.resource,
            resourceId: id,
            tenantId: requestContext.scope.kind === "tenant" ? requestContext.scope.tenantId : null,
            metadata: {
              ipAddress: getRequestIp(request, shared.deps.resolveClientIp, shared.deps.resolveHttpMetadata),
              userAgent: requestMetadata!.userAgent,
              scopeId: requestContext.scopeId,
            },
          })
        ))
      // Included rows are never cached with the root: they depend on other entities' policies and data.
      const body = includes
        ? (await attachRequestedIncludes({ shared, prepared: includes.prepared, reader: includes.reader, request, context: requestContext, rows: [result] }))[0]
        : result
      return applyReadSourceHeaders(withReadMetadata(frameworkJson(body), requestMetadata), readReport)
    } catch (error) {
      return frameworkErrorResponse(error, request, requestMetadata)
    }
  }
  return (request: Request,
    params: Record<string, string>) => observeHttpRequest(shared.deps, request, options.requestNormalization.routeBindings.detail?.routeKey ?? `${options.moduleKey}.detail`, (traceParent) => handle(request, params, traceParent))
}

function withReadMetadata(
  response: Response,
  metadata: ReturnType<typeof resolveRequestMetadata> | undefined
): Response {
  if (!metadata) return response
  response.headers.set("x-request-id", metadata.requestId)
  if (metadata.correlationId)
    response.headers.set("x-correlation-id", metadata.correlationId)
  return response
}

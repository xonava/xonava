import type { SpanHandle } from "@xonava/core/telemetry"
import { observeHttpRequest, operationTracing } from "../httpTelemetry"
import { buildBoundedKey, serializeCacheKeyPart } from "@xonava/core/cache"
import { applicationCacheService } from "../../cache/applicationCacheService"
import { buildAuditRecord } from "@xonava/core/events"
import { internalRepositoryForDescriptor } from "../../repository/dynamicRepository"
import {
  createOperationContext,
  runOperation,
  type OperationDefinition,
} from "@xonava/core/operation"
import {
  ConfigurationError,
  ForbiddenError,
  ValidationError,
  Predicate,
  markTrustedPredicate,
  projectResponseRecord,
  resolveFieldQueryDenials,
  resolveFieldReadOverrides,
  type PredicateNode,
} from "@xonava/core/domain"
import { DEFAULT_MAX_QUERY_JSON_BYTES, filtersToPredicate, parseSortString, searchTextOf, type FullTextMatches } from "../filterInterop"
import { fingerprintJson } from "../idempotency"
import { parseUniqueQueryParameters, resolveRequestMetadata } from "../requestBody"
import { frameworkJson } from "../handleFrameworkCoreError"
import { frameworkErrorResponse } from "../requestErrorReporter"
import { assertDurablePredicate, assertReadSourceSelection, reportReadSourceSelection } from "@xonava/core/persistence"
import { validateSearchRequest, validateSearchResult, type ReadSourceReport } from "@xonava/core/query"
import { applyReadSourceHeaders, READ_CONSISTENCY_PARAMETER, READ_MAX_LAG_PARAMETER, resolveRequestedReadConsistency } from "./readConsistency"
import { assertPublicReadRoute, isPublicRouteBinding, pickPublicFields, readConsistencyRouteFor, resolvePublicReadAccess } from "./publicRead"
import { resolveListAbacProjection } from "./listAbacProjection"
import { attachRequestedIncludes, prepareRequestedIncludes, resolveRequestedIncludes } from "./includes"
import { assertOffsetDepth, boundedCounter, effectiveTotalMode, parseRequestedTotal, planListTotals, resolveListTotals, settleListTotals, TOTAL_PARAMETER } from "./listTotals"
import { defaultListQuerySchema, type CrudOptions, type CrudShared, type ReadQuery, type SelectableRow } from "./types"
import { assertCursorBinding, assertStableCursorSort, compileQueryBudget, decodeCursor, encodeCursor, validateQueryPlan, type CursorPageInfo, type CursorPayloadV1, type ProjectionSpec } from "@xonava/core/query"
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


type ListReadResult<TRow> = {
  rows: TRow[]
  /** Offset pages with a total; cursor pages and `total: "none"` pages report `pageInfo.hasNextPage`/`hasPreviousPage` and never a total. */
  rowCount?: number
  /** A bounded total: `true` when more rows matched than `rowCount` counted. */
  rowCountCapped?: boolean
  page: number
  pageSize: number
  pageInfo?: CursorPageInfo | OffsetPageInfo
}

/** The paging state of an offset page that read no total: whether a page exists on either side. */
type OffsetPageInfo = { kind: "offset"; hasNextPage: boolean; hasPreviousPage: boolean }

function parseProjection(raw: string | undefined): ProjectionSpec | undefined {
  if (!raw) return undefined
  const fields = raw.split(",").map(field => field.trim())
  if (fields.some(field => !field) || new Set(fields).size !== fields.length) throw new ValidationError("fields must be a comma-separated list of unique field names")
  return { fields }
}

function applyProjection(row: SelectableRow, projection: ProjectionSpec | undefined): SelectableRow {
  if (!projection) return row
  return Object.fromEntries(projection.fields.filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]]))
}

/** The sort fields of a resolved sort; undefined when the sort is invalid (the read then reports its own error and a full read is kept). */
function safeSortFields(resolve: () => { field: string }[] | undefined): string[] | undefined {
  try { return (resolve() ?? []).map((item) => item.field) } catch { return undefined }
}

const STALE_CURSOR_MESSAGE = "Cursor is no longer valid; restart from the first page"

/** A cursor that cannot be used for this request; answered as a 400 with a restart hint. */
class StaleCursorError extends ValidationError {
  constructor(cause: unknown) {
    super(STALE_CURSOR_MESSAGE, cause)
  }
}

/**
 * The scope segment of a list cache key: security partition, request scope and
 * read-scope key. Encoded as a canonical cache key part (a JSON array), so it is
 * injective even when tenant ids, partitions or scope keys contain ":" — the
 * former `${partition}:${tenantId}:${cacheScopeKey}` concatenation let tenant
 * "a" with scope key "a:a" share a key with tenant "a:a:a" with scope key "a".
 * An absent scope key (null) is distinct from every string, including "global".
 */
export function listCacheScope(args: { partition: string; scope: { kind: string; tenantId?: string }; scopeId: string; cacheScopeKey?: string | undefined }): string {
  const owner = args.scope.kind === "tenant" ? ["tenant", args.scope.tenantId ?? null] : ["scope", args.scopeId]
  return serializeCacheKeyPart(["list-scope:v2", args.partition, ...owner, args.cacheScopeKey ?? null])
}

export function assertHttpPaginationParameters(raw: Record<string, unknown>, strategy: "offset" | "cursor", refuseOffsetParameters = false): void {
  const hasCursor = raw.cursor !== undefined || raw.before !== undefined || raw.limit !== undefined
  if (raw.cursor !== undefined && raw.before !== undefined) throw new ValidationError("cursor and before cannot be combined")
  if (hasCursor && strategy !== "cursor") throw new ValidationError("cursor parameters are not enabled for this route")
  if (strategy === "cursor" && refuseOffsetParameters && (raw.page !== undefined || raw.pageSize !== undefined)) {
    throw new ValidationError("page and pageSize are not accepted by a cursor-paginated list: its rows are reached by cursor, never by offset, so a deep page cannot be scanned. Fix: use limit with cursor or before from the previous page's pageInfo.")
  }
  if (strategy === "cursor" && hasCursor && (raw.page !== undefined || raw.pageSize !== undefined)) throw new ValidationError("cursor and offset pagination parameters cannot be combined")
}

export function createListHandler<
  TRow extends SelectableRow,
  A,
  B,
  L extends SelectableRow,
  D extends SelectableRow,
>(shared: CrudShared<TRow, A, B, L, D>) {
  const { options, entity } = shared
  if (shared.routes.list) assertCrudRouteBinding(options.requestNormalization, "list", options.moduleKey, { publicRead: options.publicRead?.list !== undefined })
  // A route compiled public runs as the anonymous principal under the entity's declared public policies, projection and limits.
  const publicRoute = shared.routes.list && isPublicRouteBinding(options.requestNormalization, "list")
  if (publicRoute) assertPublicReadRoute(options, "list")
  // The tightest of the entity's limits and the public ones; an anonymous caller has no looser budget.
  const publicLimits = publicRoute ? options.publicRead!.list!.limits : undefined
  const queryLimits: CrudOptions<TRow, A, B, L, D>["queryLimits"] = publicLimits === undefined ? options.queryLimits : {
    ...options.queryLimits,
    maxOffset: Math.min(options.queryLimits?.maxOffset ?? publicLimits.maxOffset, publicLimits.maxOffset),
    maxPredicateNodes: Math.min(options.queryLimits?.maxPredicateNodes ?? publicLimits.maxPredicateNodes, publicLimits.maxPredicateNodes),
    maxSortFields: Math.min(options.queryLimits?.maxSortFields ?? publicLimits.maxSortFields, publicLimits.maxSortFields),
  }
  const cursorTtlMs = options.pagination?.strategy === "cursor" ? options.pagination.cursorTtlMs : undefined
  if (cursorTtlMs !== undefined && !(Number.isSafeInteger(cursorTtlMs) && cursorTtlMs > 0))
    throw new ConfigurationError(`cursorTtlMs for ${options.moduleKey}.list must be a positive safe integer (milliseconds)`)
  // Query limits also carry pagination, count, search-fanout and JSON byte
  // limits, which are enforced separately below; the strict plan budget is
  // compiled once from the budget keys only.
  const queryBudget = compileQueryBudget(queryLimits)
  // A full-text list asks its SearchPort for the matching keys and reads only those rows, under the same structural, ABAC and
  // caller predicates as any list. The keys travel as one `in` list, so the port may never return more than the plan allows.
  const searchPort = options.searchStrategy?.kind === "fullText" ? options.searchPort : undefined
  if (options.searchStrategy?.kind === "fullText") {
    if (searchPort === undefined || searchPort.capability.portKey !== options.searchStrategy.portKey) {
      throw new ConfigurationError(`The list of ${options.moduleKey} uses fullText search but no SearchPort "${options.searchStrategy.portKey}" is bound. Fix: pass it in CRUD() runtime searchPorts.`)
    }
    if (searchPort.capability.maxResults > queryBudget.maxInValues) {
      throw new ConfigurationError(`SearchPort "${searchPort.capability.portKey}" may return ${searchPort.capability.maxResults} keys but one list plan allows ${queryBudget.maxInValues} values in a list. Fix: lower the port's maxResults, or raise queryLimits.maxInValues of the entity.`)
    }
  }
  const totals = resolveListTotals(options.pagination?.strategy === "offset" ? options.pagination : undefined, queryLimits?.maxOffset)
  const consistencyRoute = readConsistencyRouteFor(options.readConsistency, "list", publicRoute)
  let routeHashOfHandler: Promise<string> | undefined
  const handle = async (request: Request, traceParent: SpanHandle | undefined): Promise<Response> => {
    let requestMetadata: ReturnType<typeof resolveRequestMetadata> | undefined
    try {
      if (!shared.routes.list)
        return frameworkJson({ error: "Method Not Allowed" }, { status: 405 })
      requestMetadata = resolveRequestMetadata(request, shared.deps.resolveClientIp, shared.deps.resolveHttpMetadata?.(request))
      const requestContext = await normalizeCrudRequest({
        request,
        routeKey: "list",
        normalization: options.requestNormalization,
        expectPublic: publicRoute,
        requestId: requestMetadata.requestId,
        correlationId: requestMetadata.correlationId,
        metadata: { requestId: requestMetadata.requestId, ipAddress: requestMetadata.ipAddress, userAgent: requestMetadata.userAgent },
      })
      const publicAccess = publicRoute ? await resolvePublicReadAccess(options, "list") : undefined
      const abacBundle = await shared.enforceReadAccess(request, requestContext, publicAccess)
      const readScope = shared.buildReadScope(abacBundle)
      await shared.enforceReadRateLimit(
        "list",
        options.rateLimit?.list,
        request,
        requestContext
      )
      // Field-level query gating: caller filter/search/sort must never touch
      // fields ABAC masks or omits from responses, or those values could be
      // probed via query predicates, search substrings, sort order, and
      // row-count inference. The effective allowlists are the entity-declared
      // lists minus the ABAC query denials.
      const entityFields = entity.fields ?? {}
      const queryDenials = abacBundle
        ? resolveFieldQueryDenials({
            policies: abacBundle.policies,
            moduleKey: options.moduleKey,
            // Every field a caller could reference: fields outside a read
            // allowlist are only denied when they are listed here.
            fields: [...new Set([...Object.keys(abacBundle.fieldCatalog ?? {}), ...Object.keys(entityFields)])],
          })
        : undefined
      const isEntityField = (field: string) => Object.hasOwn(entityFields, field)
      // An undeclared allowlist means NO caller-controlled field is allowed.
      // Every allowlist is intersected with the entity's own declared fields
      // (own-property check) so tenant/version/undeclared columns and
      // prototype keys can never reach a predicate, sort, or column lookup.
      const effectiveAllowlist = (declared: readonly string[] | undefined, denied: readonly string[] | undefined) =>
        [...new Set(declared ?? [])].filter((field) => isEntityField(field) && !(denied ?? []).includes(field))
      // A public route never lets a caller reach past its projection: a field outside it cannot be filtered, searched, sorted by
      // or asked for, so no query can probe it (the order, the count and the cursor of a page only ever depend on projected fields).
      const outsideProjection = (field: string) => publicAccess !== undefined && !publicAccess.fieldSet.has(field)
      const effectiveFilterableColumns = effectiveAllowlist(options.filterableColumns, queryDenials?.filter).filter((field) => !outsideProjection(field))
      const effectiveSearchableColumns = effectiveAllowlist(options.searchableColumns, queryDenials?.search).filter((field) => !outsideProjection(field))
      const effectiveSortableColumns = effectiveAllowlist(options.sortableColumns, queryDenials?.sort).filter((field) => !outsideProjection(field))
      const defaultSortFields = (shared.resolveDefaultSort() ?? []).map((item) => item.field)
      const resolveSort = (sorting: string | undefined) =>
        parseSortString(sorting, {
          allowedFields: effectiveSortableColumns,
          ...(queryLimits?.maxSortJsonBytes !== undefined ? { maxBytes: queryLimits.maxSortJsonBytes } : {}),
        }) ?? shared.resolveDefaultSort()
      // Set once the query is final, before the cache key is built: the columns a pushed-down read fetches (undefined: a full read).
      let abacReadSet: readonly string[] | undefined
      const rawQuery = parseUniqueQueryParameters(request)
      // `include` is not a list-query field: it is read here, validated against the route's allowlist, and kept out of
      // the (possibly strict) list-query schema.
      const includePlan = resolveRequestedIncludes(options.includes, "list", Object.hasOwn(rawQuery, "include") ? [rawQuery.include!] : [])
      delete rawQuery.include
      // `consistency` and `maxLagMs` are resolved against the route's policy, then kept out of the (possibly strict) list-query schema.
      const declaredConsistency = resolveRequestedReadConsistency(new URL(request.url).searchParams, consistencyRoute)
      delete rawQuery[READ_CONSISTENCY_PARAMETER]
      delete rawQuery[READ_MAX_LAG_PARAMETER]
      // `total` lets a request lower the cost of its own page; it is read here and kept out of the (possibly strict) list-query schema.
      const requestedTotal = parseRequestedTotal(rawQuery[TOTAL_PARAMETER])
      delete rawQuery[TOTAL_PARAMETER]
      const totalMode = effectiveTotalMode(totals.mode, requestedTotal)
      const listQuerySchema = options.validation?.listQuery ?? defaultListQuerySchema
      const parsed = listQuerySchema.parse(rawQuery) as Partial<ReadQuery>
      assertHttpPaginationParameters(rawQuery, options.pagination?.strategy ?? "offset", options.pagination?.strategy === "cursor" && options.pagination.refuseOffsetParameters === true)
      const query: ReadQuery = {
        page: parsed.page ?? 1,
        pageSize: parsed.pageSize ?? Math.min(10, publicLimits?.maxPageSize ?? 10),
        ...(parsed.sorting !== undefined ? { sorting: parsed.sorting } : {}),
        ...(parsed.filters !== undefined ? { filters: parsed.filters } : {}),
        ...(parsed.cursor !== undefined ? { cursor: parsed.cursor } : {}),
        ...(parsed.before !== undefined ? { before: parsed.before } : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        ...(parsed.fields !== undefined ? { fields: parsed.fields } : {}),
        ...(declaredConsistency !== undefined ? { consistency: declaredConsistency } : {}),
      }
      // An anonymous caller never asks for more than the route allows, whichever parameter names the size.
      if (publicLimits !== undefined && (query.pageSize > publicLimits.maxPageSize || (query.limit ?? 0) > publicLimits.maxPageSize)) {
        throw new ValidationError(`page size exceeds the configured maximum of ${publicLimits.maxPageSize}`)
      }
      if (includePlan && query.fields !== undefined) {
        // A relation is keyed by a field of this row; a projection that drops the key would silently drop the relation.
        const projected = new Set(query.fields.split(",").map((field) => field.trim()))
        const missing = includePlan.nodes.filter((node) => !projected.has(node.localKey))
        if (missing.length > 0) throw new ValidationError("fields must contain the key field of every included relation")
      }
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

      const definition: OperationDefinition<
        { query: ReadQuery },
        ListReadResult<SelectableRow>
      > = {
        key: `${options.moduleKey}.list`,
        kind: "read",
        // The handler authorizes (enforceReadAccess) before this runs, and it is invoked only by the handler: never bound to a route.
        exposure: "internal",
        atomicity: { kind: "standard", mode: "none" },
        execute: async ({ operation, input }) => {
          // Mandatory scopes (structural + ABAC read scope) are trusted: they
          // are conjoined flat with the caller's filter so validateQueryPlan
          // charges only the caller's own predicate to the query budget.
          const structural = buildStructuralScope(
            entity,
            requestContext,
            options.entityScope
          )
          const mandatory: PredicateNode[] = [
            ...(structural ? [markTrustedPredicate(structural)] : []),
            ...(readScope.filter ? [readScope.filter] : []),
          ]
          let search: PredicateNode | undefined
          if (input.query.filters) {
            let fullText: FullTextMatches | undefined
            if (searchPort !== undefined) {
              const text = searchTextOf(input.query.filters, effectiveSearchableColumns, queryLimits, options.searchStrategy)
              // Only the columns this caller may search reach the provider; a denied column is never matched.
              const searchRequest = { scope: requestContext.scope, text: text ?? "", fields: effectiveSearchableColumns, limit: searchPort.capability.maxResults, consistency: "strong" as const, signal: request.signal }
              if (text !== undefined) {
                validateSearchRequest(searchPort.capability, searchRequest)
                const result = validateSearchResult(searchPort.capability, searchRequest, await searchPort.search(searchRequest))
                fullText = { idField: entity.primaryKey ?? "id", ids: result.hits.map((hit) => hit.id) }
              }
            }
            search = filtersToPredicate(
              input.query.filters,
              effectiveSearchableColumns,
              effectiveFilterableColumns,
              options.filterFieldMeta,
              queryLimits,
              options.searchStrategy,
              fullText,
            )
            // A comparison the codec of a field does not preserve is the caller's to correct here: its entity declaration is fine.
            try { assertDurablePredicate(entity, search) } catch (error) { throw error instanceof ConfigurationError ? new ValidationError(error.message) : error }
          }
          const conjuncts = [...mandatory, ...(search ? [search] : [])]
          const filter: PredicateNode | undefined = conjuncts.length > 1 ? Predicate.and(...conjuncts) : conjuncts[0]
          const sort = resolveSort(input.query.sorting)
          const cursorConfig = options.pagination?.strategy === "cursor" ? options.pagination : undefined
          let cursorPayload: CursorPayloadV1 | undefined
          let cursorBindings: Pick<CursorPayloadV1, "routeHash" | "queryHash" | "scopeHash" | "sortHash"> | undefined
          let cursorExpiry: { expiresAt: number } | undefined
          let cursorNow: number | undefined
          if (cursorConfig) {
            if (!sort) throw new ValidationError("cursor pagination requires a configured stable sort")
            if (sort.some(item => !isEntityField(item.field) || (!effectiveSortableColumns.includes(item.field) && !defaultSortFields.includes(item.field)))) throw new ValidationError("cursor sort contains a non-queryable field")
            assertStableCursorSort(sort, cursorConfig.uniqueFields, cursorConfig.nullableFields)
            // Bind everything that changes which rows a page contains or how they
            // are shaped, so a cursor cannot be replayed against another entity
            // (same module, other name or persistence namespace), search/filter,
            // projection, consistency mode or security context. A public route adds its exposure to the route binding,
            // so a cursor of an authenticated route of the entity is never valid on the public one, and the other way round
            // (an authenticated route keeps the binding it always had, so the cursors it issued stay valid).
            // The four digests do not depend on each other; the route one depends only on the handler, so it is computed once.
            const [routeHash, queryHash, scopeHash, sortHash] = await Promise.all([
              (routeHashOfHandler ??= fingerprintJson({ moduleKey: options.moduleKey, entity: { name: entity.name, namespace: entity.namespace ?? null }, route: "list", ...(publicRoute ? { exposure: "public" } : {}) })),
              // Bound to the class, not the bound: a client may keep paging while it changes `maxLagMs`.
              fingerprintJson({ filters: input.query.filters ?? null, fields: input.query.fields ?? null, consistency: typeof input.query.consistency === "object" ? input.query.consistency.class : input.query.consistency ?? null }),
              fingerprintJson({ scopeId: requestContext.scopeId, cacheScopeKey: readScope.cacheScopeKey ?? null, securityDigest: abacBundle?.securityDigest ?? null }),
              fingerprintJson(sort),
            ])
            cursorBindings = { routeHash, queryHash, scopeHash, sortHash }
            // Opt-in expiry: one clock read per request sets both the expiry on
            // issued cursors and the reference time used when decoding them.
            if (cursorConfig.cursorTtlMs !== undefined) {
              cursorNow = Date.now()
              cursorExpiry = { expiresAt: cursorNow + cursorConfig.cursorTtlMs }
            }
            const opaque = input.query.cursor ?? input.query.before
            if (opaque) {
              try {
                cursorPayload = await decodeCursor(opaque, cursorConfig.integrity, cursorConfig.maxCursorBytes, cursorNow === undefined ? undefined : { now: cursorNow })
                // With a TTL configured, a cursor issued before it was enabled carries no expiry and would never lapse.
                if (cursorNow !== undefined && cursorPayload.expiresAt === undefined) throw new ValidationError("cursor has no expiry")
                assertCursorBinding(cursorPayload, cursorBindings)
              } catch (error) {
                // Malformed, tampered, expired, signed by a retired key, or bound to
                // another entity/query/scope (including every cursor issued before
                // the bindings changed): the client can only start over.
                if (error instanceof ValidationError) throw new StaleCursorError(error)
                throw error
              }
              if (cursorPayload.direction !== (input.query.before ? "before" : "after")) throw new ValidationError("cursor direction does not match the request parameter")
            }
          }
          const requestedProjection = parseProjection(input.query.fields)
          validateQueryPlan({ ...(filter ? { filter } : {}), ...(sort ? { sort } : {}), ...(requestedProjection ? { projection: requestedProjection } : {}), ...(input.query.consistency ? { consistency: input.query.consistency } : {}) }, queryBudget)
          if (requestedProjection && requestedProjection.fields.some(field => !isEntityField(field) || outsideProjection(field) || queryDenials?.filter.includes(field) || queryDenials?.search.includes(field) || queryDenials?.sort.includes(field))) throw new ValidationError("projection contains a forbidden, hidden, or non-queryable field")
          const repositoryProjection = requestedProjection && !abacBundle && typeof options.crud?.list?.projectResult !== "function"
            ? { fields: [...new Set([...requestedProjection.fields, ...(cursorConfig ? (sort ?? []).map(item => item.field) : [])])] }
            : abacReadSet ? { fields: [...abacReadSet] } : undefined
          const listRepository = internalRepositoryForDescriptor(operation.persistence, entity)
          const maxCount = queryLimits?.maxCount
          const totalsArgs = { mode: totalMode, cap: totals.cap, maxCount, offsetPage: !cursorConfig }
          const totalsPlan = planListTotals(totalsArgs)
          // One bounded count at most: the total of a bounded or exact list, the `maxCount` guard and the total share it.
          // It counts the caller's filter only (never a cursor position), so the limits mean the same on every page.
          const countRows = totalsPlan.countLimit === undefined ? undefined : boundedCounter(listRepository, entity.name)
          const counted = countRows && (() => countRows(filter, totalsPlan.countLimit!))
          const readPage = () => listRepository.findMany({
            ...(filter ? { filter } : {}),
            ...(sort ? { sort } : {}),
            ...(repositoryProjection ? { projection: repositoryProjection } : {}),
            ...(input.query.consistency ? { consistency: input.query.consistency } : {}),
            pagination: cursorConfig
              ? { kind: "cursor", direction: cursorPayload?.direction ?? "after", ...(cursorPayload ? { values: cursorPayload.values } : {}), limit: input.query.limit ?? input.query.pageSize }
              : { kind: "offset", page: input.query.page, pageSize: input.query.pageSize, ...(totalsPlan.repositoryTotal ? { includeTotal: true } : {}), ...(totalsPlan.probeNextPage ? { probeNextPage: true } : {}) },
          })
          let matching: number | undefined
          let raw: Awaited<ReturnType<typeof readPage>>
          if (counted && maxCount !== undefined) {
            // The guard comes first: an oversized result is refused without running the page query.
            matching = await counted()
            settleListTotals(totalsArgs, matching)
            raw = await readPage()
          } else if (counted) {
            // Neither statement needs the other: the count and the page run side by side.
            ;[matching, raw] = await Promise.all([counted(), readPage()])
          } else {
            raw = await readPage()
          }
          const settled = matching === undefined ? {} : settleListTotals(totalsArgs, matching)
          // Cursor page info passes through; an offset route also reads the next-page probe, when it asked for one.
          const cursorInfo = raw.pageInfo?.kind === "cursor" ? raw.pageInfo : undefined
          let pageInfo: CursorPageInfo | OffsetPageInfo | undefined = cursorInfo ?? (
            !cursorConfig && raw.pageInfo?.kind === "offset" && raw.pageInfo.hasNextPage !== undefined
              ? { kind: "offset", hasNextPage: raw.pageInfo.hasNextPage, hasPreviousPage: raw.pageInfo.hasPreviousPage ?? false }
              : undefined
          )
          if (cursorConfig && cursorBindings && raw.rows.length > 0 && sort) {
            const valuesFor = (row: Record<string, unknown>) => sort.map(item => {
              const value = row[item.field]
              if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value
              if (value instanceof Date) return value.toISOString()
              throw new ValidationError(`cursor sort field '${item.field}' is not durable-codec serializable`)
            })
            const first = raw.rows[0] as Record<string, unknown>
            const last = raw.rows.at(-1) as Record<string, unknown>
            const signedPageCursors = async () => {
              const [startCursor, endCursor] = await Promise.all([
                encodeCursor({ format: "framework.cursor", version: 1, direction: "before", values: valuesFor(first), ...cursorBindings, ...cursorExpiry }, cursorConfig.integrity, cursorConfig.maxCursorBytes),
                encodeCursor({ format: "framework.cursor", version: 1, direction: "after", values: valuesFor(last), ...cursorBindings, ...cursorExpiry }, cursorConfig.integrity, cursorConfig.maxCursorBytes),
              ])
              return { startCursor, endCursor }
            }
            pageInfo = {
              kind: "cursor",
              hasNextPage: cursorInfo?.hasNextPage ?? false,
              hasPreviousPage: cursorInfo?.hasPreviousPage ?? false,
              ...await signedPageCursors(),
            }
          }
          if (!routed && input.query.consistency !== undefined) readReport = raw.readSource
          return {
            rows: raw.rows as unknown as SelectableRow[],
            ...(cursorConfig ? {} : totalsPlan.repositoryTotal ? (raw.rowCount === undefined ? {} : { rowCount: raw.rowCount }) : settled),
            page: raw.page,
            pageSize: raw.pageSize,
            ...(pageInfo ? { pageInfo } : {}),
          }
        },
        after: async ({ operation, input: _input, result }) => {
          const requestedProjection = parseProjection(_input.query.fields)
          if (requestedProjection && requestedProjection.fields.some(field => !isEntityField(field) || outsideProjection(field) || queryDenials?.filter.includes(field) || queryDenials?.search.includes(field) || queryDenials?.sort.includes(field))) {
            throw new ValidationError("projection contains a forbidden, hidden, or non-queryable field")
          }
          const primaryKey = entity.primaryKey ?? "id"
          // Decide each row's visibility from its trusted durable row so an
          // enrichment hook cannot rewrite policy-driving attributes. Durable
          // rows are authorized and projected BEFORE the representation hook
          // sees them, so a hook can never detach a row from its plan.
          const durableRows = result.rows
          // Internal identity tokens come from the trusted durable rows BEFORE
          // projection, so the order/cardinality contract never depends on
          // whether the ABAC plan happens to leave the primary key visible.
          const durableKeys = durableRows.map((row) => String(row[primaryKey]))
          const projectedRows = durableRows.map((durableRow) => {
            const projected = projectResponseRecord({
              entity,
              record: durableRow,
              // The visibility plan is decided against the trusted durable row.
              ...(abacBundle
                ? {
                    overrides: resolveFieldReadOverrides({
                      policies: abacBundle.policies,
                      moduleKey: options.moduleKey,
                      record: durableRow,
                    }),
                  }
                : {}),
            })
            // A public route returns the declared projection and nothing else.
            return publicAccess ? pickPublicFields(projected, publicAccess) : projected
          })
           if (!options.crud?.list?.projectResult) {
            return { ...result, rows: projectedRows.map(row => applyProjection(row, requestedProjection)) }
          }
           const enriched = await options.crud.list.projectResult({
            result: {
              ...result,
              rows: projectedRows as unknown as L[],
            },
             context: toCrudReadContext(requestContext, operation),
          })
          // The hook must preserve the durable row set: same length and same
          // primary-key identity at every index. Reordering, adding, removing,
          // duplicating, or fabricating rows would otherwise escape the
          // already-applied field-visibility plan without re-authorization.
          if (enriched.rows.length !== durableRows.length)
            throw new ForbiddenError(
                `The 'projectResult' hook for ${options.moduleKey}.list returned ${enriched.rows.length} rows for ${durableRows.length} durable rows; list projection hooks must return the same row set`
            )
          for (let index = 0; index < durableRows.length; index += 1) {
            // Identity integrity beyond the primary key cannot be proven from
            // projected data — the hook only ever receives projected rows and
            // the internal durable tokens never leave this scope. The
            // enforceable contract is therefore (a) equal length and (b) the
            // hook did not falsify the primary key at index i when it is
            // visible. A masked/omitted primary key is allowed because the hook
            // cannot forge it from the projected payload.
            const hookKey = enriched.rows[index]?.[primaryKey]
            if (hookKey !== undefined && String(hookKey) !== durableKeys[index])
              throw new ForbiddenError(
                `The 'projectResult' hook for ${options.moduleKey}.list changed, reordered, duplicated, removed, or fabricated the row at index ${index}; list projection hooks must preserve row identity`
              )
          }
          return {
            ...enriched,
            rows: enriched.rows.map((row, index) => applyProjection(projectResponseRecord({
              entity,
              record: row,
              ...(abacBundle
                ? { overrides: resolveFieldReadOverrides({ policies: abacBundle.policies, moduleKey: options.moduleKey, record: durableRows[index]! }) }
                : {}),
            }), requestedProjection)),
          }
        },
      }
      if (options.pagination?.strategy !== "cursor") assertOffsetDepth(query.page, query.pageSize, totals.maxOffset)

        const transformedQuery = options.crud?.list?.transformQuery
        ? (await runOperation<{ query: ReadQuery }, { query: ReadQuery }>({
            operation: readEnvironment,
            definition: {
              key: `${options.moduleKey}.list`,
              kind: "read",
              // The handler authorizes (enforceReadAccess) before this runs, and it is invoked only by the handler: never bound to a route.
              exposure: "internal",
              atomicity: { kind: "standard", mode: "none" },
              execute: async ({ operation, input }) => {
                  const hookResult = await options.crud!.list!.transformQuery!({
                  query: input.query,
                   context: toCrudReadContext(requestContext, operation),
                })
                return { query: hookResult?.query ? { ...input.query, ...hookResult.query } : input.query }
              },
            },
            input: { query },
          })).query
        : query

      // Hooks may return values that did not come from the request schema.
      // Normalize and bound the transformed query before caching or execution.
      // The resolved declaration is not part of the (possibly strict) list-query schema.
      const { consistency: _resolved, ...transformedWithoutConsistency } = transformedQuery
      const transformedParsed = listQuerySchema.parse(transformedWithoutConsistency) as Partial<ReadQuery>
      const validatedTransformedQuery: ReadQuery = {
        page: transformedParsed.page ?? 1,
        pageSize: transformedParsed.pageSize ?? 10,
        ...(transformedParsed.sorting !== undefined ? { sorting: transformedParsed.sorting } : {}),
        ...(transformedParsed.filters !== undefined ? { filters: transformedParsed.filters } : {}),
        ...(transformedParsed.cursor !== undefined ? { cursor: transformedParsed.cursor } : {}),
        ...(transformedParsed.before !== undefined ? { before: transformedParsed.before } : {}),
        ...(transformedParsed.limit !== undefined ? { limit: transformedParsed.limit } : {}),
        ...(transformedParsed.fields !== undefined ? { fields: transformedParsed.fields } : {}),
        // A hook cannot change the class the read was routed and proved under.
        ...(declaredConsistency !== undefined ? { consistency: declaredConsistency } : {}),
      }
      parseProjection(validatedTransformedQuery.fields)
      if (options.pagination?.strategy !== "cursor") assertOffsetDepth(validatedTransformedQuery.page, validatedTransformedQuery.pageSize, totals.maxOffset)
      const maxFilterBytes = queryLimits?.maxFilterJsonBytes ?? DEFAULT_MAX_QUERY_JSON_BYTES
      if (validatedTransformedQuery.filters !== undefined && new TextEncoder().encode(validatedTransformedQuery.filters).byteLength > maxFilterBytes) {
        throw new ValidationError(`Filters JSON exceeds the maximum of ${maxFilterBytes} UTF-8 bytes`)
      }
      const maxSortBytes = queryLimits?.maxSortJsonBytes ?? DEFAULT_MAX_QUERY_JSON_BYTES
      if (validatedTransformedQuery.sorting !== undefined && new TextEncoder().encode(validatedTransformedQuery.sorting).byteLength > maxSortBytes) {
        throw new ValidationError(`Sorting JSON exceeds the maximum of ${maxSortBytes} UTF-8 bytes`)
      }

      abacReadSet = resolveListAbacProjection({
        config: options.list,
        policies: abacBundle?.policies,
        moduleKey: options.moduleKey,
        columns: entityFields,
        primaryKey: entity.primaryKey ?? "id",
        versionField: entity.versionField,
        requested: (() => { try { return parseProjection(validatedTransformedQuery.fields)?.fields } catch { return undefined } })(),
        cursorSortFields: options.pagination?.strategy === "cursor" ? safeSortFields(() => resolveSort(validatedTransformedQuery.sorting)) : [],
        includeKeys: includePlan?.nodes.map((node) => node.localKey) ?? [],
        hasProjectResult: typeof options.crud?.list?.projectResult === "function",
      })
      const resolveList = () =>
        runOperation<{ query: ReadQuery }, ListReadResult<SelectableRow>>({
          operation: readEnvironment,
          definition,
           input: { query: validatedTransformedQuery },
        })
      const cursorStrategy = options.pagination?.strategy === "cursor"
      const cachePartition = deriveSecurityCachePartition({
        bundle: abacBundle,
        context: requestContext,
        cacheScopeKey: readScope.cacheScopeKey,
          hasRepresentationHook: typeof options.crud?.list?.projectResult === "function",
        deps: options.adapterDeps,
        scope: options.scope.scope,
        publicPartition: publicAccess?.partition,
      })
      // A read that declares a class is never served from the cache: a cached page cannot prove its freshness or say what served it.
      const routeCache = routeCacheOf(options, "list")
      const useCache =
        routeCache !== undefined && cachePartition.canCache && declaredConsistency === undefined
      // A query too long for a literal key is keyed by its digest; one that cannot be keyed at all is served uncached.
      // A pushed-down page is keyed by the columns it was read with, so it is never served to a request that reads more.
      const cacheKey = useCache
        ? buildBoundedKey(
            options.cache.keyPrefix,
            () => listCacheScope({ partition: cachePartition.partition, scope: requestContext.scope, scopeId: requestContext.scopeId, cacheScopeKey: readScope.cacheScopeKey }),
            { type: "list", query: validatedTransformedQuery, total: cursorStrategy ? null : { mode: totalMode, cap: totals.cap }, ...(abacReadSet ? { readSet: abacReadSet } : {}) }
          )
        : undefined
      const result =
        cacheKey !== undefined
          ? await applicationCacheService(await options.getCacheAdapter(), Boolean(abacBundle)).getOrSet(
              cacheKey,
              resolveList,
              shared.buildReadTags(requestContext, undefined, abacBundle),
              routeCache?.ttlMs,
              routeCache?.lookup
            )
          : await resolveList()
      if (
        result &&
        options.audit?.readAudit &&
        options.auditSinkFactory &&
        requestContext.identity.actor.kind !== "anonymous"
      ) {
        try {
          await options.auditSinkFactory(requestContext).write(
            buildAuditRecord({
              id: crypto.randomUUID(),
              occurredAt: new Date(),
              actor: requestContext.identity.actor,
              action: `${options.audit.resource}.readList`,
              resourceType: options.audit.resource,
              resourceId: "",
              tenantId: requestContext.scope.kind === "tenant" ? requestContext.scope.tenantId : null,
              metadata: {
                ipAddress: getRequestIp(request, shared.deps.resolveClientIp, shared.deps.resolveHttpMetadata),
                userAgent: requestMetadata.userAgent,
                scopeId: requestContext.scopeId,
                page: result.page,
                pageSize: result.pageSize,
                resultCount: result.rowCount ?? result.rows.length,
                // Bounded query fingerprint so audit records stay small and
                // never dump the caller's filter values or record set.
                 queryFingerprint: await fingerprintJson(validatedTransformedQuery),
              },
            })
          )
        } catch {
          // Best-effort read audit: a sink or hashing failure must not fail the read.
        }
      }
      // Included rows are never cached with the page: they depend on other entities' policies and data.
      const body = includes
        ? { ...result, rows: await attachRequestedIncludes({ shared, prepared: includes.prepared, reader: includes.reader, request, context: requestContext, rows: result.rows }) }
        : result
      return applyReadSourceHeaders(withReadMetadata(frameworkJson(body), requestMetadata), readReport)
    } catch (error) {
      if (error instanceof StaleCursorError) {
        const response = frameworkJson({ error: STALE_CURSOR_MESSAGE, code: "VALIDATION_ERROR" }, { status: 400 })
        if (requestMetadata?.requestId) response.headers.set("x-request-id", requestMetadata.requestId)
        if (requestMetadata?.correlationId) response.headers.set("x-correlation-id", requestMetadata.correlationId)
        return response
      }
      return frameworkErrorResponse(error, request, requestMetadata)
    }
  }
  return (request: Request) => observeHttpRequest(shared.deps, request, options.requestNormalization.routeBindings.list?.routeKey ?? `${options.moduleKey}.list`, (traceParent) => handle(request, traceParent))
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

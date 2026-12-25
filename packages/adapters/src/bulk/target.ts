import { uuidv7 } from "uuidv7"
import { BulkJobError, type BulkDefinition, type BulkImportDefinition, type BulkPageSource, type BulkRowInput, type BulkRowPlan, type BulkRowResult, type BulkRowTarget } from "@xonava/core/bulk"
import { ConfigurationError, ForbiddenError, FrameworkCoreError, Predicate, createAbacAuthorizer, principalRestriction, type PredicateNode, type RequestContext, resolveNumberSetting } from "@xonava/core/domain"
import type { CompiledEntityDefinition } from "@xonava/core/entity"
import { MAX_LIVE_BATCH_MESSAGES, publishLiveSignals, type LiveBus, type LiveMessage } from "@xonava/core/live"
import type { TelemetryPort } from "@xonava/core/telemetry"
import type { DurableExecutionAuthorityV1 } from "@xonava/core/security"
import { canonicalJsonString } from "@xonava/core/serialization"
import type { FrameworkRequestNormalization } from "../server"
import type { CrudRuntime } from "../http/crud"
import { createCrudHandlersInternal } from "../http/createCrudHandlers"
import { IDEMPOTENCY_IN_PROGRESS_MESSAGE, IDEMPOTENCY_REUSED_MESSAGE, IDEMPOTENCY_UNREPLAYABLE_MESSAGE } from "../http/createFrameworkWriteHandler"
import { crudOptionsFor } from "../http/crudHandlers/options"
import type { FrameworkErrorHandlerOptions } from "../http/handleFrameworkCoreError"
import { setRequestErrorReporter } from "../http/requestErrorReporter"
import { assertProtectedCreateFields, assertProtectedUpdateFields, authorizeFrameworkModule, buildScopedCreateRecord, buildStructuralScope, loadExistingRecord, normalizeCrudRequest, resolveActionScopeForContext, toAuditObject, withScopedPersistence } from "../http/crudHandlers/shared"
import { enforceUpdateImages } from "../http/crudHandlers/update"
import { internalRepositoryForDescriptor } from "../repository/dynamicRepository"

const DEFAULT_KEYSET_PAGE_SIZE = 100

export type TrustedSession = NonNullable<Awaited<ReturnType<FrameworkRequestNormalization["resolveTrustedSession"]>>>

/** The requester of one batch: the session the host resolved now, and the request context derived from it. */
export interface BulkSession {
  readonly trusted: TrustedSession
  readonly context: RequestContext
}

export interface BulkSessionSource {
  /**
   * The requester's session as it is now, from the authority captured when the job was started. Return null when the requester
   * may no longer act: the job then stops. It is asked before every batch, so read current roles, not the ones at start.
   * For work an API key started, answer with `authority.provenance.actor` and `subject` themselves: a copy is refused.
   */
  resolveSession(authority: DurableExecutionAuthorityV1, signal?: AbortSignal): Promise<TrustedSession | null>
}

const ORIGIN = "https://bulk.internal"

/** The API-key restriction of a principal as one comparable value; `null` for every other principal. */
const restrictionOf = (principal: RequestContext["identity"]["actor"]): string => canonicalJsonString(principalRestriction(principal) ?? null)

/**
 * The rows and pages of a bulk job, served by the generated CRUD handlers of the entity: every row is a create or update request
 * through the same pipeline as the API, so validation, ABAC, field rules, tenant scope, encryption, audit, outbox, cache
 * invalidation and idempotency receipts are those of the API. Request rate limits are not applied: the definition's row limit
 * bounds a job instead.
 */
export function createBulkPorts(args: {
  readonly compiled: CompiledEntityDefinition<any, any, any, any, any, any, any>
  readonly definition: BulkDefinition
  readonly runtime: CrudRuntime
  readonly sessions: BulkSessionSource
  /** Rows of one export page request. */
  readonly pageSize?: number
  /** Receives the errors of the job's internal requests, as an adapter's `reportError` does for HTTP requests. */
  readonly reportError?: FrameworkErrorHandlerOptions["reportError"]
}) {
  const { compiled, definition, runtime, sessions } = args
  const moduleKey = definition.moduleKey
  const injected = new WeakMap<Request, TrustedSession>()
  // One signal for a batch of rows instead of one for each: the handlers hand theirs to this buffer, and `endBatch` sends them.
  const signals = runtime.live === undefined ? undefined : createSignalBuffer(runtime.live.bus, runtime.adapterDeps.telemetry)
  const internalRuntime: CrudRuntime = {
    ...runtime,
    ...(signals ? { live: { bus: signals.bus } } : {}),
    // A job has no browser, so there is no cross-site request to defend against; the session comes from the stored authority.
    scope: { ...runtime.scope, csrfRequired: false },
    requestNormalization: {
      ...runtime.requestNormalization,
      resolveTrustedSession: async (input) => injected.get(input.request) ?? runtime.requestNormalization.resolveTrustedSession(input),
    },
  }
  const { rateLimit: _rateLimit, ...options } = crudOptionsFor(compiled, internalRuntime, runtime.update?.protectedFields)
  const writes = createCrudHandlersInternal(options)
  // An export reads by cursor whatever the list route does, and reads the database, not the list cache.
  const cursorIntegrity = runtime.cursorIntegrity
  const listing = definition.export === undefined ? undefined : createCrudHandlersInternal({
    ...options,
    cache: { ...options.cache, enabled: false },
    pagination: {
      strategy: "cursor" as const,
      refuseOffsetParameters: true,
      integrity: cursorIntegrity!,
      uniqueFields: compiled.pagination?.strategy === "cursor" ? compiled.pagination.uniqueFields : [[compiled.entity.primaryKey ?? "id"]],
      cursorTtlMs: 7 * 24 * 60 * 60 * 1000,
    },
  } as typeof options)
  if (definition.export !== undefined && cursorIntegrity === undefined) throw new ConfigurationError(`Bulk export of "${moduleKey}" reads by cursor. Fix: pass cursorIntegrity in the CRUD runtime.`)

  const entity = compiled.entity
  const pageSize = resolveNumberSetting("Bulk pageSize", { default: DEFAULT_KEYSET_PAGE_SIZE, min: 1, max: 100 }, args.pageSize)

  const request = (session: BulkSession, path: string, init: RequestInit = {}): Request => {
    const built = new Request(`${ORIGIN}/${moduleKey}${path}`, init)
    injected.set(built, session.trusted)
    setRequestErrorReporter(built, args.reportError)
    return built
  }

  /** Throws unless the session may run this module action (`import` or `export`) now. */
  const assertModuleAction = async (context: RequestContext, action: string) => {
    const bundle = await options.adapterDeps.resolveAbacBundle({ moduleKey, context })
    if (!bundle) throw new ForbiddenError("ABAC authorization bundle unavailable")
    authorizeFrameworkModule({ deps: options.adapterDeps, moduleKey, action, context, bundle, evaluateAbacAction: true, ...(compiled.policy.customCapabilityKey === undefined ? {} : { capabilityKey: compiled.policy.customCapabilityKey }) })
    return bundle
  }

  const authorizeFor = (action: "import" | "export", routeKey: "create" | "update" | "list") => async (authority: DurableExecutionAuthorityV1, signal?: AbortSignal): Promise<BulkSession | null> => {
    const trusted = await sessions.resolveSession(authority, signal)
    if (!trusted) return null
    const probe = new Request(`${ORIGIN}/${moduleKey}`)
    injected.set(probe, trusted)
    try {
      const context = await normalizeCrudRequest({ request: probe, routeKey, normalization: internalRuntime.requestNormalization, requestId: uuidv7(), correlationId: uuidv7(), metadata: {} })
      // A resolver that answers with another principal or scope is refused, not believed.
      if (context.scopeId !== authority.scopeId || context.identity.actor.id !== authority.provenance.actor.id || context.identity.subject.id !== authority.provenance.subject.id) return null
      // Work an API key started runs under that key's scopes, never under the whole rights of its account.
      if (restrictionOf(context.identity.actor) !== restrictionOf(authority.provenance.actor)) return null
      await assertModuleAction(context, action)
      return { trusted, context }
    } catch (error) {
      if (error instanceof FrameworkCoreError && !error.retryable) return null
      throw error
    }
  }

  const rowSchema = async (rules: BulkImportDefinition, row: BulkRowInput): Promise<BulkRowResult> => {
    if (rules.schema === undefined) return { ok: true }
    try {
      await rules.schema.parseAsync(row.values)
      return { ok: true }
    } catch (error) {
      return { ok: false, code: "VALIDATION_ERROR", ...columnOf(rules.fields, (error as { issues?: unknown }).issues) }
    }
  }

  /** The values a write sends: a create sends the row, an update leaves out the key that found it. */
  const bodyOf = (rules: BulkImportDefinition, plan: BulkRowPlan, row: BulkRowInput): Record<string, unknown> =>
    plan.action === "create" ? { ...row.values } : Object.fromEntries(Object.entries(row.values).filter(([field]) => !rules.key.includes(field)))

  const outcome = async (response: Response, rules: BulkImportDefinition): Promise<BulkRowResult> => {
    if (response.ok) return { ok: true }
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown; details?: unknown }
    // Committed, but its response cannot be rebuilt: the row is written.
    if (body.error === IDEMPOTENCY_UNREPLAYABLE_MESSAGE) return { ok: true }
    // The receipt of this row was made under other roles or policies, so whether it was written cannot be read back.
    if (body.error === IDEMPOTENCY_REUSED_MESSAGE) throw new BulkJobError("BULK_ROW_STATE_UNKNOWN", "A row was interrupted and the requester's rights changed before the retry. Check that row, then import the rest")
    if (response.status === 401) throw new BulkJobError("BULK_AUTHORITY_DENIED", "The requester may no longer import")
    if (body.error === IDEMPOTENCY_IN_PROGRESS_MESSAGE || response.status === 408 || response.status === 429 || response.status >= 500) {
      throw new Error(`The row write was not completed (HTTP ${response.status}); it is retried`)
    }
    return { ok: false, code: typeof body.code === "string" ? body.code : `HTTP_${response.status}`, ...columnOf(rules.fields, body.details) }
  }

  const persistenceOf = (context: RequestContext) => withScopedPersistence(context, options.createPersistence(context))

  const target: BulkRowTarget<BulkSession> = {
    authorize: authorizeFor("import", definition.import?.mode === "update" ? "update" : "create"),

    async plan(session, rules, row) {
      const { context } = session
      const refused = (code: string, column?: string) => ({ ok: false as const, code, ...(column === undefined ? {} : { column }) })
      const missing = rules.key.find((field) => row.values[field] === undefined || row.values[field] === null)
      if (missing !== undefined) return refused("VALIDATION_ERROR", missing)
      const filters: PredicateNode[] = rules.key.map((field) => Predicate.eq(field, row.values[field] as string))
      const structural = buildStructuralScope(entity, context, options.entityScope)
      const actionScope = await resolveActionScopeForContext(options, context, "update")
      if (structural) filters.push(structural)
      if (actionScope) filters.push(actionScope)
      let rows: readonly Record<string, unknown>[]
      try {
        const repository = internalRepositoryForDescriptor(persistenceOf(context), entity)
        rows = (await repository.findMany({ filter: filters.length === 1 ? filters[0]! : Predicate.and(...filters), pagination: { kind: "offset", page: 1, pageSize: 2 } })).rows as Record<string, unknown>[]
      } catch (error) {
        if (error instanceof FrameworkCoreError && !error.retryable && error.code === "VALIDATION_ERROR") return refused("VALIDATION_ERROR")
        throw error
      }
      if (rows.length > 1) return refused("AMBIGUOUS_KEY")
      if (rows.length === 0) return rules.mode === "upsert" ? { action: "create" } : refused("NOT_FOUND")
      const found = rows[0]!
      const versionField = options.optimisticConcurrency?.versionField ?? entity.versionField
      const version = versionField ? found[versionField] : undefined
      return { action: "update", id: String(found[entity.primaryKey ?? "id"]), ...(typeof version === "number" ? { version } : {}) }
    },

    async check(session, plan, row) {
      const rules = definition.import!
      const { context } = session
      const extra = await rowSchema(rules, row)
      if (!extra.ok) return extra
      try {
        const bundle = await assertModuleAction(context, plan.action)
        const body = bodyOf(rules, plan, row)
        const schema = plan.action === "create" ? options.validation?.createBody : options.validation?.updateBody
        const parsed = (schema ? await schema.parseAsync(body) : body) as Record<string, unknown>
        const enforcer = createAbacAuthorizer(bundle)
        const enforce = { enforce: (action: string, record: Record<string, unknown>, changedFields?: string[]) => enforcer.assertWrite({ action, record, ...(changedFields ? { changedFields } : {}) }) }
        if (plan.action === "create") {
          assertProtectedCreateFields(entity, parsed)
          enforce.enforce("create", toAuditObject(buildScopedCreateRecord(entity, { id: uuidv7() }, parsed, context, options.entityScope)), Object.keys(parsed))
        } else {
          assertProtectedUpdateFields(entity, parsed, options.update?.protectedFields)
          const existing = await loadExistingRecord(options, plan.id, context, await resolveActionScopeForContext(options, context, "update"))
          if (!existing) return { ok: false, code: "NOT_FOUND" }
          enforceUpdateImages(enforce, existing, parsed)
        }
        return { ok: true }
      } catch (error) {
        if (error instanceof FrameworkCoreError && !error.retryable) return { ok: false, code: error.publicCode }
        const issues = (error as { issues?: unknown }).issues
        if (Array.isArray(issues)) return { ok: false, code: "VALIDATION_ERROR", ...columnOf(rules.fields, issues) }
        throw error
      }
    },

    async write(session, plan, row, idempotencyKey) {
      const rules = definition.import!
      const extra = await rowSchema(rules, row)
      if (!extra.ok) return extra
      const headers: Record<string, string> = { "content-type": "application/json", "idempotency-key": idempotencyKey }
      if (plan.action === "update" && plan.version !== undefined) headers["if-match"] = `"${plan.version}"`
      const init = { method: plan.action === "create" ? "POST" : "PATCH", headers, body: JSON.stringify(bodyOf(rules, plan, row)) }
      const response = plan.action === "create"
        ? await writes.create(request(session, "", init))
        : await writes.update(request(session, `/${encodeURIComponent(plan.id)}`, init), { params: Promise.resolve({ id: plan.id }) })
      return outcome(response, rules)
    },

    ...(signals ? { endBatch: ({ context }: BulkSession) => signals.flush(context.scopeId) } : {}),
  }

  const source: BulkPageSource<BulkSession> = {
    authorize: authorizeFor("export", "list"),
    async page(session, query, cursor) {
      if (!listing) throw new ConfigurationError(`Export is not enabled for ${moduleKey}. Fix: add an export section to its bulk definition.`)
      const parameters = new URLSearchParams(query)
      parameters.set("limit", String(pageSize))
      if (cursor !== null) parameters.set("cursor", cursor)
      const response = await listing.list(request(session, `?${parameters.toString()}`))
      const body = (await response.json()) as { rows?: Record<string, unknown>[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string }; error?: unknown; code?: unknown }
      if (!response.ok) {
        if (response.status === 408 || response.status === 429 || response.status >= 500) throw new Error(`The export page was not read (HTTP ${response.status}); it is retried`)
        throw new BulkJobError(typeof body.code === "string" ? body.code : "BULK_INVALID", typeof body.error === "string" ? body.error : "The list refused the export")
      }
      const next = body.pageInfo?.hasNextPage === true ? body.pageInfo.endCursor : undefined
      return { rows: body.rows ?? [], nextCursor: next ?? null }
    },
  }

  return { target, source, options, assertModuleAction }
}

/** Collects the signals of committed rows by scope, each topic once. A full buffer is sent at once, so no signal is dropped. */
function createSignalBuffer(bus: LiveBus, telemetry: TelemetryPort | undefined) {
  const buffered = new Map<string, Map<string, LiveMessage>>()
  const flush = async (scopeId: string): Promise<void> => {
    const messages = buffered.get(scopeId)
    if (!messages) return
    buffered.delete(scopeId)
    await publishLiveSignals(bus, scopeId, [...messages.values()], telemetry ? { telemetry } : {})
  }
  return {
    flush,
    bus: {
      async publish(scopeId: string, messages: readonly LiveMessage[]): Promise<void> {
        for (const message of messages) {
          let scope = buffered.get(scopeId)
          if (!scope) buffered.set(scopeId, scope = new Map())
          scope.set(message.topic, message)
          if (scope.size >= MAX_LIVE_BATCH_MESSAGES) await flush(scopeId)
        }
      },
      subscribe: (listener) => bus.subscribe(listener),
    } satisfies LiveBus,
  }
}

/** The importable column an issue list points at; nothing else of the issue is kept. */
function columnOf(fields: readonly string[], issues: unknown): { column?: string } {
  if (!Array.isArray(issues)) return {}
  for (const issue of issues) {
    const path = (issue as { path?: unknown }).path
    const first = Array.isArray(path) ? (path[0] as unknown) : typeof path === "string" ? path.split(".")[0] : undefined
    if (typeof first === "string" && fields.includes(first)) return { column: first }
  }
  return {}
}

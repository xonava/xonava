import { publishLiveChange, type LiveBus, type LiveEntityChange, type PublishLiveChangeOptions } from "@xonava/core/live"
import type { SpanHandle } from "@xonava/core/telemetry"
import { observeHttpRequest, operationTracing } from "./httpTelemetry"
import type { ValidationSchema, ValidationSchemaInput } from "@xonava/core/kernel"
import { createOperationContext, guardIo, IO_PORT_SPECS } from "@xonava/core/operation"
import { CanonicalJsonError } from "@xonava/core/serialization"
import { isAtomicBatchIdempotencyPort, isDurableIdempotencyPort, isTransactionalIdempotencyPort, type IdempotencyCommitItem, type IdempotencyResourceIdentity } from "@xonava/core/events"
import type { AbacWriteEnforcer } from "@xonava/core/security"
import { emitTelemetry, explicitlySafeTelemetryAttributes } from "@xonava/core/telemetry"
import { toValidationSchemas, ConfigurationError, ConflictError, IdempotencyKeyNotAllowedError, RequiredHeaderMissingError, ValidationError, createAbacAuthorizer, type RequestContext, resolveNumberSetting } from "@xonava/core/domain"
import { waitForBestEffort } from "@xonava/core/resilience"
import { redactPhiDeep } from "./redact"
import { revealingAuditSanitizer } from "@xonava/core/events"
import { requestIo, systemIoClock } from "./requestIo"
import type { FrameworkAdapterDeps, FrameworkRequestNormalization } from "../server"
import { assertFrameworkAdapterDeps } from "../server"
import type { OperationDefinition } from "@xonava/core/operation"
import { resolveAuditReason } from "@xonava/core/events"
import { resolveOperationIdempotencyPolicy, runOperation } from "@xonava/core/operation"
import type { CapabilityCheckConfig } from "@xonava/core/entity"
import type { AtomicBatchItem, PersistenceProvider } from "@xonava/core/persistence"
import { createTenantScopedIdempotencyPort, createTenantScopedPersistenceProvider } from "@xonava/core/persistence"
import type { RuntimeCapabilities } from "@xonava/core/bootstrap"
import { applicationCacheService } from "../cache/applicationCacheService"
import { frameworkJson } from "./handleFrameworkCoreError"
import { writeRunners } from "./writeRunners"
import { frameworkErrorResponse } from "./requestErrorReporter"
import { MUTATION_BODY_BYTES_RULE, limitRequestBody, parseJsonBodyText, parseUniqueQueryParameters, readRequestBodyText, resolveRequestMetadata } from "./requestBody"
import type { CacheAdapter } from "@xonava/core/cache"
import type { AuditSink, OutboxSink } from "@xonava/core/events"
import { idempotencySealing, PLAIN_IDEMPOTENCY, type IdempotencySealing } from "./idempotencySealing"
import { IdempotencyPayloadTooLargeError, buildIdempotencyScopeIdentity, buildIdempotencySecurityContext, deserializeResponse, fingerprintJson, MAX_IDEMPOTENCY_KEY_LENGTH, serializeResponse, type SerializedResponse, type SerializedResponseIdempotencyPort } from "./idempotency"
import { tenantIdFromContext } from "./crudHandlers/shared"
import { admitRequest, type EndpointRateLimit } from "./requestAdmission"
import type { RouteGates } from "./routeGates"
import type { RouteContract } from "../openapi/routeContract"
import { readRouteTarget, routeBodySchema } from "./routeRequest"
import { compileDeclaredChanges, type MutationChanges } from "./declaredChanges"
import { definitionForProvider } from "./crudHandlers/durableAudit"

/** The write handler installs this sanitizer itself, so it honours a declared "reveal". */
const auditSanitizer = revealingAuditSanitizer(redactPhiDeep)

/** Renewed at a third of it while the write runs. */
const IDEMPOTENCY_LEASE_MS = 30_000
const IDEMPOTENCY_IO = IO_PORT_SPECS.idempotency

/** The refusals of the idempotency receipt, by name so that a caller which retries its own writes can tell them apart. */
export const IDEMPOTENCY_UNREPLAYABLE_MESSAGE = "The mutation for this Idempotency-Key committed without a replayable response"
export const IDEMPOTENCY_REUSED_MESSAGE = "Idempotency-Key was reused for a different mutation"
export const IDEMPOTENCY_IN_PROGRESS_MESSAGE = "The mutation for this Idempotency-Key is already in progress"

type InternalCommitMarker = {
  name: string
  commit?: (result: unknown, persistence: PersistenceProvider) => Promise<void>
  batchItem?: (result: unknown) => AtomicBatchItem<unknown> | undefined | Promise<AtomicBatchItem<unknown> | undefined>
}

/** Schemas may be Zod-style or any Standard Schema v1. `params` and `query` validate synchronously. */
export type ScopedFrameworkValidation = {
  params?: ValidationSchemaInput
  query?: ValidationSchemaInput
  body?: ValidationSchemaInput
  maxBodyBytes?: number
}

type ResolvedFrameworkValidation = {
  params?: ValidationSchema
  query?: ValidationSchema
  body?: ValidationSchema
  maxBodyBytes?: number
}

function resolveFrameworkValidation(validation: ScopedFrameworkValidation): ResolvedFrameworkValidation {
  const { params, query, body, ...rest } = validation
  return { ...rest, ...toValidationSchemas({ params, query, body }) }
}

export type ScopedFrameworkValidatedContext = {
  validatedParams?: unknown
  validatedQuery?: unknown
  validatedBody?: unknown
}

/** Actions a business action may not reuse: they keep their CRUD or wildcard meaning. */
const RESERVED_ACTION_NAMES: ReadonlySet<string> = new Set(["read", "manage", "create", "update", "delete"])
const BUSINESS_ACTION_NAME = /^[a-z][a-zA-Z0-9_-]{0,63}$/

/**
 * A business action is a domain verb such as `approve`, granted on its own in
 * the module catalog and ABAC policies. It never implies, and is never implied
 * by, `update`.
 */
export type BusinessActionName = string & { readonly __businessAction?: never }

export type WriteHandlerAction = "create" | "update" | "delete" | BusinessActionName

export function assertWriteAction(moduleKey: string, action: string): void {
  if (action === "create" || action === "update" || action === "delete") return
  if (typeof action === "string" && RESERVED_ACTION_NAMES.has(action)) {
    throw new ConfigurationError(
      `Write handler for "${moduleKey}" cannot use "${action}" as a business action, because the name is reserved for CRUD. Fix: choose another action name.`,
    )
  }
  if (typeof action !== "string" || !BUSINESS_ACTION_NAME.test(action)) {
    throw new ConfigurationError(
      `Write handler for "${moduleKey}" has an invalid business action name. Fix: use a name matching ${String(BUSINESS_ACTION_NAME)}.`,
    )
  }
}

export type CrudScopeConfig = {
  scope: "application" | "tenant" | "platform" | "system" | "public"
  sessionRequired?: boolean
  csrfRequired?: boolean
}

/**
 * 0.6.0: the transport-level `scope.idempotency` switch was removed. Whether a write needs a client key is the operation's
 * own policy, declared as `idempotency` on its definition, so the operation is the only source of truth.
 */
export function assertNoLegacyIdempotencyScope(scope: object): void {
  if ("idempotency" in scope) {
    throw new ConfigurationError(
      'scope.idempotency was removed in 0.6.0. Fix: declare idempotency on the operation definition instead: { mode: "required" }, { mode: "derived", key: (input) => string } or { mode: "forbidden" }.',
    )
  }
}

/**
 * The client-sent material behind a validated request. Idempotency identity is
 * derived from this JSON-shaped input, never from schema output, which may hold
 * Dates, undefined members, or other values with no canonical JSON form.
 */
type RawClientMutation = {
  params?: unknown
  query?: unknown
  body?: unknown
}

/** Path and query parameters: everything a request can be refused for before the caller is known and without its body. */
async function validateRequestTarget(args: {
  request: Request
  context?: { params?: Promise<unknown> }
  validation?: ResolvedFrameworkValidation
  contract?: RouteContract
}): Promise<{ validated: ScopedFrameworkValidatedContext; raw: RawClientMutation; pathParameters: Record<string, string> | undefined }> {
  const raw: RawClientMutation = {}
  const rawParams = args.context?.params ? await args.context.params : undefined
  if (args.contract) {
    const { params, query, pathParameters } = readRouteTarget(args.contract, args.request, rawParams)
    return { validated: { validatedParams: params, validatedQuery: query }, raw: { params: pathParameters, query }, pathParameters }
  }
  const validatedParams = args.validation?.params
    ? args.validation.params.parse(rawParams)
    : undefined
  if (args.validation?.params && rawParams !== undefined) raw.params = rawParams

  const queryObject = parseUniqueQueryParameters(args.request)
  const validatedQuery = args.validation?.query
    ? args.validation.query.parse(queryObject)
    : undefined
  if (args.validation?.query) raw.query = queryObject

  // Scope resolvers read path parameters, and only the checked ones.
  const pathParameters = validatedParams && typeof validatedParams === "object"
    ? Object.fromEntries(Object.entries(validatedParams as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : undefined
  return { validated: { validatedParams, validatedQuery }, raw, pathParameters }
}

async function validateRequestBody(request: Request, text: string, schema: ValidationSchema | undefined, raw: RawClientMutation): Promise<unknown> {
  // Wrap the body schema to observe the parsed JSON before validation.
  const capturingSchema: ValidationSchema | undefined = schema
    ? {
        parse: (value: unknown) => { raw.body = value; return schema.parse(value) },
        parseAsync: (value: unknown) => { raw.body = value; return schema.parseAsync(value) },
      }
    : undefined
  return parseJsonBodyText(request, text, capturingSchema)
}

async function fingerprintClientMutation(value: unknown): Promise<string> {
  try {
    return await fingerprintJson(value)
  } catch (error) {
    // The client controls this material; anything without a canonical JSON
    // form (e.g. a "__proto__" member or an unsafe integer) is a bad request.
    if (error instanceof CanonicalJsonError || error instanceof IdempotencyPayloadTooLargeError) throw new ValidationError("Request cannot be used with an Idempotency-Key")
    throw error
  }
}

/**
 * The key of a `derived` operation: `key(input)`. It travels the same scope, fingerprint and store path as a client key, so it
 * must be a usable key: a non-empty string without surrounding whitespace (a client key is trimmed) within the length limit.
 */
function deriveIdempotencyKey<TInput>(derive: (input: TInput) => string, input: TInput): string {
  const key: unknown = derive(input)
  if (typeof key !== "string" || key.length === 0 || key !== key.trim()) {
    throw new ValidationError("Derived idempotency key must be a non-empty string without surrounding whitespace")
  }
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) throw new ValidationError("Derived idempotency key is too long")
  return key
}

/** Only the bus, as `CrudRuntime.live` has it: what to signal comes from `changes`. */
export interface WriteHandlerLiveBus {
  readonly bus: LiveBus
}

/**
 * The live signal of a write. It is sent after the commit and after the cache invalidation, so a client that reads at once does not
 * get the old answer, and again when a retry finds the write committed but not completed. It cannot fail the write.
 */
export interface WriteHandlerLive<TResult> {
  readonly bus: LiveBus
  /**
   * What the write changed. `result` is `null` when a retry could not read it again; `resource` is the one of the commit receipt.
   * `invalidate` runs before the signal, for cached answers the handler's own `invalidateTags` does not cover.
   */
  readonly changed: (args: { readonly result: TResult | null; readonly resource?: IdempotencyResourceIdentity; readonly context: RequestContext }) =>
    (LiveEntityChange & Pick<PublishLiveChangeOptions, "invalidate">) | undefined
}

export function resolveCsrfRequired(scope: CrudScopeConfig): boolean {
  return scope.csrfRequired ?? scope.scope !== "public"
}

/**
 * The one path of every write: generated create, update and delete, declared mutations and the built-in approval routes. Internal:
 * an application declares a mutation with `defineMutation` and serves it with `createMutationHandler`.
 */
export function createWriteRoute<
  TInput,
  TResult,
  TExisting extends object = { [key: string]: unknown },
>(args: {
  adapterDeps: FrameworkAdapterDeps
  requestNormalization: FrameworkRequestNormalization
  scope: CrudScopeConfig
  moduleKey: string
  action: WriteHandlerAction
  /** Key of the route binding in `requestNormalization.routeBindings`; defaults to `action`. */
  routeKey?: string
  validation?: ScopedFrameworkValidation
  /** Declared routes only: the path, the query and the body are read by this contract instead of `validation`. */
  contract?: RouteContract
  rateLimit?: EndpointRateLimit | undefined
  /** Names the rate-limit counter. Default: the generated route of the action. */
  rateLimitName?: string
  /** The route's flag and quota, bound to their services. */
  gates?: RouteGates | undefined
  getCacheAdapter?: () => Promise<CacheAdapter>
   runtimeCapabilities?: RuntimeCapabilities
    auditSinkFactory?: (context: RequestContext, persistence?: PersistenceProvider) => AuditSink
  outboxSinkFactory?: (context: RequestContext, persistence?: PersistenceProvider) => OutboxSink
  invalidateTags?: (validated: ScopedFrameworkValidatedContext, context: RequestContext, bundle: import("../server").AbacBundle | null) => string[] | Promise<string[]>
  createPersistence: (context: RequestContext) => PersistenceProvider
  definition: OperationDefinition<TInput, TResult>
  resolveInput: (args: {
    request: Request
    validated: ScopedFrameworkValidatedContext
    context: RequestContext
    existing?: TExisting
  }) => Promise<TInput>
  resolveExistingRecord?: (args: {
    request: Request
    validated: ScopedFrameworkValidatedContext
    context: RequestContext
  }) => Promise<TExisting | undefined>
  /** Stable resource identity used to build the durable commit receipt. */
  resolveResourceIdentity?: (args: {
    input: TInput
    context: RequestContext
  }) => IdempotencyResourceIdentity
  /**
   * Rebuilds a safe committed response for a business-committed row that lost
   * its in-flight finalization, by rereading the resource under the current
   * verified security context. Generic operations may omit this and receive a
   * deterministic business-committed outcome instead.
   */
  recoverCommittedResponse?: (args: {
    resource: IdempotencyResourceIdentity
    context: RequestContext
  }) => Promise<TResult | null>
  toResponse?: (result: TResult) => Response
  /** Opt-in: tell live clients what a committed write changed. See {@link WriteHandlerLive}. */
  live?: WriteHandlerLive<TResult> | WriteHandlerLiveBus
  /**
   * The entities this write changes. After the commit their cached answers are cleared, and then their live topics are signalled on
   * `live.bus` when there is one; a retry after a crash does both again. It replaces `invalidateTags` and `live.changed`, and is
   * refused next to them. See {@link MutationChanges}.
   */
  changes?: MutationChanges
} & CapabilityCheckConfig) {
  assertFrameworkAdapterDeps(args.adapterDeps)
  assertWriteAction(args.moduleKey, args.action)
  assertNoLegacyIdempotencyScope(args.scope)
  const idempotencyPolicy = resolveOperationIdempotencyPolicy(args.definition)
  if (!idempotencyPolicy) {
    throw new ConfigurationError(`Write handler for "${args.moduleKey}" requires a mutation operation definition`)
  }
  const idempotentOperation = idempotencyPolicy.mode !== "forbidden"
  // A derived key is computed from the operation input BEFORE the reservation, so the input must not depend on a read of
  // the existing record: a retry of a committed delete or update (whose row is gone or changed) could then never replay.
  if (idempotencyPolicy.mode === "derived" && args.resolveExistingRecord) {
    throw new ConfigurationError(
      `Write handler for "${args.moduleKey}" cannot use idempotency mode "derived" with resolveExistingRecord: the key is derived before the record is read, and a retry whose record is gone could not replay. Fix: compute the input without the existing record, or declare idempotency mode "required".`,
    )
  }
  const validation = args.validation ? resolveFrameworkValidation(args.validation) : undefined
  const maxBodyBytes = resolveNumberSetting(`Write handler for "${args.moduleKey}" validation.maxBodyBytes`, MUTATION_BODY_BYTES_RULE, validation?.maxBodyBytes)
  const bodySchema = args.contract ? routeBodySchema(args.contract) : validation?.body
  const routeKey = args.routeKey ?? args.action
  if (!Object.hasOwn(args.requestNormalization.routeBindings, routeKey)) {
    throw new ConfigurationError(
      `Write handler for "${args.moduleKey}" action "${args.action}" has no route binding "${routeKey}", so no request can reach it. Fix: add a route binding with that key to the normalization.`,
    )
  }

  const declaredChanges = compileDeclaredChanges(args, args.requestNormalization.routeBindings[routeKey]!, idempotentOperation)
  const clearsCache = args.invalidateTags !== undefined || declaredChanges?.clearsCache === true

  // Correctness-critical cache invalidation requires a durable obligation, which
  // is only available when the mutation participates in idempotency.
  if (args.invalidateTags && !idempotentOperation) {
    throw new ConfigurationError(
      `"${args.moduleKey}" configures correctness-critical invalidateTags on an operation with idempotency mode "forbidden"; durable cache invalidation needs idempotency`,
    )
  }
  if (args.invalidateTags && !args.getCacheAdapter) {
    throw new ConfigurationError(
      `"${args.moduleKey}" configures invalidateTags without a cache adapter provider, so nothing could be invalidated. Fix: pass a cache adapter provider, or remove invalidateTags.`,
    )
  }
  if (args.definition.audit?.auditGuarantee === "durable" && !args.outboxSinkFactory) {
    throw new ConfigurationError(
      `"${args.moduleKey}" configures a durable audit guarantee without an outboxSinkFactory, so the audit message could not be staged. Fix: pass an outboxSinkFactory, or choose another audit guarantee.`,
    )
  }
  // A durable commit receipt can outlive the request that produced it. Every
  // handler that can create one must therefore have a safe, non-mutating way
  // to rebuild the committed response after a crash.
  if (idempotentOperation && (!args.resolveResourceIdentity || !args.recoverCommittedResponse)) {
    throw new ConfigurationError(
      `Idempotent write handler "${args.moduleKey}" requires a resource identity and recoverCommittedResponse`,
    )
  }
  /**
   * The client's key, or the refusal of one that is missing, too long or not taken. The operation's own policy decides who owns the
   * key: a client never controls a derived key and a forbidden operation takes none, so a supplied header is refused, not ignored.
   */
  const suppliedIdempotencyKey = (request: Request): string | undefined => {
    const supplied = request.headers.get("Idempotency-Key")?.trim() || undefined
    if (idempotencyPolicy.mode !== "required" && supplied !== undefined) throw new IdempotencyKeyNotAllowedError(idempotencyPolicy.mode)
    if (supplied && supplied.length > MAX_IDEMPOTENCY_KEY_LENGTH) throw new ValidationError("Idempotency-Key is too long")
    if (idempotencyPolicy.mode === "required" && !supplied) throw new RequiredHeaderMissingError("Idempotency-Key")
    return supplied
  }
  /** Rooted in the request's execution scope id. For a tenant request that is the prefix the tenant-scoped idempotency port requires. */
  const idempotencyScopeOf = (context: RequestContext): string => `${context.scopeId}:${args.moduleKey}:${args.action}:principal:${buildIdempotencyScopeIdentity(context)}`
  /** Names one request of one caller to one operation, so nobody else's key, and no other route's, counts as this one's retry. */
  const quotaKeyFor = (context: RequestContext, key: string): string => JSON.stringify([idempotencyScopeOf(context), args.definition.key, key])
  const spanRouteKey = args.requestNormalization.routeBindings[routeKey]!.routeKey
  const handle = async (request: Request, context: { params?: Promise<unknown> } | undefined, traceParent: SpanHandle | undefined): Promise<Response> => {
    let requestMetadata = resolveRequestMetadata(request)
    const responseWithMetadata = (response: Response, metadata: ReturnType<typeof resolveRequestMetadata>): Response => {
      response.headers.set("x-request-id", metadata.requestId)
      if (metadata.correlationId) response.headers.set("x-correlation-id", metadata.correlationId)
      response.headers.set("cache-control", "no-store")
      return response
    }
    try {
      const deps = args.adapterDeps
       requestMetadata = resolveRequestMetadata(request, deps.resolveClientIp, deps.resolveHttpMetadata?.(request))
      const capabilityMode = args.skipCapabilityCheck === true
        ? { enabled: false as const, key: undefined }
        : args.customCapabilityKey
          ? { enabled: true as const, key: args.customCapabilityKey }
          : null

      if (!capabilityMode) {
        throw new ConfigurationError(
          `Write handler for "${args.moduleKey}" must either declare customCapabilityKey or set skipCapabilityCheck: true`,
        )
      }

      const { validated, raw: rawClientMutation, pathParameters } = await validateRequestTarget({ request, ...(context ? { context } : {}), ...(validation ? { validation } : {}), ...(args.contract ? { contract: args.contract } : {}) })
      // The body is read after the caller is authenticated, admitted and within the rate limit. A step the application declares
      // as reading the body is the exception: the same bounded read happens just before it.
      limitRequestBody(request, maxBodyBytes)
      let bodyText: string | undefined
      const readBody = async (): Promise<string> => bodyText ??= await readRequestBodyText(request, maxBodyBytes)
      if (args.requestNormalization.readsRequestBody === true) await readBody()
      const { context: requestContext, bundle: abacBundle, cacheAdapter } = await admitRequest({
        deps,
        normalization: args.requestNormalization,
        routeKey,
        moduleKey: args.moduleKey,
        action: args.action,
        capabilityKey: capabilityMode.key,
        request,
        metadata: requestMetadata,
        pathParameters,
        afterSession: async () => {
          if (!resolveCsrfRequired(args.scope)) return
          if (deps.csrfReadsRequestBody === true) await readBody()
          // Awaited, so a check that answers with a promise refuses by rejecting instead of being ignored.
          await deps.assertValidCsrf(request)
        },
        clearsCache: clearsCache,
        getCacheAdapter: args.getCacheAdapter,
        rateLimit: args.rateLimit,
        rateLimitName: args.rateLimitName ?? `${args.moduleKey}:crud:${args.action}`,
        gates: args.gates,
        quotaKey: idempotencyPolicy.mode === "derived" ? "later" : (admitted) => {
          const key = suppliedIdempotencyKey(request)
          return key === undefined ? undefined : quotaKeyFor(admitted, key)
        },
      })

      validated.validatedBody = await validateRequestBody(request, await readBody(), bodySchema, rawClientMutation)

      const authorizer = createAbacAuthorizer(abacBundle)
      const enforceAbac: AbacWriteEnforcer = {
        enforce: (action: string, record: Record<string, unknown>, changedFields?: string[]) => authorizer.assertWrite({ action, record, ...(changedFields ? { changedFields } : {}) }),
      }

       const basePersistence = args.createPersistence(requestContext)
        const operationPersistence = requestContext.scope.kind === "tenant"
          ? createTenantScopedPersistenceProvider(basePersistence, requestContext.scope.tenantId)
          : basePersistence
        // Refused here, before an idempotency reservation, when the provider cannot honour the declared audit guarantee.
        const definition = definitionForProvider(args.definition, operationPersistence)
         const auditSinkFactory = args.auditSinkFactory
           ? { create: (persistence: PersistenceProvider) => args.auditSinkFactory!(requestContext, persistence) }
           : undefined
         const outboxSinkFactory = args.outboxSinkFactory
           ? { create: (persistence: PersistenceProvider) => args.outboxSinkFactory!(requestContext, persistence) }
           : undefined

        const suppliedKey = suppliedIdempotencyKey(request)
        let existing: Awaited<ReturnType<NonNullable<typeof args.resolveExistingRecord>>> | undefined
        let input: TInput | undefined
        let inputResolved = false
        const resolveRequestInput = async (): Promise<void> => {
          existing = args.resolveExistingRecord
            ? await args.resolveExistingRecord({ request, validated, context: requestContext })
            : undefined
          input = await args.resolveInput({ request, validated, context: requestContext, ...(existing !== undefined ? { existing } : {}) })
          inputResolved = true
        }
        let idempotencyKey: string | undefined = suppliedKey
        if (idempotencyPolicy.mode === "derived") {
          // A derived key is a function of the resolved input, so the input is resolved first (never from an existing record,
          // which a derived handler cannot configure). No reservation exists yet, so a failure here has nothing to release.
          await resolveRequestInput()
          resolveAuditReason(args.definition.audit, input as TInput)
          idempotencyKey = deriveIdempotencyKey(idempotencyPolicy.key, input as TInput)
          await args.gates?.useQuota?.(requestContext, quotaKeyFor(requestContext, idempotencyKey))
        }

        const serializeBusinessResult = async (businessResult: TResult): Promise<SerializedResponse> => {
          const response = args.toResponse ? args.toResponse(businessResult) : frameworkJson(businessResult)
          return serializeResponse(response.clone())
        }
        // The invalidation obligation is computed once and persisted with the
        // durable idempotency marker, so physical cache invalidation is retried
        // (replay + finalizer) even if the original request never returns.
        const changes = declaredChanges ? await declaredChanges.resolve(validated, requestContext) : undefined
        const invalidationTags: string[] | undefined = args.invalidateTags
          ? await args.invalidateTags(validated, requestContext, abacBundle)
          : changes && declaredChanges!.clearsCache ? changes.tags : undefined
        const atomicCacheGeneration = invalidationTags !== undefined && operationPersistence.capabilities.atomicBatchCacheGeneration === true
        if (invalidationTags) {
          const MAX_INVALIDATION_TAGS = 50
          const MAX_TAG_BYTES = 255
          if (invalidationTags.length > MAX_INVALIDATION_TAGS) {
            throw new ConfigurationError(`Invalidation refused: ${invalidationTags.length} tags exceed the maximum of ${MAX_INVALIDATION_TAGS}. Fix: invalidate fewer, broader tags.`)
          }
          for (const tag of invalidationTags) {
            if (new TextEncoder().encode(tag).length > MAX_TAG_BYTES) {
              throw new ConfigurationError(`Invalidation refused: a tag exceeds the maximum length of ${MAX_TAG_BYTES} bytes. Fix: shorten the tag.`)
            }
          }
        }
        const invalidateAfterCommit = async (): Promise<void> => {
          if (!invalidationTags || atomicCacheGeneration) return
          if (!cacheAdapter) throw new ConfigurationError(`Cache invalidation for "${args.moduleKey}" requires an available cache adapter`)
          await applicationCacheService(cacheAdapter, true).invalidateTags(invalidationTags)
        }

        /** Resolves when the bus has the signal or is given up on; never rejects. */
        const signalChange = async (result: TResult | null, resource: IdempotencyResourceIdentity | undefined): Promise<void> => {
          const { live } = args
          const publish = (bus: LiveBus, change: LiveEntityChange & Pick<PublishLiveChangeOptions, "invalidate">) =>
            publishLiveChange(bus, requestContext.scopeId, change, { ...(change.invalidate ? { invalidate: change.invalidate } : {}), ...(deps.telemetry ? { telemetry: deps.telemetry } : {}) })
          if (!live) return
          if (changes) return void await Promise.all(changes.signals.map((change) => publish(live.bus, change)))
          try {
            const change = (live as WriteHandlerLive<TResult>).changed({ result, ...(resource ? { resource } : {}), context: requestContext })
            if (change) await publish(live.bus, change)
          } catch (error) {
            // The write is committed: an application callback that throws must not turn it into an error.
            if (deps.telemetry) emitTelemetry(deps.telemetry, { name: "live.publish.failed", severity: "warn", timestamp: new Date(), attributes: explicitlySafeTelemetryAttributes({ errorType: error instanceof Error ? error.name : "unknown" }) })
          }
        }

        let idempotency: { port: SerializedResponseIdempotencyPort; request: { scope: string; key: string; fingerprint: string; leaseDurationMs: number }; token: string } | undefined
        // Set with the reservation: with field encryption, what the idempotency table holds is sealed under the tenant's key.
        let sealing: IdempotencySealing = PLAIN_IDEMPOTENCY
        if (idempotencyKey) {
          if (!deps.createIdempotencyPort) {
            throw new ConfigurationError(`Idempotency is not configured for "${args.moduleKey}", but its operation requires it. Fix: pass an idempotency port when composing the handler.`)
          }
          const securityContext = buildIdempotencySecurityContext(requestContext)
           const tenantId = tenantIdFromContext(requestContext)
           const scope = idempotencyScopeOf(requestContext)
           const fingerprintMaterial = {
              moduleKey: args.moduleKey,
              action: args.action,
              // Two operations may share an action, and one's answer is never a replay of the other.
              operation: args.definition.key,
              securityContext,
              // What the client sent (raw JSON body, path params, query). Raw
              // equality implies validated equality for a deterministic schema.
              clientMutation: {
                ...(rawClientMutation.params !== undefined ? { params: rawClientMutation.params } : {}),
                ...(rawClientMutation.query !== undefined ? { query: rawClientMutation.query } : {}),
                ...(rawClientMutation.body !== undefined ? { body: rawClientMutation.body } : {}),
              },
              // Semantic concurrency preconditions must be part of the identity.
              preconditions: {
                ...(request.headers.get("if-match") ? { ifMatch: request.headers.get("if-match") } : {}),
                ...(request.headers.get("if-none-match") ? { ifNoneMatch: request.headers.get("if-none-match") } : {}),
              },
              // A replay is only valid under the exact policy bundle that
              // authorized the original mutation.
              abacSecurityDigest: abacBundle.securityDigest,
            }
           sealing = idempotencySealing(operationPersistence?.capabilities?.fieldEncryption, tenantId ?? null, scope, idempotencyKey)
           const idempotencyRequest = {
             scope,
             key: idempotencyKey,
            fingerprint: await sealing.fingerprint(await fingerprintClientMutation(fingerprintMaterial)),
            leaseDurationMs: IDEMPOTENCY_LEASE_MS,
          }
          const port: import("@xonava/core/events").IdempotencyPort<SerializedResponse> = tenantId
            ? (() => {
               return createTenantScopedIdempotencyPort(
                 deps.createIdempotencyPort<SerializedResponse>({ context: requestContext }),
                 tenantId,
               )
            })()
            : deps.createIdempotencyPort<SerializedResponse>({ context: requestContext })
          // A mutation may only run when the port can join the business commit
          // boundary (transaction or atomic batch). A port that can only mark
          // committed afterward recreates the exactly-once crash window.
          if (!isDurableIdempotencyPort(port)) {
            throw new ConfigurationError(
              `Idempotency for "${args.moduleKey}" requires a transaction- or atomic-batch-integrated idempotency port`,
            )
          }
          // Taking a reservation is new work: a cancelled or expired request must not take one. Completing, renewing and abandoning
          // a reservation already held are never gated, so a request cancelled after its commit still records its outcome.
          const acquired = await guardIo(port, IDEMPOTENCY_IO, { clock: systemIoClock, io: requestIo(requestContext) }).acquire(idempotencyRequest)
          if (acquired.outcome === "replay") {
            return responseWithMetadata(deserializeResponse(await sealing.open(acquired.result)), requestMetadata)
          }
          if (acquired.outcome === "business-committed") {
            const resource = acquired.resource
            // Replay the durable receipt, never tags recomputed for this retry.
            // Replay the receipt's obligations before rebuilding the response. Stores answer an empty list where nothing
            // was owed, which needs no cache.
             if (acquired.invalidations !== undefined && acquired.invalidations.length > 0 && !atomicCacheGeneration) {
              if (!cacheAdapter) {
                throw new ConfigurationError(`Cache invalidation for "${args.moduleKey}" requires an available cache adapter`)
              }
              await applicationCacheService(cacheAdapter, true).invalidateTags([...acquired.invalidations])
            }
            if (resource && args.recoverCommittedResponse) {
              const recovered = await args.recoverCommittedResponse({ resource, context: requestContext })
              if (recovered !== null) {
                const signalled = signalChange(recovered, resource)
                const serialized = await serializeBusinessResult(recovered)
                // Complete the row to establish stable replay for future retries
                await port.complete({
                  ...idempotencyRequest,
                  token: acquired.token,
                  result: await sealing.seal(serialized),
                  ...(resource ? { resource } : {}),
                  ...(acquired.invalidations ? { invalidations: acquired.invalidations } : {}),
                })
                await signalled
                return responseWithMetadata(deserializeResponse(serialized), requestMetadata)
              }
              const signalled = signalChange(null, resource)
              // A null result is a terminal, authorized recovery outcome (for
              // example, the committed resource was deleted). Persist a stable
              // response so this receipt is replayable on every later retry.
              const terminalResponse = frameworkErrorResponse(new ConflictError("The committed resource is no longer available"),
                request,
                requestMetadata,
              )
              const serialized = await serializeResponse(terminalResponse.clone())
              await port.complete({
                ...idempotencyRequest,
                token: acquired.token,
                result: await sealing.seal(serialized),
                ...(resource ? { resource } : {}),
                ...(acquired.invalidations ? { invalidations: acquired.invalidations } : {}),
              })
              await signalled
              return responseWithMetadata(deserializeResponse(serialized), requestMetadata)
            }
            // The response cannot be rebuilt, but the write did happen: what it changed is still announced.
            if (changes) await signalChange(null, resource)
            throw new ConflictError(IDEMPOTENCY_UNREPLAYABLE_MESSAGE)
          }
          if (acquired.outcome === "conflict") throw new ConflictError(IDEMPOTENCY_REUSED_MESSAGE)
          if (acquired.outcome === "in-progress") throw new ConflictError(IDEMPOTENCY_IN_PROGRESS_MESSAGE)
          idempotency = { port, request: idempotencyRequest, token: acquired.token }
        }

        // Resource identity is resolved only AFTER the idempotency decision. A
        // retry of a committed DELETE/UPDATE must replay the stored response
        // even when the row is now gone, soft-deleted, or out of scope; the
        // fingerprint above depends only on validated request material, the
        // preconditions, and the ABAC digest, never on the current row.
        // A failure before commit releases the reservation so an immediate
        // retry is not blocked as "in progress" until the lease lapses. The
        // port only deletes an uncommitted reservation it still owns.
        const abandonIdempotency = async (): Promise<void> => {
          if (!idempotency?.port.abandon) return
          try {
            await waitForBestEffort(idempotency.port.abandon({ ...idempotency.request, token: idempotency.token }))
          } catch (error) {
            if (deps.telemetry) emitTelemetry(deps.telemetry, { name: "idempotency.abandon.failure", severity: "warn", timestamp: new Date(), attributes: explicitlySafeTelemetryAttributes({ phase: "idempotency-abandon", errorType: error instanceof Error ? error.name : "unknown" }) })
          }
        }
        if (!inputResolved) {
          try {
            await resolveRequestInput()
          } catch (error) {
            await abandonIdempotency()
            throw error
          }
        }
        const resolvedInput = input as TInput

        // The durable receipt joins the business commit boundary: in-transaction
        // for transactional adapters, in-batch for atomic-batch adapters. The
        // receipt never carries a replayable response.
        const useInBatchMarker = idempotency !== undefined &&
          isAtomicBatchIdempotencyPort(idempotency.port) &&
          operationPersistence.capabilities.atomicBatchIdempotency === true
        if (idempotency && isAtomicBatchIdempotencyPort(idempotency.port) && !useInBatchMarker) {
          throw new ConfigurationError(
            `"${args.moduleKey}" requires atomic-batch idempotency persistence for the configured D1 idempotency port`,
          )
        }

        const resourceIdentity = args.resolveResourceIdentity
          ? args.resolveResourceIdentity({ input: resolvedInput, context: requestContext })
          : undefined

        const cacheGenerationMarkers: InternalCommitMarker[] = atomicCacheGeneration
          ? invalidationTags.map((tag): InternalCommitMarker => ({
              name: `cache-generation:${tag}`,
              batchItem: () => ({ kind: "cache-generation", tag }),
            }))
          : []
        const commitMarkers: InternalCommitMarker[] = [
          ...cacheGenerationMarkers,
          ...(idempotency
          ? (() => {
              const idemPort = idempotency.port
              const lease = { request: idempotency.request, token: idempotency.token }
              const receipt: IdempotencyCommitItem = {
                scope: idempotency.request.scope,
                key: idempotency.request.key,
                fingerprint: idempotency.request.fingerprint,
                token: lease.token,
                ...(resourceIdentity ? { resource: resourceIdentity } : {}),
                ...(!atomicCacheGeneration && invalidationTags ? { invalidations: invalidationTags } : {}),
              }
              const marker: InternalCommitMarker = { name: "idempotency-commit" }
              if (isTransactionalIdempotencyPort(idemPort)) {
                marker.commit = async (_businessResult, persistence) => {
                  await idemPort.markCommittedInTransaction.call(idemPort, receipt, persistence)
                }
              } else if (isAtomicBatchIdempotencyPort(idemPort)) {
                marker.batchItem = () => idemPort.createCommitBatchItem.call(idemPort, receipt)
              }
              return [marker]
            })()
           : []),
        ]

        const operationContext = createOperationContext({
          ...(commitMarkers.length > 0 ? { commitMarkers } : {}),
          persistence: operationPersistence,
         runtimeCapabilities: args.runtimeCapabilities ?? (() => {
           throw new ConfigurationError(`Runtime capabilities are required for "${args.moduleKey}"`)
         })(),
        request: requestContext,
        signal: request.signal,
           ...(args.auditSinkFactory ? { auditSink: args.auditSinkFactory(requestContext, operationPersistence) } : {}),
           ...(auditSinkFactory ? { auditSinkFactory } : {}),
           ...(outboxSinkFactory ? { outboxSinkFactory } : {}),
          ...(deps.telemetry ? { telemetry: deps.telemetry } : {}),
          ...operationTracing(deps, traceParent),
         auditSanitizer: auditSanitizer,
         enforceAbac,
      })

          let serializedResponse: SerializedResponse | undefined
          let businessResponse: Response | undefined
          let committedResult: TResult | undefined
          let result: TResult
          const heartbeat = idempotency
            ? setInterval(() => {
                void idempotency?.port.renew({ ...idempotency.request, token: idempotency.token }).catch((error: unknown) => {
                  // A lost heartbeat is a liveness signal, not the ownership
                  // fence (the commit boundary asserts ownership). Report it so
                  // lease-loss is operationally visible rather than swallowed.
                  if (deps.telemetry) emitTelemetry(deps.telemetry, { name: "idempotency.heartbeat.failure", severity: "error", timestamp: new Date(), attributes: explicitlySafeTelemetryAttributes({ phase: "idempotency-heartbeat", effectName: "renew", errorType: error instanceof Error ? error.name : "unknown" }) })
                })
              }, Math.max(1_000, Math.floor(IDEMPOTENCY_LEASE_MS / 3)))
            : undefined
          try {
            const runner = writeRunners.get(args)
            result = runner ? await runner(operationContext, resolvedInput) as TResult : await runOperation<TInput, TResult>({
              operation: operationContext,
              definition,
              input: resolvedInput,
              onBusinessResult: (businessResult) => {
                committedResult = businessResult
                businessResponse = args.toResponse ? args.toResponse(businessResult) : frameworkJson(businessResult)
                return Promise.resolve()
              },
            })
          } catch (error) {
            if (!idempotency && error && typeof error === "object" && "committed" in error && (error as { committed?: unknown }).committed === true) {
              // Without a receipt no retry will signal this write.
              await signalChange(committedResult ?? null, resourceIdentity)
              if (businessResponse) return businessResponse
            }
            await abandonIdempotency()
            throw error
          } finally {
            if (heartbeat) clearInterval(heartbeat)
          }

          // The durable commit receipt is atomic with the business mutation
          // (in-transaction for transactional adapters, in-batch for
          // non-transactional adapters) and never carries a replayable response.
          // The safe response is produced by the operation's own committed
          // reread/projection phase, serialized here, and written by complete().
          // Physical invalidation runs before finalization so the durable
          // obligation is only cleared after a successful invalidation.
          if (idempotency) {
            try {
              const serialized = await serializeBusinessResult(result)
              serializedResponse = serialized
              await invalidateAfterCommit()
              // Started before the receipt is completed, so a crash in between is repaired by the retry, and awaited after it, so a
              // bus that hangs does not hold the receipt open.
              const signalled = signalChange(result, resourceIdentity)
              await idempotency.port.complete({
                ...idempotency.request,
                token: idempotency.token,
                result: await sealing.seal(serialized),
                ...(resourceIdentity ? { resource: resourceIdentity } : {}),
                ...(!atomicCacheGeneration && invalidationTags ? { invalidations: invalidationTags } : {}),
              })
              await signalled
             } catch (error) {
               // The durable business-committed marker is already present; do
               // not mutate it when response finalization fails.
               throw error
             }
          } else {
            await invalidateAfterCommit()
            await signalChange(result, resourceIdentity)
          }

          const response = serializedResponse ? deserializeResponse(serializedResponse) : businessResponse ?? (args.toResponse ? args.toResponse(result) : frameworkJson(result))
          return responseWithMetadata(response, requestMetadata)
     } catch (error) {
       return frameworkErrorResponse(error, request, requestMetadata)
    }
  }
  return (request: Request, context?: { params?: Promise<unknown> }) => observeHttpRequest(args.adapterDeps, request, spanRouteKey, (traceParent) => handle(request, context, traceParent))
}

import { observeHttpRequest, operationTracing } from "./httpTelemetry"
import type { ApprovalService, ApprovalView } from "@xonava/core/approval"
import type { CacheAdapter } from "@xonava/core/cache"
import type { CompiledEntityDefinition } from "@xonava/core/entity"
import type { LiveBus } from "@xonava/core/live"
import type { RuntimeCapabilities } from "@xonava/core/bootstrap"
import type { RequestContext } from "@xonava/core/domain"
import { ConfigurationError, UnauthorizedError } from "@xonava/core/domain"
import type { AuditSink, OutboxSink } from "@xonava/core/events"
import { createOperationContext, type OperationEnvironment } from "@xonava/core/operation"
import { createTenantScopedPersistenceProvider, type PersistenceProvider } from "@xonava/core/persistence"
import type { RateLimitConfig, RateLimitStore } from "@xonava/core/rate-limit"
import { z } from "zod"
import type { FrameworkAdapterDeps, FrameworkRequestNormalization } from "../server"
import { createFrameworkWriteHandler, type CrudScopeConfig, type WriteHandlerLive } from "./createFrameworkWriteHandler"
import { invalidateEntityCache } from "./entityLive"
import { admitModuleAction, resolveEndpointRequestContext } from "./customEndpoint"
import { frameworkJson } from "./handleFrameworkCoreError"
import { resolveRequestMetadata, parseUniqueQueryParameters } from "./requestBody"
import { frameworkErrorResponse } from "./requestErrorReporter"
import { writeRunners } from "./writeRunners"

type Handler = (request: Request, context?: { params?: Promise<unknown> }) => Promise<Response>
/** The seven endpoints of the approval service. `apply` answers with the proposal, never with the held operation's result. */
export interface ApprovalHandlers {
  readonly propose: Handler
  readonly approve: Handler
  readonly reject: Handler
  readonly withdraw: Handler
  readonly apply: Handler
  readonly get: Handler
  readonly list: Handler
}

export interface ApprovalHandlerOptions {
  readonly service: ApprovalService
  readonly adapterDeps: FrameworkAdapterDeps
  /** With one binding per endpoint, keyed `<moduleKey>.<method>` (`approvals.approve`). */
  readonly requestNormalization: FrameworkRequestNormalization
  readonly scope: CrudScopeConfig
  /** The module whose actions `propose`, `approve`, `reject`, `withdraw`, `apply` and `read` admit a caller. Default `approvals`. */
  readonly moduleKey?: string
  readonly customCapabilityKey?: string
  readonly skipCapabilityCheck?: true
  readonly createPersistence: (context: RequestContext) => PersistenceProvider
  readonly runtimeCapabilities: RuntimeCapabilities
  readonly auditSinkFactory: (context: RequestContext, persistence?: PersistenceProvider) => AuditSink
  readonly outboxSinkFactory?: (context: RequestContext, persistence?: PersistenceProvider) => OutboxSink
  /** Applied to the five writes. */
  readonly rateLimit?: { config: RateLimitConfig }
  readonly getRateLimitStore?: () => Promise<RateLimitStore>
  /** The live bus and the cache, as in the runtime of `CRUD()`. Used only with `liveEntities`. */
  readonly live?: { readonly bus: LiveBus }
  readonly getCacheAdapter?: () => Promise<CacheAdapter>
  /**
   * Opt-in: an applied proposal signals the live topics of its target's entity, after that entity's cache in the scope is retired.
   * Names the entities by the `resourceType` that the approval's `capture` answers. Its `resourceId` must be the record's id.
   */
  readonly liveEntities?: Readonly<Record<string, CompiledEntityDefinition<any, any, any, any, any, any, any>>>
}

const id = z.string().min(1).max(100)
const params = z.strictObject({ id })
const digest = z.string().min(1).max(100)
const decision = z.strictObject({ inputDigest: digest, reason: z.string().max(1000).optional() })
const listQuery = z.strictObject({
  status: z.enum(["pending", "approved", "rejected", "withdrawn", "applied", "expired"]).optional(),
  resourceType: z.string().min(1).max(128).optional(), resourceId: z.string().min(1).max(255).optional(),
  page: z.coerce.number().int().min(1).optional(), pageSize: z.coerce.number().int().min(1).max(100).optional(),
})

/** What an applied proposal signals. */
function liveOf({ live, getCacheAdapter, liveEntities }: ApprovalHandlerOptions): WriteHandlerLive<ApprovalView> | undefined {
  if (liveEntities === undefined) return undefined
  if (live === undefined || getCacheAdapter === undefined) throw new ConfigurationError("Approval handlers refused: liveEntities needs a bus to signal and the cache to retire first. Fix: pass live and getCacheAdapter too.")
  return {
    bus: live.bus,
    changed: ({ result, context }) => {
      const { resourceType, resourceId } = result?.target ?? {}
      const definition = resourceType !== undefined && Object.hasOwn(liveEntities, resourceType) ? liveEntities[resourceType] : undefined
      return definition && { entity: definition, ids: [resourceId!], invalidate: () => invalidateEntityCache({ definition, context, getCacheAdapter }) }
    },
  }
}

/**
 * HTTP handlers for the approval service, with the steps every write handler has (session, CSRF, module admission, rate limit,
 * `Idempotency-Key`). A proposal of another tenant answers exactly as a missing one does: `404`.
 *
 * The writes keep the caller's own `enforceAbac` (built from the `moduleKey` policies). Applying never passes it to the held
 * operation, which runs under what `resolveIdentity` answers for the proposer.
 */
export function createApprovalHandlers(options: ApprovalHandlerOptions): ApprovalHandlers {
  const { service } = options
  const moduleKey = options.moduleKey ?? "approvals"
  if (typeof options.auditSinkFactory !== "function") throw new ConfigurationError("Approval handlers need auditSinkFactory, because every decision and apply is audited. Fix: pass one.")
  if ((options.customCapabilityKey === undefined) === (options.skipCapabilityCheck !== true)) throw new ConfigurationError("Approval handlers must either declare customCapabilityKey or set skipCapabilityCheck: true. Fix: pass one of the two.")
  const rebuilt = async (context: RequestContext, approvalId: string) => {
    const persistence = options.createPersistence(context)
    const { input: _input, decisions: _decisions, ...view } = await service.get(createOperationContext({
      persistence: createTenantScopedPersistenceProvider(persistence, tenantOf(context)), runtimeCapabilities: options.runtimeCapabilities, request: context,
    }), { approvalId })
    return view
  }

  const live = liveOf(options)

  function write(name: "propose" | "approve" | "reject" | "withdraw" | "apply", body: z.ZodType | undefined, run: (environment: OperationEnvironment, input: never) => Promise<unknown>): Handler {
    const args = {
      adapterDeps: options.adapterDeps, requestNormalization: options.requestNormalization, scope: options.scope, moduleKey, action: name, routeKey: `${moduleKey}.${name}`,
      ...(options.customCapabilityKey === undefined ? {} : { customCapabilityKey: options.customCapabilityKey }),
      ...(options.skipCapabilityCheck === undefined ? {} : { skipCapabilityCheck: options.skipCapabilityCheck }),
      ...(options.rateLimit === undefined ? {} : { rateLimit: options.rateLimit }),
      ...(options.getRateLimitStore === undefined ? {} : { getRateLimitStore: options.getRateLimitStore }),
      runtimeCapabilities: options.runtimeCapabilities, createPersistence: options.createPersistence, auditSinkFactory: options.auditSinkFactory,
      ...(options.outboxSinkFactory === undefined ? {} : { outboxSinkFactory: options.outboxSinkFactory }),
      definition: service.operations[name].definition as never,
      validation: { ...(name === "propose" ? {} : { params }), ...(body === undefined ? {} : { body }) },
      resolveInput: async ({ validated }: { validated: { validatedParams?: unknown; validatedBody?: unknown } }) => ({
        ...(validated.validatedBody as object | undefined),
        ...(name === "propose" ? {} : { approvalId: (validated.validatedParams as { id: string }).id }),
      }) as never,
      // The receipt names the proposal, or for a new one the operation proposed.
      resolveResourceIdentity: ({ input }: { input: { approvalId?: string; operationKey?: string } }) => ({ entity: "approval", id: input.approvalId ?? input.operationKey! }),
      recoverCommittedResponse: async ({ resource, context }: { resource: { id: string }; context: RequestContext }) => (name === "propose" ? null : await rebuilt(context, resource.id)) as never,
      ...(name === "apply" && live !== undefined ? { live } : {}),
      ...(name === "propose" ? { toResponse: (view: unknown) => frameworkJson(view, { status: 201 }) } : {}),
    }
    writeRunners.set(args, (context, input) => run(context, input as never))
    return createFrameworkWriteHandler(args as unknown as Parameters<typeof createFrameworkWriteHandler>[0])
  }

  function read(name: "get" | "list", run: (environment: OperationEnvironment, request: Request, context?: { params?: Promise<unknown> }) => Promise<unknown>): Handler {
    const routeKey = `${moduleKey}.${name}`
    if (!Object.hasOwn(options.requestNormalization.routeBindings, routeKey)) throw new ConfigurationError(`Approval handlers have no route binding "${routeKey}", so no request can reach it. Fix: add a route binding with that key to the normalization.`)
    const spanRouteKey = options.requestNormalization.routeBindings[routeKey]!.routeKey
    return (request, context) => observeHttpRequest(options.adapterDeps, request, spanRouteKey, async (traceParent) => {
      let metadata = resolveRequestMetadata(request)
      try {
        const deps = options.adapterDeps
        metadata = resolveRequestMetadata(request, deps.resolveClientIp, deps.resolveHttpMetadata?.(request))
        const requestContext = await resolveEndpointRequestContext({ request, routeKey, normalization: options.requestNormalization, requestMetadata: metadata })
        if (requestContext.identity.actor.kind === "anonymous") throw new UnauthorizedError()
        admitModuleAction({
          adapterDeps: deps, moduleKey, action: "read", context: requestContext,
          bundle: await deps.resolveAbacBundle({ moduleKey, context: requestContext }),
          ...(options.customCapabilityKey === undefined ? {} : { capabilityKey: options.customCapabilityKey }),
        })
        const environment = createOperationContext({
          persistence: createTenantScopedPersistenceProvider(options.createPersistence(requestContext), tenantOf(requestContext)),
          runtimeCapabilities: options.runtimeCapabilities, request: requestContext, signal: request.signal,
          ...operationTracing(deps, traceParent),
        })
        const response = frameworkJson(await run(environment, request, context))
        response.headers.set("x-request-id", metadata.requestId)
        return response
      } catch (error) {
        return frameworkErrorResponse(error, request, metadata)
      }
    })
  }

  return Object.freeze({
    propose: write("propose", z.strictObject({ operationKey: z.string().min(1).max(255), input: z.json() }), service.propose),
    approve: write("approve", decision, service.approve),
    reject: write("reject", decision, service.reject),
    withdraw: write("withdraw", undefined, service.withdraw),
    apply: write("apply", z.strictObject({ inputDigest: digest }), async (environment, input) => (await service.apply(environment, input)).approval),
    get: read("get", async (environment, _request, context) => service.get(environment, { approvalId: params.parse(await context?.params).id })),
    list: read("list", async (environment, request) => service.list(environment, listQuery.parse(parseUniqueQueryParameters(request)) as never)),
  })
}

function tenantOf(context: RequestContext): string {
  if (context.scope.kind !== "tenant") throw new ConfigurationError("Approval endpoints serve tenant requests. Fix: give their route bindings a tenant scope.")
  return context.scope.tenantId
}

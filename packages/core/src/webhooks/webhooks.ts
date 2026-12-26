import { ConfigurationError, ConflictError } from "../domain/errors"
import type { RequestContext } from "../domain/requestContext"
import type { EventRegistry } from "../events/eventRegistry"
import type { EventPublisher } from "../events/durability/outboxStore"
import type { JobDefinition, JobStore } from "../execution/types"
import type { RetentionPrune } from "../execution/retentionRunner"
import type { FieldEncryption } from "../encryption/fieldEncryption"
import { createOperation } from "../operation/createOperation"
import { runComposedOperation } from "../operation/operationPipeline"
import type { AuthorizationOperationContext } from "../operation/operationContext"
import { createUnrestrictedMutationPlan } from "../security/authorizedExecutionPlan"
import type { OperationEnvironment } from "../operation/operationRunContext"
import type { OperationDefinition } from "../operation/operationDefinition"
import type { WebhookUrlPolicy } from "./address"
import { updateWebhookEndpointCommand } from "./records"
import { createWebhookDeliveryJob, createWebhookPublisher, resolveWebhookPolicy, WEBHOOK_TEST_EVENT_TYPE, type WebhookDeliveryPolicy, type WebhookRuntime, type WebhookSystemRequest } from "./delivery"
import { createWebhookManagement, type WebhookAuthorizer, type WebhookManagement } from "./management"
import type { WebhookEndpointRecord, WebhookEventDeclaration, WebhookStore, WebhookTransport } from "./types"

const DEFAULT_PRUNE_LIMIT = 500

export const AUTO_STOP_OPERATION_KEY = "xonava.webhooks.endpoints.auto-stop"

export interface CreateWebhooksOptions {
  readonly store: WebhookStore
  readonly jobs: JobStore
  readonly encryption: FieldEncryption
  readonly transport: WebhookTransport
  /** The application's event registry. Every declared webhook event must be registered in it. */
  readonly registry?: EventRegistry
  readonly events: readonly WebhookEventDeclaration[]
  /** The application's operation environment, without a request, with an audit sink. */
  readonly environment: OperationEnvironment
  /** The declared system identity: a frozen request context scoped to the tenant. */
  readonly system: (request: WebhookSystemRequest) => RequestContext
  readonly authorize: WebhookAuthorizer
  readonly urlPolicy?: WebhookUrlPolicy
  readonly policy?: WebhookDeliveryPolicy
  readonly now?: () => Date
  readonly id?: () => string
  readonly random?: () => number
}

export interface Webhooks extends WebhookManagement {
  /** Register with the outbox relay: it records and enqueues the deliveries of each event. */
  readonly publisher: EventPublisher
  /** Register in the job registry of the dispatcher that sends deliveries. */
  readonly jobDefinition: JobDefinition
  /** Deletes finished deliveries older than `olderThanMs`, for the retention runner. */
  retentionPrune(options: { readonly olderThanMs: number; readonly limit?: number }): RetentionPrune
}

export function createWebhooks(options: CreateWebhooksOptions): Webhooks {
  const events = new Map<string, WebhookEventDeclaration>()
  for (const declaration of options.events) {
    if (typeof declaration.type !== "string" || declaration.type.trim() === "" || declaration.type === WEBHOOK_TEST_EVENT_TYPE || events.has(declaration.type)) throw new ConfigurationError(`Webhook event types must be non-empty, declared once and not ${WEBHOOK_TEST_EVENT_TYPE}.`)
    if (typeof declaration.project !== "function") throw new ConfigurationError(`Webhook event ${declaration.type} needs a project function: without one nothing may leave the system.`)
    if (options.registry !== undefined && !options.registry.has(declaration.type)) throw new ConfigurationError(`Webhook event ${declaration.type} is not in the event registry. Fix: register the event type first.`)
    events.set(declaration.type, declaration)
  }
  if (typeof options.system !== "function") throw new ConfigurationError("Webhooks need a system identity for deliveries.")
  const clock = options.environment.services.clock
  const runtime: WebhookRuntime = {
    store: options.store,
    jobs: options.jobs,
    encryption: options.encryption,
    transport: options.transport,
    events,
    policy: resolveWebhookPolicy(options.policy),
    system: options.system,
    now: options.now ?? (() => clock.now()),
    id: options.id ?? (() => crypto.randomUUID()),
    random: options.random ?? Math.random,
    async stopEndpoint(tenantId, endpointId, status, reason) {
      const request = options.system({ tenantId, operationKey: AUTO_STOP_OPERATION_KEY, correlationId: `xwh:stop:${endpointId}` })
      const operation = { ...options.environment, request, signal: request.signal }
      const definition = stopDefinition(runtime, tenantId, status, reason)
      // A change between the read and the commit refuses the whole operation; it is read again.
      for (let tries = 1; ; tries++) {
        try {
          if (runtime.store.bind !== undefined) await createOperation(definition).run({ operation, input: { id: endpointId } })
          else await runComposedOperation({ operation: { ...operation, requireMutationPlan: false }, definition, input: { id: endpointId } })
          return
        } catch (error) {
          if (!(error instanceof ConflictError) || tries === 3) throw error
        }
      }
    },
  }
  const management = createWebhookManagement({ runtime, environment: options.environment, authorize: options.authorize, urlPolicy: options.urlPolicy ?? {} })
  return {
    run: management.run,
    publisher: createWebhookPublisher(runtime),
    jobDefinition: createWebhookDeliveryJob(runtime) as unknown as JobDefinition,
    retentionPrune({ olderThanMs, limit = DEFAULT_PRUNE_LIMIT }) {
      if (!Number.isFinite(olderThanMs) || olderThanMs < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new ConfigurationError("Webhook retention needs olderThanMs of 0 or more and a limit of 1 to 10000.")
      return { name: "webhook-deliveries", limit, run: async (batch, io) => ({ deleted: await options.store.pruneDeliveries(new Date(runtime.now().getTime() - olderThanMs).toISOString(), batch, io) }) }
    },
  }
}

/** The audited system operation that pauses or disables an endpoint. It is not exposed to any caller. */
function stopDefinition(runtime: WebhookRuntime, tenantId: string, status: "paused" | "disabled", reason: string): OperationDefinition<{ readonly id: string }, { readonly changed: boolean }> {
  const next = async (store: WebhookStore, id: string): Promise<{ readonly from: number; readonly record: WebhookEndpointRecord } | null> => {
    const current = await store.getEndpoint(tenantId, id)
    if (current === null || current.status === status || current.status === "disabled") return null
    return { from: current.version, record: { ...current, status, statusReason: reason, version: current.version + 1, updatedAt: runtime.now().toISOString() } }
  }
  const definition = {
    key: AUTO_STOP_OPERATION_KEY,
    kind: "mutation" as const,
    idempotency: { mode: "forbidden" as const },
    // Framework work under the host's declared system identity: nothing outside this module can run this definition.
    authorization: {
      authorize: async ({ operation }: { operation: AuthorizationOperationContext }) => {
        const request = operation.request!
        return runtime.store.bind === undefined ? { allowed: true } : { allowed: true, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set<string>() }) }
      },
    },
    audit: {
      action: `webhooks.endpoints.auto-${status === "paused" ? "pause" : "disable"}`,
      resourceType: "webhook-endpoint",
      auditGuarantee: "atomic" as const,
      resolveResourceId: ({ input }: { input: { readonly id: string } }) => input.id,
      extractNewValue: ({ result }: { result: { readonly changed: boolean } }) => ({ ...result, status, reason }),
    },
  }
  if (runtime.store.bind !== undefined) {
    return {
      ...definition,
      atomicity: { kind: "standard", mode: "required" },
      execute: async ({ operation, input }: { operation: { persistence: unknown }; input: { readonly id: string } }) => {
        const store = runtime.store.bind!(operation.persistence as never)
        const change = await next(store, input.id)
        if (change !== null && !(await store.updateEndpoint(change.record, change.from))) throw new ConflictError("The webhook endpoint changed while it was being stopped. Fix: read it again and retry.")
        return { changed: change !== null }
      },
    } as unknown as OperationDefinition<{ readonly id: string }, { readonly changed: boolean }>
  }
  return {
    ...definition,
    atomicity: { kind: "atomic-batch" },
    commands: "semantic",
    prepare: async ({ input }: { input: { readonly id: string } }) => {
      const change = await next(runtime.store, input.id)
      return { commands: change === null ? [] : [updateWebhookEndpointCommand(change.record, change.from)], result: { changed: change !== null } }
    },
  } as unknown as OperationDefinition<{ readonly id: string }, { readonly changed: boolean }>
}
